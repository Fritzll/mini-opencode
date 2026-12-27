// Mirrors packages/core/src/session/execution.ts — process-local session execution.
// Prompts never run the model directly: they land in the durable inbox, ring the
// session's "doorbell" (wake), and a drain fiber picks the work up. While a drain is
// active, wake() coalesces (the running drain picks up steers at its next boundary).
// interrupt() parks the inbox and aborts the active drain, like opencode's doorbell silencing.
import { createRunner } from "./runner/llm.js"
import { Event } from "../bus.js"
import { materializePromptSkills } from "../skills.js"

export class SessionExecution {
  #deps
  #runner
  #draining = new Set()
  #controllers = new Map() // sessionID -> AbortController
  #promises = new Map() // sessionID -> in-flight drain promise
  #coalescedWakes = new Set()

  constructor(deps) {
    this.#deps = deps
    this.#runner = createRunner(deps)
  }

  isActive(sessionID) {
    return this.#draining.has(sessionID)
  }

  /** Enqueue a prompt (or steer) and wake the session. Resolves when the drain settles. */
  prompt(sessionID, text, { delivery, deferIfParked = false, skills } = {}) {
    const attachments = materializePromptSkills(this.#deps.skills ?? [], text, skills)
    this.#deps.inbox.enqueue(sessionID, text, { delivery, skills: attachments })
    // A follow-up submitted while the UI was running can reach the server after Stop.
    if (deferIfParked && this.#deps.inbox.isParked(sessionID)) return Promise.resolve()
    return this.wake(sessionID)
  }

  /** Run a control item without resuming parked prompts. */
  enqueueControl(sessionID, control, payload) {
    this.#deps.inbox.enqueueControl(sessionID, control, payload)
    return this.#startDrain(sessionID)
  }

  wake(sessionID) {
    this.#deps.inbox.unpark(sessionID)
    return this.#startDrain(sessionID)
  }

  #startDrain(sessionID) {
    const { inbox } = this.#deps
    if (this.#draining.has(sessionID)) {
      this.#coalescedWakes.add(sessionID)
      return this.#promises.get(sessionID) ?? Promise.resolve()
    }
    const ac = new AbortController()
    this.#controllers.set(sessionID, ac)
    this.#draining.add(sessionID)
    const promise = this.#run(sessionID, ac.signal).finally(() => {
      this.#draining.delete(sessionID)
      this.#controllers.delete(sessionID)
      this.#promises.delete(sessionID)
      // A wake admitted while the old drain was settling can run once that drain exits.
      if (this.#coalescedWakes.delete(sessionID) && inbox.boundary(sessionID, "input")._tag !== "Empty") {
        return this.#startDrain(sessionID)
      }
    })
    this.#promises.set(sessionID, promise)
    return promise
  }

  async #run(sessionID, signal) {
    const { store, bus } = this.#deps
    try {
      await this.#runner.drain({ sessionID, signal })
    } catch (err) {
      // Step failures (streak exhaustion, compaction failure, provider errors) settle
      // here as a durable session error, like opencode's execution fiber.
      const message = String(err?.message ?? err)
      store.append(sessionID, "session.error", { sessionID, error: message })
      bus.publish(Event.Error, { sessionID, error: message })
    }
  }

  /** Abort the active drain (Ctrl+C) and park queued work. */
  interrupt(sessionID) {
    this.#deps.inbox.park(sessionID)
    this.#coalescedWakes.delete(sessionID)
    const ac = this.#controllers.get(sessionID)
    if (ac) ac.abort()
  }

  /**
   * Startup recovery (mirrors the write-ahead claim recovery): sessions left with
   * unconsumed inbox work resume unless the user stopped that session.
   */
  resumePending() {
    const { inbox } = this.#deps
    return inbox.pendingSessions()
      .filter((sessionID) => !inbox.isParked(sessionID))
      .map((sessionID) => ({ sessionID, promise: this.wake(sessionID) }))
  }
}
