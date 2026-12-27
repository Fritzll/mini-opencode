// Mirrors packages/core/src/session/inbox.ts — durable prompt admission, separate from
// model execution. A prompt is never run directly: it is enqueued here, and the drain
// promotes items into history at step boundaries.
//
// Reach semantics (from runner/index.ts `reach` and the session-core rules):
//   - mid-turn step boundaries take STEERS only (input that redirects the running turn)
//   - at an idle boundary, steers take priority; otherwise exactly one queued PROMPT
//     delivers before the runner reevaluates continuation (one item per boundary, so
//     each prompt gets its own turn and the runner re-checks in between)
//   - controls (manual compaction, move) are taken at boundaries too
//
// Persistence: each session log records input, acknowledgment, and whether Stop parked
// the queue. Pending work and its parked state survive a restart.
import fs from "node:fs"
import path from "node:path"
import { randomBytes } from "node:crypto"

export const Delivery = { Steer: "steer", Input: "input" }

export class SessionInbox {
  #items = new Map() // sessionID -> item[] (insertion order)
  #parked = new Set()
  #dir // optional persistence directory

  constructor({ dir } = {}) {
    this.#dir = dir
    if (dir) {
      fs.mkdirSync(dir, { recursive: true })
      this.#load()
    }
  }

  #file(sessionID) {
    return path.join(this.#dir, `${sessionID}.jsonl`)
  }

  #load() {
    for (const f of fs.readdirSync(this.#dir).filter((f) => f.endsWith(".jsonl"))) {
      const sessionID = f.replace(/\.jsonl$/, "")
      const items = new Map()
      for (const line of fs.readFileSync(path.join(this.#dir, f), "utf8").split("\n")) {
        if (!line.trim()) continue
        const e = JSON.parse(line)
        if (e.type === "parked") this.#parked.add(sessionID)
        else if (e.type === "unparked") this.#parked.delete(sessionID)
        else if (e.type === "consumed") items.delete(e.id)
        else items.set(e.id, e)
      }
      if (items.size > 0) this.#items.set(sessionID, [...items.values()])
    }
  }

  #append(sessionID, record) {
    if (this.#dir) fs.appendFileSync(this.#file(sessionID), JSON.stringify(record) + "\n")
  }

  enqueue(sessionID, text, { delivery = Delivery.Input, skills } = {}) {
    const item = {
      id: randomBytes(8).toString("hex"),
      sessionID,
      type: "prompt",
      delivery,
      text,
      ...(skills?.length ? { skills } : {}),
      createdAt: Date.now(),
      consumed: false,
    }
    this.#append(sessionID, item)
    const list = this.#items.get(sessionID) ?? []
    list.push(item)
    this.#items.set(sessionID, list)
    return item
  }

  enqueueControl(sessionID, type, payload = {}) {
    const item = {
      id: randomBytes(8).toString("hex"),
      sessionID,
      type: "control",
      control: type,
      payload,
      delivery: Delivery.Input,
      createdAt: Date.now(),
      consumed: false,
    }
    this.#append(sessionID, item)
    const list = this.#items.get(sessionID) ?? []
    list.push(item)
    this.#items.set(sessionID, list)
    return item
  }

  #list(sessionID) {
    return this.#items.get(sessionID) ?? []
  }

  pending(sessionID) {
    return this.#list(sessionID).filter((i) => !i.consumed)
  }

  isParked(sessionID) {
    return this.#parked.has(sessionID)
  }

  park(sessionID) {
    if (this.isParked(sessionID)) return
    this.#append(sessionID, { type: "parked" })
    this.#parked.add(sessionID)
  }

  unpark(sessionID) {
    if (!this.isParked(sessionID)) return
    this.#append(sessionID, { type: "unparked" })
    this.#parked.delete(sessionID)
  }

  /** Session IDs with unconsumed work (used by startup recovery). */
  pendingSessions() {
    return [...this.#items.entries()].filter(([, items]) => items.some((i) => !i.consumed)).map(([id]) => id)
  }

  has(sessionID, type) {
    return this.pending(sessionID).some((i) => i.type === type)
  }

  /**
   * The inbox boundary check (mirrors SessionInbox.boundary + the delivery rules):
   * what may be promoted at this point in the drain.
   *   reach "steer"  -> the batch of steers, or Empty
   *   reach "input"  -> controls first; then steers take priority; otherwise exactly
   *                     ONE queued prompt delivers (the runner reevaluates after each)
   * Returns { _tag: "Control", item } | { _tag: "Promote", items } | { _tag: "Empty" }
   */
  boundary(sessionID, reach) {
    const pending = this.pending(sessionID)
    const control = pending.find((i) => i.type === "control")
    if (control) return { _tag: "Control", item: control }
    if (this.isParked(sessionID)) return { _tag: "Empty" }
    const steers = pending.filter((i) => i.type === "prompt" && i.delivery === Delivery.Steer)
    if (steers.length > 0) return { _tag: "Promote", items: steers }
    if (reach === "steer") return { _tag: "Empty" }
    const prompt = pending.find((i) => i.type === "prompt")
    if (!prompt) return { _tag: "Empty" }
    return { _tag: "Promote", items: [prompt] }
  }

  /** Marks promoted items consumed; returns how many user inputs were promoted (for title generation). */
  promote(sessionID, items) {
    for (const item of items) {
      this.#append(sessionID, { type: "consumed", id: item.id })
      const found = this.#list(sessionID).find((i) => i.id === item.id)
      if (found) found.consumed = true
    }
    return items.filter((i) => i.type === "prompt").length
  }

  consumeControl(sessionID, item) {
    item.consumed = true
    this.#append(sessionID, { type: "consumed", id: item.id })
  }

  /** Discard all pending items. */
  clear(sessionID) {
    for (const item of this.pending(sessionID)) this.#append(sessionID, { type: "consumed", id: item.id })
    this.#items.set(sessionID, [])
  }
}
