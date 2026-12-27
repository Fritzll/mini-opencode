// Mirrors packages/core/src/session/runner/step.ts — ONE step attempt:
//   1. stream the model (llm.stream)
//   2. fork a tool execution for every tool-call event AS IT ARRIVES (parallel, while the
//      model keeps generating) — opencode does this with forkScoped fibers
//   3. settle everything durably (tool called/result events, step ended + usage)
//   4. classify the outcome (Completed / Retry / Compacted / OutputLimit / EmptyResponse /
//      Interrupt) for the drain loop to act on
// A declined permission is a user interaction: it stops the turn (like Permission.DeclinedError).
// Tool errors settle as results the model can read (like Tool.Error → failTool).
import { randomBytes } from "node:crypto"
import { Event } from "../../bus.js"
import { PermissionDeclined } from "../../permission.js"
import { parseToolArguments } from "../../tools/index.js"

export class StepFailedError extends Error {
  constructor(error) {
    super(error.message ?? String(error))
    this.name = "StepFailedError"
    this.error = error
  }
}

export async function attempt(input) {
  const {
    sessionID,
    store,
    bus,
    provider,
    tools,
    chatMessages,
    toolSchemas,
    permission,
    cwd,
    signal,
    stepNumber,
    lastStep,
  } = input

  const stepID = randomBytes(6).toString("hex")
  const byName = new Map(tools.map((t) => [t.name, t]))
  const toolAbort = new AbortController()
  const toolSignal = toolAbort.signal
  const onOuterAbort = () => toolAbort.abort(signal.reason)

  store.append(sessionID, "message.step.started", { sessionID, stepID, step: stepNumber })
  bus.publish(Event.StepStarted, { sessionID, stepID, step: stepNumber })

  let text = ""
  let reasoning = ""
  let finish = null
  let usage = null
  let streamError = null
  let userInteraction = null // { callID, message } — a declined permission
  const toolRuns = [] // promises, one per tool call
  const toolCalls = [] // { id, name } completed calls, for the outcome

  const recordResult = (callID, output, isError) => {
    store.append(sessionID, "message.part.tool.result", { sessionID, stepID, callID, output, isError: isError === true })
    bus.publish(Event.ToolResult, { sessionID, stepID, callID, output, isError: isError === true })
  }

  const executeTool = async (call) => {
    store.append(sessionID, "message.part.tool.called", {
      sessionID,
      stepID,
      callID: call.id,
      name: call.name,
      arguments: call.arguments,
    })
    bus.publish(Event.ToolCalled, { sessionID, stepID, callID: call.id, name: call.name, arguments: call.arguments })

    const tool = byName.get(call.name) ?? (call.name === "bash" ? byName.get("shell") : undefined)
    if (!tool) {
      recordResult(call.id, `Error: unknown tool "${call.name}"`, true)
      return
    }
    // The last step of an agent's allowance refuses tool calls (mirrors step.ts executeTool).
    if (lastStep) {
      recordResult(call.id, "Error: Tools are disabled on the last step. Answer in plain text.", true)
      return
    }
    let args
    try {
      args = parseToolArguments(tool, call)
    } catch (err) {
      recordResult(call.id, `Error: ${err.message}`, true)
      return
    }
    try {
      toolSignal.throwIfAborted()
      await permission.check(tool, args, { sessionID, signal: toolSignal })
    } catch (err) {
      if (err instanceof PermissionDeclined) {
        // Settle the call, remember it as a user interaction, and stop sibling tools.
        recordResult(call.id, err.message, true)
        userInteraction = { callID: call.id, message: err.message }
        toolAbort.abort()
        return
      }
      recordResult(call.id, `Error: ${err.message}`, true)
      return
    }
    try {
      toolSignal.throwIfAborted()
      const output = await tool.execute(args, { signal: toolSignal, cwd })
      toolSignal.throwIfAborted()
      recordResult(call.id, output, false)
    } catch (err) {
      // Tool errors settle as results the model sees (Tool.Error in opencode).
      recordResult(call.id, `Error: ${err?.message ?? err}`, true)
    }
  }

  // Stream the provider; fork tools as calls complete.
  if (signal?.aborted) onOuterAbort()
  else signal?.addEventListener("abort", onOuterAbort, { once: true })
  try {
    signal?.throwIfAborted()
    for await (const ev of provider.stream({ messages: chatMessages, tools: toolSchemas, signal })) {
      if (signal?.aborted) break
      if (ev.type === "text") {
        text += ev.delta
        bus.publish(Event.TextPart, { sessionID, stepID, delta: ev.delta }) // transient, for live UI
      } else if (ev.type === "reasoning") {
        reasoning += ev.delta
        bus.publish(Event.ReasoningPart, { sessionID, stepID, delta: ev.delta }) // transient, for live UI
      } else if (ev.type === "tool-call") {
        toolCalls.push({ id: ev.id, name: ev.name })
        toolRuns.push(executeTool(ev)) // fire without awaiting: runs concurrently with the stream
      } else if (ev.type === "finish") {
        finish = ev.reason
        usage = ev.usage
      }
    }
  } catch (err) {
    if (!signal?.aborted) streamError = err
  } finally {
    // Tools and their permission prompts can still be pending after the provider ends.
    await Promise.allSettled(toolRuns)
    signal?.removeEventListener("abort", onOuterAbort)
  }

  // Settle the assistant text, its reasoning, and the step durably.
  if (reasoning.length > 0) {
    store.append(sessionID, "message.part.reasoning", { sessionID, stepID, text: reasoning })
    bus.publish(Event.ReasoningPartDone, { sessionID, stepID, text: reasoning })
  }
  if (text.length > 0) {
    store.append(sessionID, "message.part.text", { sessionID, stepID, text })
    bus.publish(Event.TextPartDone, { sessionID, stepID, text })
  }
  const interrupted = signal?.aborted === true
  if (finish !== null || streamError || interrupted || userInteraction) {
    const settledFinish = interrupted || userInteraction ? "interrupted" : streamError ? "error" : finish
    store.append(sessionID, "message.step.ended", {
      sessionID,
      stepID,
      finish: settledFinish,
      usage,
      error: streamError ? String(streamError.message) : undefined,
    })
    bus.publish(Event.StepEnded, { sessionID, stepID, finish: settledFinish, usage })
  }

  // ---- Outcome classification (mirrors step.ts's tail) ----

  if (userInteraction || interrupted) {
    return { type: "Interrupt", reason: interrupted && !userInteraction ? "shutdown" : "user" }
  }

  if (streamError) {
    const reason = streamError.reason
    // A partial text attempt can be retried. Once tools were dispatched, a
    // repeat request could cause them to run twice.
    if (toolCalls.length > 0) return { type: "Failed", error: streamError }
    if (reason === "ContextOverflow" || reason === "PayloadTooLarge") {
      return { type: "Compacted", error: streamError }
    }
    if (streamError.retryable === true) {
      return { type: "Retry", error: streamError }
    }
    return { type: "Failed", error: streamError }
  }

  if (finish === "length") {
    return { type: "OutputLimit", needsContinuation: toolCalls.length > 0 && !lastStep }
  }
  const visibleOutput = text.trim().length > 0 || toolCalls.length > 0
  if ((finish === "stop" || finish === "tool_calls") && !visibleOutput) {
    return { type: "EmptyResponse" }
  }
  if (finish === "content_filter") {
    return { type: "Failed", error: new Error("The provider response was filtered (content-filter).") }
  }
  return {
    type: "Completed",
    // The drain loops while the model made tool calls and the step allowance is not exhausted.
    needsContinuation: toolCalls.length > 0 && !lastStep,
  }
}
