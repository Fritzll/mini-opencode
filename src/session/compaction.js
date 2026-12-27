// Text compaction for OpenAI-compatible endpoints, adapted from OpenCode.
import { Event } from "../bus.js"
import { makeRetry, waitForRetry } from "./runner/retry.js"
import { buildPrompt, matchesSummaryTemplate, NUDGE } from "./compaction-prompt.js"

const KEEP_TOKENS = 15_000
const UNKNOWN_WINDOW = 200_000
const SHRINK_STEPS = [0.85, 0.7, 0.5, 0.35]

export function estimateTokens(messages, tools = []) {
  // Wire-size estimate includes tool definitions, arguments, results and reasoning.
  return Math.ceil((JSON.stringify(messages).length + JSON.stringify(tools).length) / 4)
}

export function contextCeiling(window, outputTokens) {
  if (!Number.isFinite(window) || window <= 0) return Infinity
  const defaultReserve = Math.max(Math.floor(window * 0.15), window >= 32_000 ? 16_000 : 0)
  const outputReserve = Number.isFinite(outputTokens) && outputTokens > 0 && outputTokens < window ? outputTokens : 0
  return Math.max(1, Math.floor(window - Math.max(defaultReserve, outputReserve)))
}

function keepBoundary(messages, budget) {
  const starts = messages.flatMap((message, index) =>
    message.role === "user" && !message.synthetic ? [index] : [],
  )
  let boundary = messages.length
  let remaining = budget
  for (let i = starts.length - 1; i >= 0; i--) {
    const start = starts[i]
    const size = estimateTokens(messages.slice(start, boundary))
    if (size > remaining) return boundary
    remaining -= size
    boundary = start
  }
  // If every exchange fits, keep only the newest one. A single exchange with no
  // historical prefix has to be summarized in full.
  return starts.at(-1) > 0 ? starts.at(-1) : messages.length
}

function formatHistory(messages, tokenBudget) {
  const entries = []
  // Reserve overhead for role markers, line breaks, and JSON escaping on the wire.
  let remaining = tokenBudget * 3
  const toolLimit = Math.min(12_000, Math.max(200, Math.floor(tokenBudget * 0.6)))
  for (let i = messages.length - 1; i >= 0 && remaining > 80; i--) {
    const message = messages[i]
    const label = `${message.role}${message.toolCallId ? ` (${message.toolCallId})` : ""}: `
    const details = (message.toolCalls ?? [])
      .map((call) => `\nTool call ${call.name} (${call.id}): ${call.arguments ?? ""}`)
      .join("")
    const limit = Math.min(remaining - label.length, message.role === "tool" ? toolLimit : remaining)
    if (limit <= 40) break
    const content = `${message.content ?? ""}${details}`
    const body = content.length <= limit
      ? content
      : `${content.slice(0, Math.floor(limit * 0.65))}\n[omitted]\n${content.slice(-Math.floor(limit * 0.25))}`
    entries.push(label + body)
    remaining -= label.length + body.length + 2
  }
  return entries.reverse().join("\n\n")
}

function overflow(error) {
  return error?.reason === "ContextOverflow" || error?.reason === "PayloadTooLarge"
}

async function summarize({ provider, head, checkpoint, prompt, budget, maxTokens, retryBaseMs, onRetry, onUsage, signal }) {
  const retry = makeRetry({ baseMs: retryBaseMs })
  let body = formatHistory(head, budget)
  const originalSize = Math.ceil(body.length / 3)
  let shrink = 0
  let nudged = false
  while (true) {
    signal?.throwIfAborted()
    try {
      let summary = ""
      let finish
      for await (const ev of provider.stream({
        messages: [
          ...(checkpoint ? [checkpoint] : []),
          ...(body ? [{ role: "user", content: body }] : []),
          { role: "user", content: prompt },
          ...(nudged ? [{ role: "user", content: NUDGE }] : []),
        ],
        maxTokens,
        signal,
      })) {
        signal?.throwIfAborted()
        if (ev.type === "text") summary += ev.delta
        if (ev.type === "finish") {
          finish = ev.reason
          if (ev.usage) onUsage(ev.usage)
        }
      }
      signal?.throwIfAborted()
      if (finish === "length") throw new Error("Compaction summary reached the output token limit")
      if (finish === "content_filter") throw new Error("Compaction summary was blocked by the provider")
      if (finish !== "tool_calls" && matchesSummaryTemplate(summary)) return summary.trim()
      if (nudged) {
        throw new Error(summary.trim() ? "Compaction summary did not match the required template" : "Compaction produced no summary")
      }
      nudged = true
    } catch (error) {
      signal?.throwIfAborted()
      if (overflow(error)) {
        let smaller = body
        while (smaller.length >= body.length && shrink < SHRINK_STEPS.length) {
          smaller = formatHistory(head, Math.floor(Math.min(budget, originalSize) * SHRINK_STEPS[shrink++]))
        }
        if (!smaller || smaller.length >= body.length) throw error
        body = smaller
      } else {
        const decision = retry.next(error)
        if (!decision.retry) throw error
        await onRetry(decision)
      }
    }
  }
}

export async function compact({
  store, bus, provider, sessionID, reason, signal, contextWindow, retryBaseMs, estimate,
}) {
  const messages = store.transcript(sessionID)
  if (signal?.aborted || !messages.some((message) => message.seq !== undefined)) return { status: "skipped" }

  const window = contextWindow ?? UNKNOWN_WINDOW
  const ceiling = contextCeiling(window, provider.maxTokens)
  // Leave room for the summary and for new tools/results on subsequent steps.
  const boundary = keepBoundary(messages, Math.min(KEEP_TOKENS, Math.floor(ceiling * 0.4)))
  const hasCheckpoint = messages[0]?.synthetic && messages[0]?.seq === undefined
  const checkpoint = hasCheckpoint ? { role: "user", content: messages[0].content } : undefined
  const prompt = buildPrompt(hasCheckpoint, checkpoint?.content.includes("## Additional Context"))
  const head = messages.slice(hasCheckpoint ? 1 : 0, boundary)
  const beforeSeq = messages[boundary]?.seq ?? null
  const maxTokens = Math.max(1, Math.min(
    Number.isFinite(provider.maxTokens) && provider.maxTokens > 0 ? provider.maxTokens : 4096,
    Math.floor(window * 0.15),
  ))
  const requestBudget = reason === "overflow" && estimate !== undefined
    ? Math.min(ceiling, Math.floor(estimate * SHRINK_STEPS[0]))
    : ceiling
  const budget = Math.max(1, requestBudget - estimateTokens([
    ...(checkpoint ? [checkpoint] : []),
    { role: "user", content: prompt },
    { role: "user", content: NUDGE },
  ]))
  const onRetry = async ({ attempt, delayMs }) => {
    bus.publish(Event.Retry, { sessionID, attempt, delayMs, at: Date.now() + delayMs })
    await waitForRetry(delayMs, signal)
  }
  let usage
  const onUsage = ({ inputTokens = 0, outputTokens = 0 }) => {
    usage ??= { inputTokens: 0, outputTokens: 0 }
    usage.inputTokens += inputTokens
    usage.outputTokens += outputTokens
  }

  store.append(sessionID, Event.CompactionStarted, { sessionID, reason })
  bus.publish(Event.CompactionStarted, { sessionID, reason })
  try {
    const summary = await summarize({ provider, head, checkpoint, prompt, budget, maxTokens, retryBaseMs, onRetry, onUsage, signal })
    store.append(sessionID, Event.Compacted, { sessionID, summary, beforeSeq, reason, usage })
    bus.publish(Event.Compacted, { sessionID, reason, usage })
    return { status: "completed", summary }
  } catch (error) {
    const props = { sessionID, reason, usage, error: signal?.aborted ? "Compaction interrupted" : String(error?.message ?? error) }
    store.append(sessionID, Event.CompactionFailed, props)
    bus.publish(Event.CompactionFailed, props)
    return signal?.aborted ? { status: "skipped" } : { status: "failed", error }
  }
}
