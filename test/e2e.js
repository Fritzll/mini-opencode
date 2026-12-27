// End-to-end tests for the agent stack, driven against the scripted mock server.
// Each scenario exercises one opencode behavior:
//   1. tool loop    — skill → shell → answer across 3 streamed steps (+ reasoning replay)
//   2. retry        — 503 on the first request, backoff retry succeeds
//   3. compaction   — 400 context-overflow → summarize → retry succeeds
//   4. permission   — a declined tool call stops the turn (user interaction)
//   5. system prompt — baseline + tool guidance + AGENTS.md discovery reach the wire
//   6. instructions — discovery precedence, CLAUDE.md fallback, caps, ancestor walk
//   7. interleave   — interleaved tool-call deltas complete independently and pair up
//   8. CRLF         — CRLF-framed SSE streams parse
//   9. truncated    — finish=length never executes a half-streamed tool call
//  10. no-finish    — an empty stream without a finish reason is retried
//  11. queued       — queued prompts deliver one per turn, in order (capture-proven)
//  12. interrupt    — aborting while a tool runs settles the call and stops the turn
//  13. inbox unit   — steer-vs-input reach, one-at-a-time promotion
//  14. durable      — pending input survives an inbox "restart"
// Plus unit checks for skill discovery.
//
// Run with: node test/e2e.js
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { startMockServer } from "./mock-server.js"
import { Bus } from "../src/bus.js"
import { SessionStore } from "../src/store.js"
import { SessionInbox } from "../src/inbox.js"
import { PermissionGate } from "../src/permission.js"
import { discoverSkills } from "../src/skills.js"
import { make as makeSystemPrompt } from "../src/system-prompt.js"
import { createInstructions, MAX_BYTES } from "../src/instructions.js"
import { buildTools } from "../src/tools/index.js"
import { OpenAIProvider, ProviderError, toChatMessages } from "../src/provider/openai.js"
import { compact } from "../src/session/compaction.js"
import { SessionExecution } from "../src/session/execution.js"
import { attempt } from "../src/session/runner/step.js"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

function makeStack({
  mockURL, model, answers = [], workspace = root, compactionThreshold,
  provider = new OpenAIProvider({ baseURL: mockURL, apiKey: "mock", model }),
}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mini-opencode-e2e-"))
  const bus = new Bus()
  const store = new SessionStore(tmp)
  const inbox = new SessionInbox()
  const asks = []
  const permission = new PermissionGate({
    ask: async (question) => {
      asks.push(question)
      return answers.shift() ?? "no"
    },
  })
  const skills = discoverSkills({ cwd: root })
  const tools = buildTools({ cwd: workspace, skills })
  const instructions = createInstructions({
    cwd: workspace,
    skills,
    // Empty home/global dirs: no real ~/.claude or ~/.config files leak into assertions.
    home: path.join(tmp, "home"),
    globalConfigDir: path.join(tmp, "global"),
  })
  const execution = new SessionExecution({
    store,
    bus,
    inbox,
    provider,
    tools,
    permission,
    systemPrompt: makeSystemPrompt(tools.map((t) => t.name)),
    instructions,
    cwd: workspace,
    retryBaseMs: 5,
    compactionThreshold,
  })
  return { tmp, bus, store, inbox, asks, execution }
}

const lastAnswer = (store, sessionID) =>
  store
    .project(sessionID)
    .messages.filter((m) => m.role === "assistant" && m.content)
    .at(-1)?.content

const waitFor = async (predicate, timeoutMs = 5000) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error("waitFor timed out")
}

const scenarios = []
const scenario = (name, fn) => scenarios.push({ name, fn })

// 1. tool loop ----------------------------------------------------------------
scenario("tool loop: skill → shell → answer over 3 streamed steps", async (mock) => {
  const s = makeStack({ mockURL: mock.url, model: "sc-tool", answers: ["yes"] })
  try {
    const sessionID = "e2e-tool"
    s.store.create(sessionID, "test")
    await s.execution.prompt(sessionID, "verify the loop")

    const events = s.store.events(sessionID)
    const started = events.filter((e) => e.type === "message.step.started")
    assert.equal(started.length, 3, `expected exactly 3 steps, got ${started.length}`)

    // Reasoning streams and settles like text, and is replayed on later requests as
    // `reasoning_content` (openai-chat.ts lowerAssistantMessage) unless turned off.
    const reasoning = events.filter((e) => e.type === "message.part.reasoning")
    assert.ok(reasoning.length > 0, "expected a persisted reasoning part")
    assert.ok(reasoning.every((e) => String(e.properties.text).length > 0))
    const projected = s.store.project(sessionID).messages.filter((m) => m.role === "assistant" && m.reasoning)
    assert.ok(projected.length > 0, "projected assistant messages should carry reasoning")
    const context = toChatMessages("sys", s.store.transcript(sessionID))
    assert.ok(
      context.some((m) => m.role === "assistant" && typeof m.reasoning_content === "string" && m.reasoning_content.length > 0),
      "reasoning is replayed as reasoning_content by default",
    )
    const noReplay = toChatMessages("sys", s.store.transcript(sessionID), { replayReasoning: false })
    assert.ok(!noReplay.some((m) => "reasoning_content" in m), "reasoning replay can be turned off")
    // The replayed request the mock actually received carries it too.
    const secondRequest = mock.bodies("sc-tool")[1]
    assert.ok(
      secondRequest.messages.some((m) => m.role === "assistant" && typeof m.reasoning_content === "string"),
      "the wire request replays reasoning_content",
    )

    const skillResult = events.find(
      (e) => e.type === "message.part.tool.result" && String(e.properties.output).includes("Git basics"),
    )
    assert.ok(skillResult, "skill tool result recorded")
    const shellResult = events.find(
      (e) => e.type === "message.part.tool.result" && String(e.properties.output).includes("canary-ok"),
    )
    assert.ok(shellResult, "shell tool result recorded")

    assert.equal(
      lastAnswer(s.store, sessionID),
      "Loop verified: the skill was loaded and shell executed successfully.",
    )

    // Only shell asks; skill (and other read-only tools) are allow-listed.
    assert.equal(s.asks.length, 1, "only the shell call asked for permission")
    assert.ok(s.asks[0].includes("echo canary-ok"), "the ask shows the command")

    // Usage was accumulated from finish events.
    const { usage } = s.store.project(sessionID)
    assert.ok(usage.input > 0 && usage.output > 0, "token usage accumulated")

    // No errors anywhere in the log.
    assert.equal(events.filter((e) => e.type === "session.error").length, 0, "no session errors")
  } finally {
    fs.rmSync(s.tmp, { recursive: true, force: true })
  }
})

// 2. retry ---------------------------------------------------------------------
scenario("retry: 503 on first request, backoff retry succeeds", async (mock) => {
  const s = makeStack({ mockURL: mock.url, model: "sc-flaky", answers: ["yes"] })
  try {
    const sessionID = "e2e-flaky"
    s.store.create(sessionID, "test")
    await s.execution.prompt(sessionID, "verify retry")

    assert.ok((mock.requests.get("sc-flaky") ?? 0) >= 2, "the server was asked more than once")
    const events = s.store.events(sessionID)
    assert.equal(events.filter((e) => e.type === "session.error").length, 0, "no session error")
    assert.ok(lastAnswer(s.store, sessionID), "an answer was produced after the retry")
  } finally {
    fs.rmSync(s.tmp, { recursive: true, force: true })
  }
})

scenario("retry: honors the delay from the provider and excludes abandoned text from the next attempt", async () => {
  const requests = []
  const provider = {
    async *stream({ messages }) {
      requests.push(messages)
      if (requests.length === 1) {
        yield { type: "text", delta: "Abandoned partial answer." }
        throw new ProviderError("Network", "Stream closed", { retryable: true, retryAfterMs: 15 })
      }
      yield { type: "text", delta: "Complete answer." }
      yield { type: "finish", reason: "stop" }
    },
  }
  const s = makeStack({ provider })
  try {
    const sessionID = "e2e-partial-retry"
    const retries = []
    s.bus.subscribe("session.retry", (event) => retries.push(event.properties))
    s.store.create(sessionID, "test")
    await s.execution.prompt(sessionID, "retry a partial answer")
    assert.equal(lastAnswer(s.store, sessionID), "Complete answer.")
    assert.equal(requests.length, 2)
    assert.deepEqual(requests[1], requests[0], "the initial prompt is retried without abandoned output")
    assert.equal(retries.length, 1)
    assert.equal(retries[0].attempt, 2)
    assert.ok(retries[0].delayMs >= 15)
  } finally {
    fs.rmSync(s.tmp, { recursive: true, force: true })
  }
})

scenario("retry: settles a dispatched tool after a stream failure without repeating the request", async () => {
  let requests = 0
  const provider = {
    async *stream() {
      requests++
      yield { type: "tool-call", id: "call-read", name: "read", arguments: '{"path":"package.json"}' }
      throw new ProviderError("Network", "Connection dropped after dispatch", { retryable: true })
    },
  }
  const s = makeStack({ provider })
  try {
    const sessionID = "e2e-retry-dispatched-tool"
    s.store.create(sessionID, "test")
    await s.execution.prompt(sessionID, "read the package file")
    assert.equal(requests, 1)
    const result = s.store.events(sessionID).filter((event) => event.type === "message.part.tool.result")
    assert.equal(result.length, 1)
    assert.equal(result[0].properties.isError, false)
    assert.ok(s.store.events(sessionID).some((event) => event.type === "session.error"))
  } finally {
    fs.rmSync(s.tmp, { recursive: true, force: true })
  }
})

// 3. compaction -----------------------------------------------------------------
scenario("compaction: context overflow → summarize → retry succeeds", async (mock) => {
  const s = makeStack({ mockURL: mock.url, model: "sc-overflow", answers: ["yes"] })
  try {
    const sessionID = "e2e-overflow"
    s.store.create(sessionID, "test")
    await s.execution.prompt(sessionID, "verify compaction")

    const [, summaryRequest, nudgedRequest] = mock.bodies("sc-overflow")
    assert.match(summaryRequest.messages.at(-1).content, /^You MUST summarize the conversation above/)
    assert.match(nudgedRequest.messages.at(-1).content, /^The previous response did not fill in/)
    assert.equal(summaryRequest.tools, undefined)

    const events = s.store.events(sessionID)
    assert.ok(events.some((e) => e.type === "session.compaction.started"), "compaction started")
    const done = events.find((e) => e.type === "session.compaction.done")
    assert.ok(done, "compaction completed")
    assert.ok(String(done.properties.summary).length > 0, "summary is non-empty")

    assert.equal(lastAnswer(s.store, sessionID), "Recovered after compaction.")
    await s.execution.prompt(sessionID, "the next prompt")
    const history = mock.bodies("sc-overflow").at(-1).messages
    assert.match(history[1].content, /^<conversation-checkpoint>\n/)
    assert.ok(history.some((m) => m.content === "Recovered after compaction."))
    assert.ok(history.some((m) => m.content === "the next prompt"))
    await s.execution.enqueueControl(sessionID, "compact")
    const updateRequest = mock.bodies("sc-overflow").at(-2)
    assert.match(updateRequest.messages[0].content, /^<conversation-checkpoint>\n/)
    assert.match(updateRequest.messages.at(-1).content, /^Update the existing checkpoint in the conversation above/)
  } finally {
    fs.rmSync(s.tmp, { recursive: true, force: true })
  }
})

scenario("compaction: shrinks an oversized summary request and keeps a complete recent tool exchange", async () => {
  const requests = []
  const provider = {
    async *stream(request) {
      requests.push(request)
      if (requests.length === 1) throw new ProviderError("ContextOverflow", "Reduce prompt length")
      yield { type: "text", delta: "## Objective\nFinish reviewing the workspace." }
      yield { type: "finish", reason: "stop", usage: { inputTokens: 23, outputTokens: 8 } }
    },
  }
  const s = makeStack({ provider })
  try {
    const sessionID = "e2e-compaction-retain-tools"
    s.store.create(sessionID, "test")
    const append = (type, props) => s.store.append(sessionID, type, { sessionID, ...props })
    append("message.user", { text: "older exchange ".repeat(1000) })
    append("message.user", { text: "Read the guide." })
    append("message.step.started", { stepID: "read" })
    append("message.part.tool.called", { callID: "read-guide", name: "read", arguments: '{"path":"guide.md"}' })
    append("message.part.tool.result", { callID: "read-guide", output: "Guide contents." })
    append("message.step.ended", { stepID: "read", finish: "tool_calls" })

    const result = await compact({
      store: s.store, bus: s.bus, sessionID, provider, reason: "manual", contextWindow: 1024,
    })
    assert.equal(result.status, "completed")
    assert.equal(requests.length, 2)
    assert.ok(requests[1].messages[0].content.length < requests[0].messages[0].content.length)
    assert.ok(!requests[1].messages[0].content.includes("Read the guide."), "newest exchange is retained verbatim")
    assert.equal(requests[1].maxTokens, 153)

    const lowered = toChatMessages("system", s.store.transcript(sessionID))
    assert.equal(lowered[2].content, "Read the guide.")
    assert.equal(lowered[3].tool_calls[0].id, "read-guide")
    assert.equal(lowered[4].tool_call_id, "read-guide")
    assert.deepEqual(s.store.project(sessionID).usage, { input: 23, output: 8 })
  } finally {
    fs.rmSync(s.tmp, { recursive: true, force: true })
  }
})

scenario("compaction: a prompt still over the estimate after compaction proceeds to the provider", async () => {
  const requests = []
  const provider = {
    async *stream({ messages }) {
      requests.push(messages)
      const compacting = messages.some((m) => m.content.includes("You MUST summarize the conversation above"))
      yield { type: "text", delta: compacting ? `## Objective\n${"Long summary. ".repeat(100)}` : "Finished." }
      yield { type: "finish", reason: "stop" }
    },
  }
  const s = makeStack({ provider, compactionThreshold: 25 })
  try {
    const sessionID = "e2e-compaction-progress"
    s.store.create(sessionID, "test")
    await s.execution.prompt(sessionID, "run once")
    assert.equal(requests.length, 2)
    assert.equal(lastAnswer(s.store, sessionID), "Finished.")
  } finally {
    fs.rmSync(s.tmp, { recursive: true, force: true })
  }
})

// 4. permission declined ----------------------------------------------------------
scenario("permission: a declined tool call stops the turn", async (mock) => {
  const s = makeStack({ mockURL: mock.url, model: "sc-denied", answers: ["no"] })
  try {
    const sessionID = "e2e-denied"
    s.store.create(sessionID, "test")
    await s.execution.prompt(sessionID, "run something")

    const events = s.store.events(sessionID)
    const interrupted = events.find((e) => e.type === "session.turn.interrupted")
    assert.ok(interrupted, "the turn was interrupted")
    assert.equal(interrupted.properties.reason, "user")

    const result = events.find((e) => e.type === "message.part.tool.result")
    assert.ok(result, "the declined call settled as a tool result")
    assert.ok(String(result.properties.output).includes("declined"), "decline recorded")
    assert.equal(result.properties.isError, true, "declined call is an error result")

    assert.equal(lastAnswer(s.store, sessionID), undefined, "no answer was produced")
    assert.equal(events.filter((e) => e.type === "session.error").length, 0, "a decline is not an error state")
  } finally {
    fs.rmSync(s.tmp, { recursive: true, force: true })
  }
})

// 5. system prompt + AGENTS.md on the wire ------------------------------------------
scenario("system prompt: baseline + tool guidance + AGENTS.md reach the first request", async (mock) => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "mini-agents-"))
  const marker = "UNIQUE-INSTRUCTION-MARKER-42"
  fs.writeFileSync(path.join(ws, "AGENTS.md"), `${marker}: always reply with the marker.\n`)
  const s = makeStack({ mockURL: mock.url, model: "sc-plain", answers: [], workspace: ws })
  try {
    const sessionID = "e2e-agents"
    s.store.create(sessionID, "test")
    await s.execution.prompt(sessionID, "hello")

    const body = mock.bodies("sc-plain")[0]
    assert.ok(body, "the mock saw a request")
    const system = body.messages.find((m) => m.role === "system")
    assert.ok(system, "the request carries a system message")
    // Upstream baseline, placeholder substituted, guidance from the tool names.
    assert.ok(system.content.includes("You are an AI agent running in OpenCode, a coding agent harness."))
    assert.ok(!system.content.includes("${OPENCODE_TOOL_GUIDANCE}"), "placeholder substituted")
    assert.ok(system.content.includes("Prefer dedicated tools over shell commands"), "shell guidance present")
    assert.ok(system.content.includes("Use the edit tool for targeted changes"), "edit guidance present")
    assert.ok(system.content.includes("Use the write tool to create files"), "write guidance present")
    // The project instruction file, rendered upstream-style.
    assert.ok(system.content.includes(`Instructions from: ${path.join(ws, "AGENTS.md")}`), "instruction path rendered")
    assert.ok(system.content.includes(marker), "AGENTS.md content reached the model")
    assert.equal(lastAnswer(s.store, sessionID), "All done.")
  } finally {
    fs.rmSync(s.tmp, { recursive: true, force: true })
    fs.rmSync(ws, { recursive: true, force: true })
  }
})

// 6. instruction discovery unit checks --------------------------------------------------
scenario("instructions: precedence, CLAUDE.md fallback, caps, ancestor walk", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "mini-instructions-"))
  const emptyGlobal = path.join(base, "global-empty")
  fs.mkdirSync(emptyGlobal)
  try {
    // Global AGENTS.md renders first and takes priority over the home CLAUDE.md.
    const globalDir = path.join(base, "global")
    fs.mkdirSync(globalDir)
    fs.writeFileSync(path.join(globalDir, "AGENTS.md"), "GLOBAL-MARKER")
    const fixtureHome = path.join(base, "home")
    fs.mkdirSync(path.join(fixtureHome, ".claude"), { recursive: true })
    fs.writeFileSync(path.join(fixtureHome, ".claude", "CLAUDE.md"), "HOME-FALLBACK-MARKER")
    const p1 = path.join(base, "p1")
    fs.mkdirSync(p1)
    fs.writeFileSync(path.join(p1, "CLAUDE.md"), "CLAUDE-MARKER")
    const t1 = createInstructions({ cwd: p1, home: fixtureHome, globalConfigDir: globalDir }).load()
    assert.ok(t1.includes("GLOBAL-MARKER"), "global AGENTS.md discovered")
    assert.ok(!t1.includes("HOME-FALLBACK-MARKER"), "home CLAUDE.md is skipped when global AGENTS.md exists")
    assert.ok(t1.includes("CLAUDE-MARKER"), "project CLAUDE.md discovered as fallback")
    assert.ok(t1.indexOf("GLOBAL-MARKER") < t1.indexOf("CLAUDE-MARKER"), "global renders first")
    const fallback = createInstructions({ cwd: p1, home: fixtureHome, globalConfigDir: emptyGlobal }).load()
    assert.ok(fallback.startsWith(`Instructions from: ${path.join(fixtureHome, ".claude", "CLAUDE.md")}`), "global fallback renders first")
    assert.ok(fallback.includes("HOME-FALLBACK-MARKER"))

    // First name wins per directory: CLAUDE.md is skipped when AGENTS.md exists.
    const p2 = path.join(base, "p2")
    fs.mkdirSync(p2)
    fs.writeFileSync(path.join(p2, "AGENTS.md"), "AGENTS-MARKER")
    fs.writeFileSync(path.join(p2, "CLAUDE.md"), "CLAUDE-SHOULD-NOT-APPEAR")
    const t2 = createInstructions({ cwd: p2, home: path.join(base, "home-none"), globalConfigDir: emptyGlobal }).load()
    assert.ok(t2.includes("AGENTS-MARKER"), "AGENTS.md wins")
    assert.ok(!t2.includes("CLAUDE-SHOULD-NOT-APPEAR"), "CLAUDE.md skipped in the same directory")

    // claudeFallback=false ignores CLAUDE.md entirely.
    const t3 = createInstructions({
      cwd: p1,
      home: fixtureHome,
      globalConfigDir: emptyGlobal,
      claudeFallback: false,
    }).load()
    assert.ok(!t3.includes("CLAUDE-MARKER"), "claude fallback off")
    assert.ok(!t3.includes("HOME-FALLBACK-MARKER"), "global claude fallback off")

    // Oversized files are skipped (MAX_BYTES cap).
    const p3 = path.join(base, "p3")
    fs.mkdirSync(p3)
    fs.writeFileSync(path.join(p3, "AGENTS.md"), "x".repeat(MAX_BYTES + 10))
    const t4 = createInstructions({ cwd: p3, home: path.join(base, "home-none"), globalConfigDir: emptyGlobal }).load()
    assert.equal(t4, "", "oversized instruction file skipped")

    // Ancestor walk: stops at cwd outside a repo, reaches the toplevel inside one.
    const p4 = path.join(base, "p4")
    const sub4 = path.join(p4, "sub")
    fs.mkdirSync(sub4, { recursive: true })
    fs.writeFileSync(path.join(p4, "AGENTS.md"), "PARENT-MARKER")
    const t5 = createInstructions({ cwd: sub4, home: path.join(base, "home-none"), globalConfigDir: emptyGlobal }).load()
    assert.ok(!t5.includes("PARENT-MARKER"), "walk stops at cwd outside a repo")

    const p6 = path.join(base, "p6")
    const sub6 = path.join(p6, "sub")
    fs.mkdirSync(sub6, { recursive: true })
    fs.mkdirSync(path.join(p6, ".git"))
    fs.writeFileSync(path.join(p6, "AGENTS.md"), "ROOT-MARKER")
    const t6 = createInstructions({ cwd: sub6, home: path.join(base, "home-none"), globalConfigDir: emptyGlobal }).load()
    assert.ok(t6.includes("ROOT-MARKER"), "walk reaches the repo toplevel")

    // Edits are picked up on the next load (refresh at step boundaries).
    fs.writeFileSync(path.join(p6, "AGENTS.md"), "ROOT-MARKER-EDITED")
    const t7 = createInstructions({ cwd: sub6, home: path.join(base, "home-none"), globalConfigDir: emptyGlobal }).load()
    assert.ok(t7.includes("ROOT-MARKER-EDITED"), "fresh read every load")
  } finally {
    fs.rmSync(base, { recursive: true, force: true })
  }
})

scenario("read tool lists and pages directories alongside ordinary text reads", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "mini-read-"))
  const alpha = path.join(workspace, "a-dir")
  const zeta = path.join(workspace, "z-dir")
  const file = path.join(workspace, "a-file.txt")
  try {
    fs.mkdirSync(zeta)
    fs.mkdirSync(alpha)
    fs.writeFileSync(file, "first line\nsecond line")
    const read = buildTools({ cwd: workspace, skills: [] }).find((tool) => tool.name === "read")
    const context = { cwd: workspace }
    assert.equal(await read.execute({ path: ".", offset: 2, limit: 1 }, context), [
      "Read directory ., entries 2-2",
      `z-dir${path.sep}`,
      "[Output truncated. Continue reading with offset: 3]",
    ].join("\n"))
    assert.equal(await read.execute({ path: ".", offset: 3 }, context), "Read directory ., entries 3-3\na-file.txt")
    assert.equal(await read.execute({ path: "a-dir" }, context), "Read directory a-dir, 0 entries")
    assert.equal(await read.execute({ path: "a-file.txt", offset: 2 }, context), "Read file a-file.txt, lines 2-2\n2: second line")
    await assert.rejects(read.execute({ path: ".", offset: -1 }, context), /Directory offset/)
  } finally {
    fs.rmSync(file, { force: true })
    for (const dir of [alpha, zeta, workspace]) if (fs.existsSync(dir)) fs.rmdirSync(dir)
  }
})

// 7. interleaved tool calls --------------------------------------------------------------
scenario("provider: interleaved tool-call deltas complete independently and pair up", async (mock) => {
  const s = makeStack({ mockURL: mock.url, model: "sc-interleave", answers: ["yes", "yes"] })
  try {
    const sessionID = "e2e-interleave"
    s.store.create(sessionID, "test")
    await s.execution.prompt(sessionID, "run two things")

    const events = s.store.events(sessionID)
    const called = events.filter((e) => e.type === "message.part.tool.called")
    assert.equal(called.length, 2, "both calls executed")
    const byId = Object.fromEntries(called.map((e) => [e.properties.callID, e.properties]))
    assert.equal(byId.call_a?.name, "shell")
    assert.equal(byId.call_a?.arguments, '{"command": "echo interleave-ok"}', "call 0 args reassembled across interleaved deltas")
    assert.equal(byId.call_b?.arguments, '{"command": "echo interleave-ok"}', "call 1 args reassembled (name arrived late)")
    const okResults = events.filter(
      (e) => e.type === "message.part.tool.result" && !e.properties.isError && String(e.properties.output).includes("interleave-ok"),
    )
    assert.equal(okResults.length, 2, "both calls produced clean results")
    assert.equal(lastAnswer(s.store, sessionID), "Interleave verified.")

    // The follow-up request pairs every call with its result.
    const req2 = mock.bodies("sc-interleave")[1]
    const assistant = req2.messages.find((m) => m.role === "assistant" && m.tool_calls)
    assert.deepEqual(assistant.tool_calls.map((tc) => tc.id), ["call_a", "call_b"])
    const idx = req2.messages.indexOf(assistant)
    assert.equal(req2.messages[idx + 1].role, "tool")
    assert.equal(req2.messages[idx + 2].role, "tool")
    // Results settle in completion order (the faster call settles first) and pair by
    // tool_call_id — upstream matches results to calls by id, never by position.
    assert.deepEqual(
      [req2.messages[idx + 1].tool_call_id, req2.messages[idx + 2].tool_call_id].sort(),
      ["call_a", "call_b"],
      "tool results pair with their call ids",
    )
  } finally {
    fs.rmSync(s.tmp, { recursive: true, force: true })
  }
})

// 8. CRLF framing ----------------------------------------------------------------------------
scenario("provider: CRLF-framed SSE stream parses", async (mock) => {
  const s = makeStack({ mockURL: mock.url, model: "sc-crlf", answers: [] })
  try {
    const sessionID = "e2e-crlf"
    s.store.create(sessionID, "test")
    await s.execution.prompt(sessionID, "hello")
    assert.equal(lastAnswer(s.store, sessionID), "CRLF stream parsed.")
    const events = s.store.events(sessionID)
    assert.equal(events.filter((e) => e.type === "session.error").length, 0)
  } finally {
    fs.rmSync(s.tmp, { recursive: true, force: true })
  }
})

// 9. truncated stream ----------------------------------------------------------------------------
scenario("provider: finish=length never executes a half-streamed tool call", async (mock) => {
  const s = makeStack({ mockURL: mock.url, model: "sc-truncated", answers: [] })
  try {
    const sessionID = "e2e-trunc"
    s.store.create(sessionID, "test")
    await s.execution.prompt(sessionID, "go")

    const events = s.store.events(sessionID)
    assert.equal(events.filter((e) => e.type === "message.part.tool.called").length, 0, "partial call never executed")
    const synth = events.find((e) => e.type === "message.synthetic" && e.properties.text.includes("output token limit"))
    assert.ok(synth, "output-limit continuation injected")
    assert.equal(lastAnswer(s.store, sessionID), "Done after continuation.")

    const req2 = mock.bodies("sc-truncated")[1]
    assert.ok(req2.messages.some((m) => m.role === "user" && m.content === synth.properties.text), "continuation is user-role context")
    assert.ok(
      req2.messages.some((m) => m.role === "assistant" && m.content === "Partial answer. "),
      "the text streamed before truncation stays in history",
    )
    assert.equal(events.filter((e) => e.type === "session.error").length, 0)
  } finally {
    fs.rmSync(s.tmp, { recursive: true, force: true })
  }
})

// 10. stream without a finish reason --------------------------------------------------------------------------------
scenario("provider: a stream that ends without a finish reason is retried", async (mock) => {
  const s = makeStack({ mockURL: mock.url, model: "sc-nofinish", answers: [] })
  try {
    const sessionID = "e2e-nofinish"
    s.store.create(sessionID, "test")
    await s.execution.prompt(sessionID, "hello")

    assert.ok((mock.requests.get("sc-nofinish") ?? 0) >= 2, "the incomplete stream was retried")
    const events = s.store.events(sessionID)
    assert.equal(events.filter((e) => e.type === "session.error").length, 0, "no session error")
    assert.equal(lastAnswer(s.store, sessionID), "Recovered from incomplete stream.")
  } finally {
    fs.rmSync(s.tmp, { recursive: true, force: true })
  }
})

// 11. queued prompts, one per turn ------------------------------------------------------------------------------------
scenario("inbox: queued prompts deliver one per turn, in order", async (mock) => {
  const s = makeStack({ mockURL: mock.url, model: "sc-queued", answers: [] })
  try {
    const sessionID = "e2e-queued"
    s.store.create(sessionID, "test")
    // The second prompt lands while the first turn is already streaming: it waits in
    // the inbox and delivers as its own turn afterwards.
    const p1 = s.execution.prompt(sessionID, "first prompt")
    const p2 = s.execution.prompt(sessionID, "second prompt")
    await Promise.all([p1, p2])

    const events = s.store.events(sessionID)
    const users = events.filter((e) => e.type === "message.user").map((e) => e.properties.text)
    assert.deepEqual(users, ["first prompt", "second prompt"], "promoted in enqueue order")
    assert.equal(events.filter((e) => e.type === "message.step.started").length, 2, "one step per turn")

    // Capture-proven one-at-a-time promotion: the first request could not see the
    // second prompt even though it was already queued.
    const bodies = mock.bodies("sc-queued")
    assert.ok(bodies.length >= 2)
    assert.ok(!JSON.stringify(bodies[0].messages).includes("second prompt"), "turn 1 never saw the queued prompt")
    assert.ok(JSON.stringify(bodies[1].messages).includes("second prompt"), "turn 2 delivered it")
    assert.equal(lastAnswer(s.store, sessionID), "Turn 2.")

    // A new prompt can restart a parked queue before the old drain has settled.
    const settling = s.execution.wake(sessionID)
    s.inbox.enqueue(sessionID, "preserved prompt")
    s.execution.interrupt(sessionID)
    assert.equal(s.inbox.isParked(sessionID), true)
    assert.equal(s.execution.isActive(sessionID), true, "the stopped drain has not settled yet")

    await Promise.all([settling, s.execution.prompt(sessionID, "new prompt")])

    const restarted = s.store.events(sessionID).filter((e) => e.type === "message.user").slice(users.length)
    assert.deepEqual(restarted.map((event) => event.properties.text), ["preserved prompt", "new prompt"])
    assert.equal(s.inbox.isParked(sessionID), false)
    assert.deepEqual(s.inbox.pending(sessionID), [])
  } finally {
    fs.rmSync(s.tmp, { recursive: true, force: true })
  }
})

// 12. interrupt while a tool runs ---------------------------------------------------------------------------------------
scenario("interrupt: abort reaches running and approval-pending tools after the stream exits", async () => {
  const controller = new AbortController()
  const events = []
  let streamExited = false
  let runningSignal
  let finishTool
  let permissionContext
  let answerPermission
  let ranPendingTool = false
  const turn = attempt({
    sessionID: "e2e-interrupt",
    store: { append: (_, type, properties) => events.push({ type, properties }) },
    bus: new Bus(),
    provider: {
      async *stream() {
        yield { type: "tool-call", id: "running", name: "running", arguments: "{}" }
        yield { type: "tool-call", id: "pending", name: "pending", arguments: "{}" }
        yield { type: "finish", reason: "tool_calls" }
        streamExited = true
      },
    },
    tools: [
      {
        name: "running",
        permission: "allow",
        execute(_, { signal }) {
          runningSignal = signal
          return new Promise((resolve, reject) => {
            finishTool = resolve
            signal.addEventListener("abort", () => reject(signal.reason), { once: true })
          })
        },
      },
      {
        name: "pending",
        permission: "ask",
        execute() {
          ranPendingTool = true
        },
      },
    ],
    permission: new PermissionGate({
      ask(_, context) {
        permissionContext = context
        return new Promise((resolve) => { answerPermission = resolve })
      },
    }),
    chatMessages: [],
    toolSchemas: [],
    stepNumber: 1,
    signal: controller.signal,
  })

  try {
    await waitFor(() => streamExited && runningSignal && answerPermission)
    const toolResults = () => events.filter((event) => event.type === "message.part.tool.result")
    assert.equal(toolResults().length, 0, "the tools are still pending after the stream exits")
    assert.equal(permissionContext.sessionID, "e2e-interrupt")

    controller.abort()
    assert.equal(runningSignal.aborted, true, "the running tool received abort immediately")
    assert.equal(permissionContext.signal.aborted, true, "the pending approval received abort immediately")
    await waitFor(() => toolResults().length === 2, 1000)
    assert.equal((await turn).type, "Interrupt")
    assert.ok(toolResults().every((event) => event.properties.isError))

    answerPermission("always")
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(ranPendingTool, false, "a late approval cannot launch a canceled tool")
  } finally {
    controller.abort()
    finishTool?.("finished without abort")
    answerPermission?.("no")
    await turn
  }
})

// unit: inbox boundary semantics ------------------------------------------------------------------------------
scenario("inbox: steer vs input reach, one item per idle boundary", async () => {
  const inbox = new SessionInbox()
  inbox.enqueue("s", "queued prompt", { delivery: "input" })
  inbox.enqueue("s", "later prompt", { delivery: "input" })
  inbox.enqueue("s", "redirect now", { delivery: "steer" })
  inbox.enqueueControl("s", "compact")

  const control = inbox.boundary("s", "steer")
  assert.equal(control._tag, "Control", "controls are taken at any boundary")
  inbox.consumeControl("s", control.item)

  const steerReach = inbox.boundary("s", "steer")
  assert.equal(steerReach._tag, "Promote")
  assert.deepEqual(
    steerReach.items.map((i) => i.text),
    ["redirect now"],
    "mid-turn boundaries take steers only",
  )
  inbox.promote("s", steerReach.items)

  // Steers take priority at an idle boundary too.
  inbox.enqueue("s", "steer again", { delivery: "steer" })
  const priority = inbox.boundary("s", "input")
  assert.deepEqual(priority.items.map((i) => i.text), ["steer again"], "steers take priority at idle boundaries")
  inbox.promote("s", priority.items)

  // Otherwise exactly ONE queued item delivers, then the runner reevaluates.
  const one = inbox.boundary("s", "input")
  assert.deepEqual(one.items.map((i) => i.text), ["queued prompt"], "exactly one queued item per boundary")
  inbox.promote("s", one.items)
  const two = inbox.boundary("s", "input")
  assert.deepEqual(two.items.map((i) => i.text), ["later prompt"], "the next boundary delivers the next item")

  // With nothing pending: Empty.
  inbox.promote("s", two.items)
  assert.equal(inbox.boundary("s", "input")._tag, "Empty")
  assert.equal(inbox.boundary("s", "steer")._tag, "Empty")
})

// unit: durable inbox ----------------------------------------------------------------------------------------
scenario("inbox: pending input survives a restart", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mini-inbox-"))
  try {
    const a = new SessionInbox({ dir })
    a.enqueue("s1", "pending work")
    a.enqueueControl("s1", "compact")

    // Simulate a process restart: a fresh inbox over the same directory.
    const b = new SessionInbox({ dir })
    assert.deepEqual(
      b.pending("s1").map((i) => i.type === "control" ? i.control : i.text),
      ["pending work", "compact"],
      "pending input reloaded after restart",
    )
    b.promote("s1", b.pending("s1"))
    const c = new SessionInbox({ dir })
    assert.deepEqual(c.pending("s1"), [], "consumed items stay consumed")

    // Interrupt silencing persists too.
    c.enqueue("s2", "silenced")
    c.clear("s2")
    const d = new SessionInbox({ dir })
    assert.deepEqual(d.pending("s2"), [], "cleared work stays cleared")
    assert.deepEqual(d.pendingSessions(), [], "nothing left to resume")
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

scenario("inbox: promotion recovers from either log write failing", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mini-inbox-promotion-"))
  const inboxDir = path.join(dir, "inbox")
  try {
    for (const failure of ["transcript", "acknowledgment"]) {
      const sessionID = `failure-${failure}`
      const store = new SessionStore(dir)
      const inbox = new SessionInbox({ dir: inboxDir })
      const requests = []
      const makeExecution = (store, inbox) => new SessionExecution({
        store,
        inbox,
        bus: new Bus(),
        tools: [],
        systemPrompt: "Fixture",
        provider: {
          async *stream({ messages }) {
            requests.push(messages)
            yield { type: "text", delta: "Recovered prompt answered." }
            yield { type: "finish", reason: "stop" }
          },
        },
      })

      store.create(sessionID, "promotion recovery fixture")
      const prompt = inbox.enqueue(sessionID, "Please process this queued prompt.")
      if (failure === "transcript") {
        const append = store.append.bind(store)
        store.append = (id, type, properties) => {
          if (type === "message.user") throw new Error("fixture: transcript write failed")
          return append(id, type, properties)
        }
      } else {
        inbox.promote = () => { throw new Error("fixture: inbox acknowledgment failed") }
      }
      await makeExecution(store, inbox).wake(sessionID)
      assert.equal(requests.length, 0, `${failure}: the failed promotion has not started the model`)
      assert.equal(
        store.events(sessionID).filter((event) => event.type === "message.user").length,
        failure === "transcript" ? 0 : 1,
      )

      const recoveredInbox = new SessionInbox({ dir: inboxDir })
      const recoveredStore = new SessionStore(dir)
      assert.deepEqual(recoveredInbox.pending(sessionID).map((item) => item.id), [prompt.id])
      const resumed = makeExecution(recoveredStore, recoveredInbox).resumePending()
      assert.deepEqual(resumed.map(({ sessionID }) => sessionID), [sessionID])
      await resumed[0].promise

      assert.equal(requests.length, 1, `${failure}: the recovered prompt runs once`)
      assert.deepEqual(requests[0].filter((message) => message.role === "user").map((message) => message.content), [prompt.text])
      const events = recoveredStore.events(sessionID).filter((event) => event.type === "message.user")
      assert.deepEqual(events.map((event) => event.properties.inboxID), [prompt.id])
      assert.equal(lastAnswer(recoveredStore, sessionID), "Recovered prompt answered.")
      assert.deepEqual(new SessionInbox({ dir: inboxDir }).pending(sessionID), [])
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

// unit: skill discovery -----------------------------------------------------------------------------------------
scenario("skills: discovery parses frontmatter", async () => {
  const skills = discoverSkills({ cwd: root })
  const names = skills.map((s) => s.name)
  assert.ok(names.includes("git-basics"), "git-basics discovered")
  assert.ok(names.includes("note-keeper"), "note-keeper discovered")
  const git = skills.find((s) => s.name === "git-basics")
  assert.ok(git.description.length > 0, "has a description")
  assert.ok(git.body.includes("Never commit directly"), "has a body")
})

// ---- run ----------------------------------------------------------------------------

const mock = await startMockServer({ port: 0 })
let failed = 0
for (const { name, fn } of scenarios) {
  try {
    await fn(mock)
    process.stdout.write(`PASS  ${name}\n`)
  } catch (err) {
    failed++
    process.stdout.write(`FAIL  ${name}\n      ${err.message}\n`)
  }
}
await mock.close()
process.stdout.write(failed === 0 ? `\nall ${scenarios.length} scenarios passed\n` : `\n${failed} scenario(s) failed\n`)
process.exit(failed === 0 ? 0 : 1)
