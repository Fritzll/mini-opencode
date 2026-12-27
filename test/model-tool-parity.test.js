import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { OpenAIProvider, toChatMessages } from "../src/provider/openai.js"
import { attempt } from "../src/session/runner/step.js"
import { buildTools, parseToolArguments, toolSchemas } from "../src/tools/index.js"

const messages = [{ role: "user", content: "Check the tool output." }]
const frame = (body, ending = "\n\n") => `data: ${JSON.stringify(body)}${ending}`
const finish = frame({ choices: [{ finish_reason: "stop" }] })

async function collect(provider, args = {}) {
  const events = []
  for await (const event of provider.stream({ messages, ...args })) events.push(event)
  return events
}

test("chat request fields follow compatible and OpenAI endpoint conventions", async () => {
  const requests = []
  const fetchImpl = (url, request) => {
    requests.push({ url, body: JSON.parse(request.body) })
    return new Response(finish)
  }
  const local = new OpenAIProvider({ baseURL: "http://localhost:1234/v1/", model: "local", maxTokens: 128, fetchImpl })
  await collect(local)
  const official = new OpenAIProvider({
    baseURL: "https://api.openai.com/v1", model: "test", maxTokens: 128, reasoningEffort: "high",
    temperature: 0, topP: 0.9, parallelToolCalls: false, streamUsage: false, fetchImpl,
  })
  const schemas = toolSchemas(buildTools({ skills: [] }))
  await collect(official, { maxTokens: 64, tools: schemas })
  await collect(official, { messages: [...messages, { role: "tool", tool_call_id: "call_1", content: "answer" }] })
  assert.deepEqual(requests, [
    {
      url: "http://localhost:1234/v1/chat/completions",
      body: { model: "local", messages, stream: true, stream_options: { include_usage: true }, max_tokens: 128 },
    },
    {
      url: "https://api.openai.com/v1/chat/completions",
      body: {
        model: "test", messages, stream: true, store: false,
        tools: schemas.map((schema) => ({ ...schema, function: { strict: false, ...schema.function } })), tool_choice: "auto",
        parallel_tool_calls: false, max_completion_tokens: 64, reasoning_effort: "high", temperature: 0, top_p: 0.9,
      },
    },
    {
      url: "https://api.openai.com/v1/chat/completions",
      body: {
        model: "test", messages: [...messages, { role: "tool", tool_call_id: "call_1", content: "answer" }],
        stream: true, store: false, tools: [], max_completion_tokens: 128, reasoning_effort: "high", temperature: 0, top_p: 0.9,
      },
    },
  ])
})

test("stream consumes mixed SSE line endings, reasoning aliases, usage, and unnumbered tool IDs", async () => {
  const tool = (id, args, name) => ({ id, function: { name, arguments: args } })
  const response = [
    frame({ choices: [{ delta: { reasoning_content: "thinking", reasoning: "duplicate" } }] }, "\r\n\n"),
    frame({ choices: [{ delta: { tool_calls: [tool("one", '{"path":', "read"), tool("two", '{"pattern":', "glob")] } }] }, "\r\r"),
    frame({ choices: [{ delta: { tool_calls: [tool("one", '"a"}'), tool("two", '"*.js"}')] } }] }, "\n\r\n"),
    frame({ choices: [{ finish_reason: "end" }] }, "\r\n\r\n"),
    frame({ usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 15,
      completion_tokens_details: { reasoning_tokens: 3 }, prompt_tokens_details: { cached_tokens: 4 } } }),
  ].join("")
  const provider = new OpenAIProvider({ baseURL: "http://localhost/v1", model: "test", fetchImpl: () => new Response(response) })
  assert.deepEqual(await collect(provider), [
    { type: "reasoning", delta: "thinking" },
    { type: "tool-call", id: "one", name: "read", arguments: '{"path":"a"}' },
    { type: "tool-call", id: "two", name: "glob", arguments: '{"pattern":"*.js"}' },
    { type: "finish", reason: "stop", usage: { inputTokens: 10, outputTokens: 5, reasoningTokens: 3, cacheReadTokens: 4, cacheWriteTokens: 0, totalTokens: 15 } },
  ])
})

test("provider errors retain retry hints and distinguish stream, rate-limit and context failures", async () => {
  const provider = (fetchImpl) => new OpenAIProvider({ baseURL: "http://localhost/v1", model: "test", fetchImpl })
  await assert.rejects(collect(provider(() => new Response("Try again", { status: 429, headers: { "Retry-After": "1.25" } }))), {
    reason: "RateLimit", retryable: true, retryAfterMs: 1250,
  })
  const retryDate = new Date(Date.now() + 30_000).toUTCString()
  await assert.rejects(collect(provider(() => new Response("Try again", { status: 503, headers: { "Retry-After": retryDate } }))),
    (error) => error.retryable && error.retryAfterMs > 28_000 && error.retryAfterMs <= 30_000)
  await assert.rejects(collect(provider(() => new Response("Try again", { status: 503, headers: { "Retry-After": "3", "retry-after-ms": "40" } }))), {
    reason: "Provider", retryable: true, retryAfterMs: 40,
  })
  await assert.rejects(collect(provider(() => new Response(frame({ error: { code: "context_length_exceeded" } })))), {
    reason: "ContextOverflow", retryable: false, code: "context_length_exceeded",
  })
  const stream = new ReadableStream({
    start(controller) {
      controller.error(new Error("connection closed", { cause: { code: "UND_ERR_SOCKET" } }))
    },
  })
  await assert.rejects(collect(provider(() => new Response(stream))), { reason: "Network", retryable: true, code: "UND_ERR_SOCKET" })
})

test("tool history retains assistant text and pairs each answered call with one result", () => {
  const called = (id) => ({ id, name: "read", arguments: '{"path":"a"}' })
  const result = (toolCallId, content) => ({ role: "tool", toolCallId, content })
  const history = toChatMessages("System", [
    { role: "assistant", content: "Starting.", toolCalls: [called("interrupted")] },
    result("orphan", "unmatched"),
    { role: "assistant", content: "Continuing.", toolCalls: [called("one"), called("two"), called("unanswered")] },
    result("two", "second"), result("one", "first"), result("one", "duplicate"),
  ])
  assert.deepEqual(history[1], { role: "assistant", content: "Starting." })
  assert.deepEqual(history[2].tool_calls.map((call) => call.id), ["one", "two"])
  assert.deepEqual(history.slice(3).map((message) => message.content), ["first", "second"])
})

test("invalid tool arguments settle visibly without prompting for permission", async () => {
  const tools = buildTools({ skills: [{ name: "demo", body: "Help with the demo" }] })
  const byName = new Map(tools.map((tool) => [tool.name, tool]))
  assert.equal(parseToolArguments(byName.get("skill"), { arguments: '{"name":"demo"}' }).id, "demo")
  assert.equal(parseToolArguments(byName.get("shell"), { name: "bash", arguments: '{"command":"echo demo","cwd":"."}' }).workdir, ".")
  const results = []
  let permissionCount = 0
  await attempt({
    sessionID: "validation",
    store: { append: (id, type, event) => { if (type === "message.part.tool.result") results.push(event) } },
    bus: { publish() {} },
    provider: {
      async *stream() {
        yield { type: "tool-call", id: "a", name: "write", arguments: '{"path":"missing-content.txt"}' }
        yield { type: "tool-call", id: "b", name: "shell", arguments: '["echo demo"]' }
        yield { type: "finish", reason: "tool_calls" }
      },
    },
    tools,
    permission: { check: () => { permissionCount++ } },
    chatMessages: [],
    toolSchemas: [],
    stepNumber: 1,
  })
  assert.equal(permissionCount, 0)
  assert.deepEqual(results.map(({ output, isError }) => ({ output, isError })), [
    { output: 'Error: Missing required tool argument "content"', isError: true },
    { output: "Error: Tool arguments must be a JSON object", isError: true },
  ])
})

test("glob, grep and literal multi-line edits work with workspace files", async () => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "mini-opencode-tool-test-"))
  const source = path.join(cwd, "sample file.js")
  const ignored = path.join(cwd, "other.txt")
  const hidden = path.join(cwd, ".hidden.js")
  const byName = new Map(buildTools({ skills: [] }).map((tool) => [tool.name, tool]))
  const execute = (name, args) => byName.get(name).execute(args, { cwd })
  try {
    await fs.writeFile(source, "first\r\nA+B\r\nlast\r\n")
    await fs.writeFile(ignored, "A+B")
    await fs.writeFile(hidden, "hidden")
    assert.equal(await execute("glob", { pattern: "**/*.js" }), source)
    assert.ok((await execute("glob", { pattern: "**/*.js", hidden: true })).includes(hidden))
    const matches = await execute("grep", { pattern: "a+b", include: "*.js", literal: true, caseSensitive: false })
    assert.ok(matches.includes(source))
    assert.ok(matches.includes("Line 2: A+B"))
    assert.ok(!matches.includes(ignored))
    assert.match(await execute("grep", { pattern: "A\\+B", limit: 1 }), /Results are truncated: showing first 1 results/)
    await execute("edit", { path: source, oldString: "A+B\nlast", newString: "$&\n$'\n$1" })
    assert.equal(await fs.readFile(source, "utf8"), "first\r\n$&\r\n$'\r\n$1\r\n")
    assert.equal(await execute("read", { path: source, offset: -2 }), `Read file ${source}, lines 3-4\n3: $'\n4: $1`)
    await fs.writeFile(source, "const quote = “example”  \r\n")
    await execute("edit", { path: source, oldString: 'const quote = "example"', newString: 'const quote = "replacement"' })
    assert.equal(await fs.readFile(source, "utf8"), 'const quote = "replacement"  \r\n')
  } finally {
    await fs.rm(source, { force: true })
    await fs.rm(ignored, { force: true })
    await fs.rm(hidden, { force: true })
    await fs.rmdir(cwd)
  }
})
