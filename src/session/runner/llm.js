// Mirrors packages/core/src/session/runner/llm.ts — the drain loop. One drain is one turn:
//
//   while (true) {
//     ready = advanceToStep()   // inbox boundary → prepared context (or null: turn over)
//     result = runStep(ready)   // one step attempt + its outcome handling
//     position = result.continuing ? Continue{step+1} : BetweenTurns
//   }
//
// Position state machine (mirrors runner/index.ts): Fresh → Continue… → BetweenTurns.
// Mid-turn (Continue) boundaries take STEERS only; fresh/idle boundaries take queued
// prompts. Every attempt reloads history from the store — there is no in-memory tool
// loop, which is what makes crash-resume and steering fall out for free.
import { attempt, StepFailedError } from "./step.js"
import { makeRetry, waitForRetry } from "./retry.js"
import { compact, contextCeiling, estimateTokens } from "../compaction.js"
import { toolSchemas as buildSchemas } from "../../tools/index.js"
import { toChatMessages } from "../../provider/openai.js"
import { Event } from "../../bus.js"

const MAX_STEPS_PROMPT = "This is your last step: tools won't run. Reply with what you did, what's left, and what to do next."
const CONTINUE_AFTER_OUTPUT_LIMIT = "Your last response hit the output token limit (stop reason: length). Do not apologize, recap, or repeat yourself. Break the remaining work into smaller pieces."
const CONTINUE_AFTER_EMPTY_RESPONSE = "Your previous response had no visible output. Continue and produce a visible response."

export function createRunner(deps) {
  const {
    store,
    bus,
    inbox,
    provider,
    tools,
    sessionTools,
    permission,
    systemPrompt,
    instructions = { load: () => "" },
    replayReasoning = true,
    agent = {},
    cwd,
    retryBaseMs,
    contextWindow,
    compactionThreshold = contextCeiling(contextWindow, provider.maxTokens),
  } = deps
  const builtinSchemas = buildSchemas(tools)

  // Synthetic messages are context, not input: written straight to history so the next
  // attempt sees them (mirrors SessionEvent.Synthetic).
  const injectSynthetic = (sessionID, text) => {
    store.append(sessionID, "message.synthetic", { sessionID, text })
    bus.publish(Event.Synthetic, { sessionID, text })
  }

  async function drain({ sessionID, signal } = {}) {
    let step = 1
    let position = { tag: "Fresh" }
    const compactHistory = (reason, estimate) =>
      compact({ store, bus, provider, sessionID, reason, signal, contextWindow, retryBaseMs, estimate })

    // The inbox boundary check + context preparation (mirrors advanceToStep).
    const advanceToStep = async () => {
      while (true) {
        if (signal?.aborted) return null
        const reach = position.tag === "Continue" ? "steer" : "input"
        const pending = inbox.boundary(sessionID, reach)

        if (pending._tag === "Empty") {
          if (position.tag === "Continue") {
            // Mid-turn with nothing new: the turn continues from reloaded history.
          } else if (position.tag === "BetweenTurns") {
            // The session is about to go idle. (opencode triggers the idle hook here;
            // a plugin could admit input to keep the execution working.)
            return null
          } else {
            return null // Fresh with nothing to do
          }
        } else if (pending._tag === "Control") {
          inbox.consumeControl(sessionID, pending.item)
          if (pending.item.control === "compact") {
            const result = await compactHistory("manual")
            if (result.status === "failed") throw result.error
            continue
          }
          continue
        }

        // Promote eligible items into history. A fresh turn (not mid-turn) gets a fresh
        // step allowance.
        if (position.tag !== "Continue") step = 1
        if (pending._tag === "Promote") {
          // Commit the transcript before acknowledging the inbox item. Its ID lets a
          // restarted drain acknowledge a committed prompt without writing it twice.
          const committed = new Set(
            store.events(sessionID)
              .filter((event) => event.type === Event.UserMessage)
              .map((event) => event.properties.inboxID),
          )
          for (const item of pending.items) {
            const alreadyCommitted = committed.has(item.id)
            const { text, skills } = item
            if (!alreadyCommitted) {
              store.append(sessionID, Event.UserMessage, {
                sessionID,
                text,
                ...(skills?.length ? { skills } : {}),
                inboxID: item.id,
              })
            }
            inbox.promote(sessionID, [item])
            if (!alreadyCommitted) {
              const mentions = skills?.map(({ id, name, mention }) => ({ id, name, mention }))
              bus.publish(Event.UserMessage, { sessionID, text, ...(mentions?.length ? { skills: mentions } : {}) })
            }
          }
        }
        return { _tag: "Ready", step }
      }
    }

    // One logical step with its recovery loop (mirrors runStep).
    const runStep = async (ready) => {
      const retry = makeRetry({ baseMs: retryBaseMs })
      const lastStep = agent.steps !== undefined && ready.step >= agent.steps
      let checkSize = Number.isFinite(compactionThreshold)
      let recoverOverflow = true
      while (true) {
        if (signal?.aborted) return { continuing: false, stopped: true }

        // Fresh context load every attempt — history is the loop state.
        const transcript = store.transcript(sessionID)
        // System = baseline prompt + instruction sources (skills catalog, AGENTS.md/
        // CLAUDE.md discovery), reloaded at every step boundary so edits made mid-turn
        // reach the model on the next step (mirrors model-request.ts: the system parts
        // are joined into one system message by the adapter).
        const instructionText = instructions.load()
        const system = instructionText ? `${systemPrompt}\n${instructionText}` : systemPrompt
        const chatMessages = toChatMessages(system, transcript, { replayReasoning })
        if (lastStep) chatMessages.push({ role: "assistant", content: MAX_STEPS_PROMPT })
        const connectedTools = sessionTools?.(sessionID) ?? []
        const availableTools = connectedTools.length ? [...tools, ...connectedTools] : tools
        const schemas = connectedTools.length ? [...builtinSchemas, ...buildSchemas(connectedTools)] : builtinSchemas

        // Proactive compaction check before the request goes out.
        const estimate = checkSize ? estimateTokens(chatMessages, schemas) : undefined
        if (checkSize && estimate >= compactionThreshold) {
          checkSize = false
          const result = await compactHistory("auto")
          if (result.status === "failed") return { continuing: false, stopped: false, failed: result.error }
          if (result.status === "completed") continue
          if (signal?.aborted) return { continuing: false, stopped: true }
        }

        const outcome = await attempt({
          sessionID,
          store,
          bus,
          provider,
          tools: availableTools,
          chatMessages,
          toolSchemas: schemas,
          permission,
          cwd,
          signal,
          stepNumber: ready.step,
          lastStep,
        })

        switch (outcome.type) {
          case "Completed":
            return { continuing: outcome.needsContinuation, stopped: false }

          case "Interrupt": {
            // A declined permission or an abort stops the turn (mirrors Effect.interrupt
            // on Permission.DeclinedError).
            store.append(sessionID, "session.turn.interrupted", { sessionID, reason: outcome.reason })
            bus.publish(Event.TurnInterrupted, { sessionID, reason: outcome.reason })
            return { continuing: false, stopped: true }
          }

          case "Retry": {
            const decision = retry.next(outcome.error)
            if (!decision.retry) return { continuing: false, stopped: false, failed: outcome.error }
            const { attempt, delayMs } = decision
            bus.publish(Event.Retry, { sessionID, attempt, delayMs, at: Date.now() + delayMs })
            await waitForRetry(delayMs, signal)
            continue
          }

          case "Compacted": {
            // The provider rejected the request as too long: summarize once, retry.
            if (!recoverOverflow) return { continuing: false, stopped: false, failed: outcome.error }
            recoverOverflow = false
            checkSize = false
            const result = await compactHistory("overflow", estimate ?? estimateTokens(chatMessages, schemas))
            if (result.status === "failed") return { continuing: false, stopped: false, failed: result.error }
            if (result.status === "skipped" && !signal?.aborted) {
              return { continuing: false, stopped: false, failed: outcome.error }
            }
            continue
          }

          case "Failed":
            return { continuing: false, stopped: false, failed: outcome.error }

          case "OutputLimit": {
            // finish=length: the response was truncated. Continue at most twice in a
            // row, then fail (anti-rabbit-hole guard, mirrors llm.ts).
            const recent = store.recentSteps(sessionID, 3)
            const exhausted = recent.length === 3 && recent.every((s) => s.finish === "length")
            if (exhausted) {
              return {
                continuing: false,
                stopped: false,
                failed: new StepFailedError({
                  type: "output-limit",
                  message: "Response still truncated after two output token limit continuations",
                }),
              }
            }
            if (outcome.needsContinuation) return { continuing: true, stopped: false }
            injectSynthetic(sessionID, CONTINUE_AFTER_OUTPUT_LIMIT)
            continue
          }

          case "EmptyResponse": {
            const recent = store.recentSteps(sessionID, 3)
            const exhausted =
              recent.length === 3 &&
              recent.every((s) => !s.visible && (s.finish === "stop" || s.finish === "tool_calls"))
            if (exhausted) {
              return {
                continuing: false,
                stopped: false,
                failed: new StepFailedError({
                  type: "empty-response",
                  message: "Response remained empty after two continuations",
                }),
              }
            }
            injectSynthetic(sessionID, CONTINUE_AFTER_EMPTY_RESPONSE)
            continue
          }
        }
      }
    }

    while (true) {
      if (signal?.aborted) return
      const ready = await advanceToStep()
      if (!ready) return // turn complete
      const result = await runStep(ready)
      if (result.failed) throw result.failed
      if (result.stopped) return
      step++
      position = result.continuing ? { tag: "Continue", step } : { tag: "BetweenTurns" }
    }
  }

  return { drain }
}
