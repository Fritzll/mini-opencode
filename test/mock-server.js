// A minimal OpenAI-compatible server for verifying the agent loop without a real model —
// the same role opencode's tests play with a scripted model (pilot/tests_world.rs there,
// a scripted provider here). Routes are chosen by the request's `model` field so each
// e2e scenario gets its own scripted behavior. Every request body is captured (in order)
// for request-shape assertions.
//
// Scenarios:
//   sc-tool       skill call → shell call → final text (stateless: routed by tool results
//                 already present in the messages)
//   sc-flaky      first request 503s (retry path), then behaves like sc-tool
//   sc-overflow   first request 400s with a context-length error (compaction path),
//                 answers the summary request, then recovers
//   sc-denied     always asks for shell (the e2e declines it → the turn must stop)
//   sc-plain      one text answer (system-prompt / instruction assertions)
//   sc-interleave two tool calls streamed as interleaved deltas (completion rules)
//   sc-crlf       the same answer, but framed with CRLF line endings
//   sc-truncated  text + a half-streamed tool call, finish_reason=length (no execution)
//   sc-nofinish   first stream ends with no finish reason (incomplete → retry)
//   sc-queued     one answer per turn, counted from the history (one-at-a-time promotion)
//   sc-slowtool   a shell call whose command takes ~3s (interrupt-during-tool window)
import http from "node:http"

const MODELS = [
  "sc-tool",
  "sc-flaky",
  "sc-overflow",
  "sc-denied",
  "sc-plain",
  "sc-interleave",
  "sc-crlf",
  "sc-truncated",
  "sc-nofinish",
  "sc-queued",
  "sc-slowtool",
  "sc-mcp",
  "mock-model",
]

export async function startMockServer({ port = 0 } = {}) {
  const requests = new Map() // model -> request count
  const captured = [] // every request body, in arrival order
  const server = http.createServer(async (req, res) => {
    try {
      const url = req.url.split("?")[0]
      if (req.method === "GET" && url === "/v1/models") {
        return json(res, 200, { object: "list", data: MODELS.map((id) => ({ id, object: "model" })) })
      }
      if (req.method === "POST" && url === "/v1/chat/completions") {
        const body = await readBody(req)
        const model = body.model ?? "mock-model"
        const n = (requests.get(model) ?? 0) + 1
        requests.set(model, n)
        captured.push({ model, n, body })

        const isCompaction = body.messages.some(
          (m) => m.role === "user" && typeof m.content === "string" && m.content.includes("You MUST use this format for your response"),
        )
        const toolResults = body.messages.filter((m) => m.role === "tool").map((m) => String(m.content))
        const hasSkill = toolResults.some((t) => t.includes("Git basics"))
        const hasBash = toolResults.some((t) => t.includes("canary-ok"))

        if (isCompaction) {
          const nudged = body.messages.at(-1)?.content?.startsWith("The previous response did not fill in")
          return sse(res, textChunks(model === "sc-overflow" && !nudged
            ? "An unstructured summary."
            : "## Objective\n- The user asked for a task. Earlier work is compressed here."))
        }

        if (model === "sc-denied") {
          return sse(res, toolCallChunks([{ id: "call_shell_1", name: "shell", args: { command: "echo should-not-run" } }]))
        }
        if (model === "sc-flaky" && n === 1) {
          return json(res, 503, { error: { message: "server overloaded, retry" } })
        }
        if (model === "sc-overflow") {
          if (n === 1) {
            return json(res, 400, {
              error: { message: "This model's maximum context length is 4096 tokens. However, your messages resulted in 9999 tokens. Please reduce the length of the messages." },
            })
          }
          return sse(res, textChunks("Recovered after compaction."))
        }
        if (model === "sc-plain") {
          return sse(res, textChunks("All done."))
        }
        if (model === "sc-mcp") {
          if (toolResults.length) return sse(res, textChunks(toolResults.at(-1)))
          const tool = body.tools?.find(({ function: fn }) => fn.name.startsWith("mcp_lookup_"))
          if (!tool) return sse(res, textChunks("No MCP lookup tool is connected."))
          return sse(res, toolCallChunks([{
            id: "call_mcp_lookup",
            name: tool.function.name,
            args: { query: ["mini", "opencode"] },
          }]))
        }
        if (model === "sc-interleave") {
          const done = toolResults.filter((t) => t.includes("interleave-ok")).length
          if (done >= 2) return sse(res, textChunks("Interleave verified."))
          return sse(res, interleavedToolCallChunks())
        }
        if (model === "sc-crlf") {
          return sse(res, textChunks("CRLF stream parsed."), { crlf: true })
        }
        if (model === "sc-truncated") {
          if (n === 1) return sse(res, truncatedChunks())
          return sse(res, textChunks("Done after continuation."))
        }
        if (model === "sc-nofinish") {
          // An empty stream: [DONE] with no chunks and no finish_reason (incomplete).
          if (n === 1) return sse(res, [])
          return sse(res, textChunks("Recovered from incomplete stream."))
        }
        if (model === "sc-queued") {
          const assistants = body.messages.filter((m) => m.role === "assistant").length
          if (assistants === 0) return sse(res, textChunks("Turn 1."))
          if (assistants === 1) return sse(res, textChunks("Turn 2."))
          return sse(res, textChunks("Turn 3."))
        }
        if (model === "sc-slowtool") {
          if (!hasBash) {
            // A ~5s command that still ends in the canary, so the stateless routing
            // (hasBash) advances to the final answer after it settles.
            const slow = process.platform === "win32" ? "ping -n 6 127.0.0.1 >nul; echo canary-ok" : "sleep 5; echo canary-ok"
            return sse(res, toolCallChunks([{ id: "call_slow_1", name: "shell", args: { command: slow } }]))
          }
          return sse(res, textChunks("Slow tool finished."))
        }

        // sc-tool and the default route: stateless progression by what the history holds.
        if (!hasSkill) {
          return sse(res, toolCallChunks([{ id: "call_skill_1", name: "skill", args: { id: "git-basics" } }]))
        }
        if (!hasBash) {
          return sse(res, toolCallChunks([{ id: "call_bash_1", name: "shell", args: { command: "echo canary-ok" } }]))
        }
        return sse(res, textChunks("Loop verified: the skill was loaded and shell executed successfully."))
      }
      json(res, 404, { error: { message: `no route for ${req.method} ${url}` } })
    } catch (err) {
      try {
        json(res, 500, { error: { message: String(err?.message ?? err) } })
      } catch {
        /* response already sent */
      }
    }
  })
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve))
  const addr = server.address()
  return {
    server,
    url: `http://127.0.0.1:${addr.port}/v1`,
    requests,
    captured,
    /** All captured request bodies for one model, in order. */
    bodies: (model) => captured.filter((c) => c.model === model).map((c) => c.body),
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.() // undici keeps idle sockets alive; drop them so close resolves
        server.close(resolve)
      }),
  }
}

// ---- SSE helpers (OpenAI chat.completion.chunk wire format) ----

function sse(res, chunks, { crlf = false } = {}) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
  const sep = crlf ? "\r\n\r\n" : "\n\n"
  for (const chunk of chunks) res.write(`data: ${JSON.stringify(chunk)}${sep}`)
  res.write(`data: [DONE]${sep}`)
  res.end()
}

function chunk(delta, finishReason = null, usage) {
  const c = {
    id: "chatcmpl-mock",
    object: "chat.completion.chunk",
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  }
  if (usage) c.usage = usage
  return c
}

function textChunks(text) {
  return [
    // Reasoning models stream their thinking first, in `reasoning_content`.
    chunk({ role: "assistant", reasoning_content: "The user asked for a short answer. " }),
    chunk({ role: "assistant", content: text }),
    chunk({}, "stop", { prompt_tokens: 10, completion_tokens: 6 }),
  ]
}

function toolCallChunks(calls) {
  const chunks = [
    // Reasoning models think before calling tools too.
    chunk({ role: "assistant", reasoning_content: "Thinking about which tool to use. " }),
  ]
  chunks.push(
    ...calls.map((c, i) =>
      chunk({
        role: "assistant",
        tool_calls: [{ index: i, id: c.id, type: "function", function: { name: c.name, arguments: JSON.stringify(c.args) } }],
      }),
    ),
  )
  chunks.push(chunk({}, "tool_calls", { prompt_tokens: 12, completion_tokens: 8 }))
  return chunks
}

/**
 * Two shell calls streamed as genuinely interleaved deltas: each call's id, name and
 * argument text arrive in separate chunks, alternating between index 0 and index 1 —
 * the shape real providers produce when several calls are in flight. call_b's name
 * even arrives later than its first argument fragment.
 */
function interleavedToolCallChunks() {
  return [
    chunk({ role: "assistant", tool_calls: [{ index: 0, id: "call_a", type: "function", function: { name: "shell", arguments: "" } }] }),
    chunk({ tool_calls: [{ index: 1, id: "call_b", type: "function", function: { name: "", arguments: '{"com' } }] }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: '{"comm' } }] }),
    chunk({ tool_calls: [{ index: 1, function: { name: "shell" } }] }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: 'and": "echo ' } }] }),
    chunk({ tool_calls: [{ index: 1, function: { arguments: 'mand": "echo i' } }] }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: 'interleave-ok"' } }] }),
    chunk({ tool_calls: [{ index: 1, function: { arguments: 'nterleave-ok"}' } }] }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: "}" } }] }),
    chunk({}, "tool_calls", { prompt_tokens: 14, completion_tokens: 10 }),
  ]
}

/** Text, then a tool call whose arguments stop mid-JSON, then finish_reason=length. */
function truncatedChunks() {
  return [
    chunk({ role: "assistant", content: "Partial answer. " }),
    chunk({
      tool_calls: [{ index: 0, id: "call_trunc", type: "function", function: { name: "shell", arguments: '{"command": "ec' } }],
    }),
    chunk({}, "length", { prompt_tokens: 11, completion_tokens: 2048 }),
  ]
}

function json(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, { "content-type": "application/json" })
  res.end(text)
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = ""
    req.on("data", (chunk) => (data += chunk))
    req.on("end", () => {
      try {
        resolve(data ? JSON.parse(data) : {})
      } catch (err) {
        reject(err)
      }
    })
    req.on("error", reject)
  })
}

// Allow `node test/mock-server.js` to run it standalone for manual experiments.
const invokedDirectly = process.argv[1] !== undefined && process.argv[1].endsWith("mock-server.js")
if (invokedDirectly) {
  const mock = await startMockServer({ port: Number(process.argv[2] ?? 8787) })
  process.stdout.write(`mock OpenAI-compatible server on ${mock.url}\n`)
}
