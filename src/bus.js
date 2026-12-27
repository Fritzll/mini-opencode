// Mirrors packages/core/src/bus.ts — the process-wide event bus.
// Everything that happens in a session is published here; the store persists
// the durable subset, the CLI renders the rest live.
import { EventEmitter } from "node:events"

export class Bus {
  #ee = new EventEmitter()

  constructor() {
    this.#ee.setMaxListeners(200)
  }

  publish(type, properties) {
    const event = { type, properties, time: Date.now() }
    this.#ee.emit(type, event)
    this.#ee.emit("*", event)
    return event
  }

  subscribe(type, handler) {
    this.#ee.on(type, handler)
    return () => this.#ee.off(type, handler)
  }
}

// Durable event types (persisted to the session log, mirrored from
// opencode's SessionEvent namespace). The rest are transient UI signals.
export const Event = {
  SessionCreated: "session.created",
  QueueChanged: "session.queue.changed",
  UserMessage: "message.user",
  StepStarted: "message.step.started",
  TextPart: "message.part.text", // transient: streamed deltas
  TextPartDone: "message.part.text.done", // transient: full text at step end
  ReasoningPart: "message.part.reasoning", // transient: streamed reasoning deltas
  ReasoningPartDone: "message.part.reasoning.done", // transient: full reasoning at step end
  ToolCalled: "message.part.tool.called",
  ToolProgress: "message.part.tool.progress", // transient
  ToolResult: "message.part.tool.result",
  StepEnded: "message.step.ended",
  Synthetic: "message.synthetic",
  CompactionStarted: "session.compaction.started",
  Compacted: "session.compaction.done",
  CompactionFailed: "session.compaction.failed",
  Retry: "session.retry", // transient: upcoming attempt and backoff
  TurnInterrupted: "session.turn.interrupted",
  Error: "session.error",
}
