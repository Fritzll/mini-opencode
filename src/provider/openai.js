// Mirrors opencode's provider layer (@opencode/ai → AI.Service, llm.stream; the OpenAI
// Chat protocol in packages/ai/src/protocols/openai-chat.ts). One streaming call to any
// OpenAI-compatible server (Ollama, LM Studio, vLLM, llama.cpp...).
// Emits the same event vocabulary the step consumer expects:
//   { type: "text", delta }            — assistant text as it streams
//   { type: "reasoning", delta }        — reasoning/thinking deltas (reasoning_content), as they stream
//   { type: "tool-call", id, name, arguments } — a COMPLETE tool call, emitted only at
//                                            stream end and only when the finish reason
//                                            allows finalization (upstream canFinalizeTools:
//                                            "stop" | "tool-calls"); truncated calls never run
//   { type: "finish", reason, usage }  — finish_reason + token usage
// Errors are mapped to typed failures (mirrors AIError reasons):
//   ContextOverflow, PayloadTooLarge → Compacted outcome
//   Network/timeout/429/5xx          → retryable (Retry outcome with backoff)
//   everything else                  → provider error, not retryable
export class ProviderError extends Error {
  constructor(reason, message, { retryable = false, retryAfterMs, code } = {}) {
    super(message)
    this.name = "ProviderError"
    this.reason = reason // "ContextOverflow" | "PayloadTooLarge" | "Network" | "Provider" | "ContentFilter" | "InvalidRequest"
    this.retryable = retryable
    this.retryAfterMs = retryAfterMs
    this.code = code
  }
}

export class OpenAIProvider {
  constructor({
    baseURL, apiKey = "not-needed", model, maxTokens, reasoningEffort, streamUsage = true,
    maxTokensField, parallelToolCalls, temperature, topP, fetchImpl = fetch,
  }) {
    this.baseURL = baseURL.replace(/\/$/, "")
    this.apiKey = apiKey
    this.model = model
    const host = new URL(baseURL).hostname
    this.openAIHost = host === "api.openai.com"
      || [".openai.azure.com", ".cognitiveservices.azure.com", ".services.ai.azure.com"].some((domain) => host.endsWith(domain))
    this.maxTokens = maxTokens
    this.maxTokensField = maxTokensField ?? (this.openAIHost ? "max_completion_tokens" : "max_tokens")
    this.streamUsage = streamUsage
    this.parallelToolCalls = parallelToolCalls
    this.temperature = temperature
    this.topP = topP
    this.reasoningEffort = reasoningEffort // reasoning option (→ reasoning_effort)
    this.#fetch = fetchImpl
  }

  #fetch

  /**
   * Streams one completion. `messages` are OpenAI chat messages, `tools` are tool schemas.
   * Yields events; throws ProviderError on failure. Aborts via AbortSignal.
   */
  async *stream({ messages, tools, signal, maxTokens = this.maxTokens }) {
    const body = { model: this.model, messages, stream: true }
    // Ask for token usage in the final stream chunk (supported by OpenAI,
    // Ollama, LM Studio, vLLM and llama.cpp servers).
    if (this.streamUsage) body.stream_options = { include_usage: true }
    if (this.openAIHost) body.store = false
    if (tools && tools.length > 0) {
      body.tools = this.openAIHost
        ? tools.map((tool) => tool.type === "function" ? { ...tool, function: { strict: false, ...tool.function } } : tool)
        : tools
      body.tool_choice = "auto"
      if (this.parallelToolCalls !== undefined) body.parallel_tool_calls = this.parallelToolCalls
    } else if (messages.some((m) => m.role === "tool" || m.tool_calls?.length)) {
      body.tools = []
    }
    if (maxTokens !== undefined) body[this.maxTokensField] = maxTokens
    if (this.reasoningEffort !== undefined) body.reasoning_effort = this.reasoningEffort
    if (this.temperature !== undefined) body.temperature = this.temperature
    if (this.topP !== undefined) body.top_p = this.topP

    let res
    try {
      res = await this.#fetch(`${this.baseURL}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.apiKey}`,
          accept: "text/event-stream",
        },
        body: JSON.stringify(body),
        signal,
      })
    } catch (err) {
      if (signal?.aborted) throw err
      throw transportError(err, "Could not reach the model server")
    }

    if (!res.ok) {
      const text = await res.text().catch(() => "")
      signal?.throwIfAborted()
      throw mapProviderError(res.status, text, res.headers)
    }

    // Tool calls accumulate across SSE chunks in a sparse map keyed by the chunk's
    // numeric index — the same state the upstream tool-stream parser keeps. Deltas for
    // different indexes arrive independently and may interleave (call 0, call 1, call 0
    // again), so nothing is flushed mid-stream: a call is only complete when the stream
    // says the model is done.
    const pending = new Map() // index -> { id, name, arguments }
    const indexByID = new Map()
    let latestIndex = 0
    let nextIndex = 0
    let finishReason
    let usage

    const handleFrame = function* (frame) {
      // SSE: a frame is one or more `data:` lines; multiple data lines join with "\n".
      // Comment lines (":...") and other fields (event:, id:, retry:) are ignored.
      const dataLines = []
      for (const line of frame.split(/\r\n|\n|\r/)) {
        if (line.length === 0 || line.startsWith(":")) continue
        if (!line.startsWith("data:")) continue
        dataLines.push(line.slice(5).replace(/^ /, ""))
      }
      if (dataLines.length === 0) return
      const data = dataLines.join("\n")
      if (data === "[DONE]") return
      let json
      try {
        json = JSON.parse(data)
      } catch {
        return // skip malformed frames (upstream tolerates unknowns; fails only on documented shapes)
      }
      if (json?.error) throw mapProviderError(undefined, JSON.stringify(json.error), res.headers)
      if (json?.usage) usage = normalizeUsage(json.usage)
      const choice = json?.choices?.[0]
      if (!choice) return
      const delta = choice.delta ?? {}
      if (typeof delta.content === "string" && delta.content.length > 0) {
        yield { type: "text", delta: delta.content }
      }
      // Reasoning models stream their thinking in `reasoning_content` (llama.cpp,
      // vLLM, Ollama and other OpenAI-compatible servers); opencode shows it in a
      // collapsible "Thinking" section and replays it on later requests.
      const reasoning = [delta.reasoning_content, delta.reasoning, delta.reasoning_text]
        .find((value) => typeof value === "string" && value.length > 0)
      if (reasoning !== undefined) yield { type: "reasoning", delta: reasoning }
      const toolDeltas = Array.isArray(delta.tool_calls) ? delta.tool_calls : []
      for (const tc of toolDeltas) {
        if (!tc || typeof tc !== "object") continue
        const idx = indexByID.get(tc.id) ?? tc.index ?? (tc.id ? nextIndex : latestIndex)
        latestIndex = idx
        nextIndex = Math.max(nextIndex, idx + 1)
        if (!pending.has(idx)) pending.set(idx, { id: "", name: "", arguments: "" })
        const call = pending.get(idx)
        if (tc.id) {
          call.id = tc.id
          indexByID.set(tc.id, idx)
        }
        if (typeof tc.function?.name === "string") call.name += tc.function.name
        if (typeof tc.function?.arguments === "string") call.arguments += tc.function.arguments
      }
      if (choice.finish_reason) finishReason = normalizeFinishReason(choice.finish_reason)
    }

    // SSE permits LF, CRLF and CR line endings, including within one frame.
    const decoder = new TextDecoder()
    let buffer = ""
    try {
      for await (const chunk of res.body) {
        signal?.throwIfAborted()
        buffer += decoder.decode(chunk, { stream: true })
        let sep
        while ((sep = /(?:\r\n|\r(?!\n)|\n){2}/.exec(buffer)) !== null) {
          yield* handleFrame(buffer.slice(0, sep.index))
          buffer = buffer.slice(sep.index + sep[0].length)
        }
      }
      buffer += decoder.decode()
      if (buffer.trim().length > 0) yield* handleFrame(buffer)
    } catch (err) {
      if (signal?.aborted || err instanceof ProviderError) throw err
      throw transportError(err, "The model response stream was interrupted")
    }

    // Upstream completion rule (canFinalizeTools in protocols/shared.ts): tool calls
    // finalize only when the stream ended with "stop" or "tool-calls". A truncated
    // stream (finish=length, content_filter, ...) leaves its pending calls unexecuted —
    // the model sees its text and the step continues or fails on its own.
    if (finishReason === "network_error") {
      throw new ProviderError("Network", "The model server reported a stream failure.", { retryable: true })
    }
    if (finishReason === "error") throw new ProviderError("Provider", "The model server reported an error.")
    if (finishReason === "stop" || finishReason === "tool_calls") {
      for (const [idx, call] of [...pending.entries()].sort((a, b) => a[0] - b[0])) {
        if (!call.name) continue
        yield { type: "tool-call", id: call.id || `call_${idx}`, name: call.name, arguments: call.arguments || "{}" }
      }
    }
    pending.clear()

    if (!finishReason) {
      // Stream ended without a finish reason: treat as an incomplete stream (retryable),
      // mirroring opencode's "incomplete-stream" provider problem. Pending calls are
      // dropped, never executed (to-llm-message.ts drops calls cut off before they ran).
      throw new ProviderError("Provider", "The provider response ended without a finish reason.", { retryable: true })
    }
    yield { type: "finish", reason: finishReason, usage: usage ?? null }
  }
}

function normalizeFinishReason(reason) {
  if (reason === "end") return "stop"
  if (reason === "model_context_window_exceeded") return "length"
  if (reason === "sensitive") return "content_filter"
  if (reason === "function_call") return "tool_calls"
  return reason
}

function normalizeUsage(u) {
  const inputTokens = u.prompt_tokens ?? 0
  const reportedOutput = u.completion_tokens ?? 0
  const reasoningTokens = u.completion_tokens_details?.reasoning_tokens ?? 0
  // Some compatible endpoints count reasoning outside completion_tokens.
  const reasoningOutsideOutput = u.total_tokens === inputTokens + reportedOutput + reasoningTokens
  const outputTokens = reportedOutput + (reasoningOutsideOutput ? reasoningTokens : 0)
  return {
    inputTokens,
    outputTokens,
    reasoningTokens,
    cacheReadTokens: u.prompt_tokens_details?.cached_tokens ?? u.prompt_cache_hit_tokens ?? 0,
    cacheWriteTokens: u.prompt_tokens_details?.cache_write_tokens ?? 0,
    totalTokens: u.total_tokens ?? inputTokens + outputTokens,
  }
}

function transportError(err, message) {
  const code = err?.cause?.code ?? err?.code
  const timeout = err?.name === "TimeoutError" || code === "ETIMEDOUT" || /^UND_ERR_.*_TIMEOUT$/.test(code)
  return new ProviderError(timeout ? "Timeout" : "Network", `${message}: ${err?.message ?? err}`, { retryable: true, code })
}

function readRetryAfter(headers) {
  const milliseconds = headers?.get("retry-after-ms")?.trim()
  if (milliseconds && Number.isFinite(Number(milliseconds)) && Number(milliseconds) >= 0) return Number(milliseconds)
  const retryAfter = headers?.get("retry-after")?.trim()
  if (!retryAfter) return undefined
  if (/^\d+(\.\d+)?$/.test(retryAfter)) {
    const delay = Number(retryAfter) * 1000
    return Number.isFinite(delay) ? delay : undefined
  }
  const date = Date.parse(retryAfter)
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined
}

function mapProviderError(status, text, headers) {
  const snippet = text.slice(0, 300)
  let code
  try {
    const body = JSON.parse(text)
    const info = body?.error ?? body
    code = info?.code ?? info?.type
  } catch {
    // Upstream proxies may return plain text or HTML.
  }
  const retry = { code, retryable: true, retryAfterMs: readRetryAfter(headers) }
  if (status === 401 || status === 403) return new ProviderError("InvalidRequest", `Authentication failed (${status}): ${snippet}`, { code })
  if (status === 404) return new ProviderError("InvalidRequest", `Model or endpoint not found (404): ${snippet}`, { code })
  if (status === 413 || /payload too large|request entity too large/i.test(text)) {
    return new ProviderError("PayloadTooLarge", `Request payload too large: ${snippet}`, { code })
  }
  if (/context[_ ]length|maximum context|too many tokens|context[_ ]window|prompt is too long/i.test(text)) {
    return new ProviderError("ContextOverflow", `Context overflow: ${snippet}`, { code })
  }
  if (status === 429 || /rate[_ ]limit|too many requests/i.test(text)) {
    return new ProviderError("RateLimit", `Model server rate limit: ${snippet}`, retry)
  }
  if (status === 408 || status === 504) {
    return new ProviderError("Timeout", `Model server timed out (${status}): ${snippet}`, retry)
  }
  if (status === 409 || status >= 500 || /server[_ ]error|overloaded/i.test(text)) {
    return new ProviderError("Provider", `Server error${status ? ` (${status})` : ""}: ${snippet}`, retry)
  }
  return new ProviderError("Provider", `Provider error${status ? ` (${status})` : ""}: ${snippet}`, { code })
}

/**
 * Converts projected history messages into OpenAI chat messages.
 * Mirrors openai-chat.ts lowerMessages + to-llm-message.ts:
 *   - system: the baseline prompt and the instruction sources are joined into one
 *     system message (the adapter's joinText over request.system)
 *   - assistant: reasoning-only messages are skipped; content is null when the message
 *     has tool calls but no text; reasoning is replayed on the provider's scalar field
 *     (`reasoning_content` on generic OpenAI-compatible servers) when replayReasoning
 *   - tool: results pair with their call by tool_call_id; error text is already
 *     prefixed by the step, so it is passed through unchanged
 */
export function toChatMessages(system, messages, { replayReasoning = true } = {}) {
  const out = [{ role: "system", content: system }]
  for (const m of messages) {
    if (m.role === "user") {
      out.push({ role: "user", content: m.content })
    } else if (m.role === "assistant") {
      const text = m.content ?? ""
      const toolCalls = m.toolCalls ?? []
      // Reasoning-only (or empty) assistant messages never reach the wire.
      if (text.length === 0 && toolCalls.length === 0) continue
      const msg = { role: "assistant", content: text.length === 0 && toolCalls.length > 0 ? null : text }
      if (toolCalls.length > 0) {
        msg.tool_calls = toolCalls.map((tc) => ({
          id: tc.id,
          type: "function",
          function: { name: tc.name, arguments: tc.arguments || "{}" },
        }))
      }
      if (replayReasoning && m.reasoning) msg.reasoning_content = m.reasoning
      out.push(msg)
    } else if (m.role === "tool") {
      out.push({ role: "tool", tool_call_id: m.toolCallId, content: m.content })
    }
  }
  return sanitizeToolCalls(out)
}

/**
 * OpenAI-compatible servers reject an assistant tool_calls message unless every call is
 * followed by a tool result (e.g. after an interrupt mid-step). Drop unanswered calls,
 * keep visible assistant text, and ignore orphan or duplicate tool results.
 */
function sanitizeToolCalls(messages) {
  const sanitized = []
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]
    if (message.role === "tool") continue
    if (!message.tool_calls) {
      sanitized.push(message)
      continue
    }
    const results = new Map()
    while (messages[i + 1]?.role === "tool") {
      const result = messages[++i]
      if (!results.has(result.tool_call_id)) results.set(result.tool_call_id, result)
    }
    const calls = message.tool_calls.filter((call) => results.has(call.id))
    if (calls.length > 0) {
      sanitized.push({ ...message, tool_calls: calls }, ...calls.map((call) => results.get(call.id)))
    } else if (message.content) {
      const { tool_calls, ...text } = message
      sanitized.push(text)
    }
  }
  return sanitized
}
