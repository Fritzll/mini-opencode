// Web UI e2e: server + mock model, driven entirely over HTTP — the same API
// the browser UI uses: create session → prompt → SSE events → permission
// round-trip → idle → final answer. Proves the server contract end to end.
//
// Run with: node test/web-e2e.js
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { startMockServer } from "./mock-server.js"
import { startServer } from "../src/server.js"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

const mock = await startMockServer({ port: 0 })
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mini-opencode-web-"))
const serverOptions = {
  port: 0,
  cwd: root,
  dataDir: tmp,
  baseURL: mock.url,
  apiKey: "mock",
  model: "sc-tool",
  maxTokens: 321,
  contextWindow: 32768,
  parallelToolCalls: true,
  temperature: 0.2,
  topP: 0.9,
  reasoningEffort: "low",
  replayReasoning: false,
  agent: { tools: ["shell", "skill"] },
}
let srv = await startServer(serverOptions)

const post = (p, body) =>
  fetch(`${srv.url}${p}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body ?? {}),
  })

async function subscribe(sessionID) {
  const events = []
  const esRes = await fetch(`${srv.url}/api/events?session=${sessionID}`)
  ;(async () => {
    const reader = esRes.body.getReader()
    const dec = new TextDecoder()
    let buf = ""
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buf += dec.decode(value, { stream: true })
      let sep
      while ((sep = buf.indexOf("\n\n")) !== -1) {
        const frame = buf.slice(0, sep)
        buf = buf.slice(sep + 2)
        for (const line of frame.split("\n")) {
          if (!line.startsWith("data:")) continue
          const data = line.slice(5).trim()
          if (!data.startsWith("{")) continue
          try {
            events.push(JSON.parse(data))
          } catch {
            /* ignore */
          }
        }
      }
    }
  })()
  return events
}

async function waitFor(find, description, timeoutMs = 10_000) {
  const start = Date.now()
  for (;;) {
    const value = find()
    if (value) return value
    if (Date.now() - start > timeoutMs) throw new Error(`timeout waiting for ${description}`)
    await new Promise((r) => setTimeout(r, 25))
  }
}

const waitForEvent = (events, type) => waitFor(() => events.find((event) => event.type === type), type)

let failed = 0
try {
  // 1. the UI is served
  const home = await fetch(`${srv.url}/`)
  assert.equal(home.status, 200)
  assert.ok((await home.text()).includes("mini-opencode"))
  const font = await fetch(`${srv.url}/fonts/InterVariable.woff2`)
  assert.equal(font.status, 200)
  assert.equal(font.headers.get("content-type"), "font/woff2")
  assert.equal(Buffer.from(await font.arrayBuffer()).subarray(0, 4).toString("ascii"), "wOF2")

  // 2. config describes the wiring
  const config = await (await fetch(`${srv.url}/api/config`)).json()
  assert.equal(config.model, "sc-tool")
  assert.equal(config.reasoningEffort, "low")
  assert.ok(config.skills.some((s) => s.name === "git-basics"), "skills exposed to the UI")

  // 3. session creation
  const { sessionID } = await (await post("/api/session")).json()
  assert.ok(sessionID, "session id returned")

  // 4. SSE listener, like the browser's EventSource
  const events = await subscribe(sessionID)

  // 5. prompt → the turn runs in the background
  const pr = await post(`/api/sessions/${sessionID}/prompt`, { text: "verify the web loop" })
  assert.equal(pr.status, 200)

  // 6. permission question arrives over SSE and is answered over HTTP
  const perm = await waitForEvent(events, "permission.request")
  assert.equal(perm.properties.sessionID, sessionID)
  assert.ok(String(perm.properties.question).includes("canary-ok"), "question shows the command")
  const answered = await post("/api/permission", { sessionID, id: perm.properties.id, answer: "yes" })
  assert.equal(answered.status, 200)

  // 7. the turn ends with session.idle, and everything streamed along the way
  await waitForEvent(events, "session.idle")
  assert.ok(events.some((e) => e.type === "message.part.tool.called"), "tool call streamed")
  assert.ok(events.some((e) => e.type === "message.part.text"), "text streamed")

  // 8. final state via the API the UI polls
  const status = await (await fetch(`${srv.url}/api/sessions/${sessionID}/status`)).json()
  assert.equal(status.running, false)
  assert.equal(status.steps, 3, "three steps: skill → shell → answer")
  const { messages } = await (await fetch(`${srv.url}/api/sessions/${sessionID}/messages`)).json()
  const last = [...messages].reverse().find((m) => m.role === "assistant" && m.content)
  assert.equal(last.content, "Loop verified: the skill was loaded and shell executed successfully.")

  const sent = mock.bodies("sc-tool")
  assert.equal(sent.length, 3)
  for (const request of sent) {
    assert.equal(request.max_tokens, 321)
    assert.equal(request.parallel_tool_calls, true)
    assert.equal(request.temperature, 0.2)
    assert.equal(request.top_p, 0.9)
    assert.equal(request.reasoning_effort, "low")
    assert.deepEqual(request.tools.map((tool) => tool.function.name).sort(), ["shell", "skill"])
    assert.ok(request.messages.every((message) => !("reasoning_content" in message)))
  }
  console.log("PASS  web: full HTTP flow (UI served → session → prompt → permission → SSE → idle → answer)")

  const { sessionID: resumedID } = await (await post("/api/session")).json()
  const { sessionID: otherID } = await (await post("/api/session")).json()
  srv.app.inbox.enqueue(resumedID, "resume this prompt")
  srv.app.inbox.enqueue(otherID, "resume another prompt")
  await srv.close()
  srv = await startServer(serverOptions)

  // Observe the park before opening either browser subscription.
  const parked = new Map()
  const unsubscribe = srv.app.bus.subscribe("permission.request", (event) => {
    parked.set(event.properties.sessionID, event.properties.id)
  })
  try {
    await waitFor(() => parked.has(resumedID) && parked.has(otherID), "startup approvals to park")
  } finally {
    unsubscribe()
  }
  const activeHistory = await fetch(`${srv.url}/api/sessions/${resumedID}/messages`)
  assert.equal(activeHistory.status, 200)
  await activeHistory.json()
  assert.ok(!srv.app.store.events(resumedID).some((event) => event.properties.reason === "crash-recovery"))

  const resumed = await subscribe(resumedID)
  const other = await subscribe(otherID)
  const reconnected = await subscribe(resumedID)
  const approval = await waitForEvent(resumed, "permission.request")
  const otherApproval = await waitForEvent(other, "permission.request")
  const replay = await waitForEvent(reconnected, "permission.request")
  assert.equal(approval.properties.id, parked.get(resumedID))
  assert.equal(otherApproval.properties.id, parked.get(otherID))
  assert.equal(replay.properties.id, approval.properties.id)

  const wrongSession = await post("/api/permission", { sessionID: otherID, id: approval.properties.id, answer: "yes" })
  assert.equal(wrongSession.status, 404)
  const getOtherStatus = async () => (await fetch(`${srv.url}/api/sessions/${otherID}/status`)).json()
  const enqueueOther = (text) => post(`/api/sessions/${otherID}/prompt`, { text, deferIfParked: true })
  assert.equal((await enqueueOther("queued before Stop")).status, 200)
  const beforeStop = await getOtherStatus()
  assert.equal(beforeStop.running, true)
  assert.deepEqual(beforeStop.queue.prompts.map((item) => item.text), ["queued before Stop"])
  assert.equal((await post(`/api/sessions/${otherID}/interrupt`)).status, 200)
  const cancelled = await waitForEvent(other, "permission.answered")
  assert.equal(cancelled.properties.id, otherApproval.properties.id)
  assert.equal(cancelled.properties.answer, "no")
  await waitForEvent(other, "session.idle")
  assert.equal((await enqueueOther("queued during Stop")).status, 200)
  const stopped = await getOtherStatus()
  assert.equal(stopped.running, false, "a delayed follow-up does not restart a stopped turn")
  assert.equal(stopped.queue.paused, true)
  assert.deepEqual(stopped.queue.prompts.map((item) => item.text), ["queued before Stop", "queued during Stop"])
  assert.ok(other.some(({ type, properties }) => type === "session.queue.changed" && properties.paused))

  const accepted = await post("/api/permission", { sessionID: resumedID, id: approval.properties.id, answer: "yes" })
  assert.equal(accepted.status, 200, "interrupting another session keeps this approval actionable")
  const settled = await waitForEvent(reconnected, "permission.answered")
  assert.equal(settled.properties.id, approval.properties.id)
  await waitForEvent(resumed, "session.idle")
  assert.equal(resumed.filter((event) => event.type === "permission.request").length, 1)
  assert.ok(resumed.every((event) => event.properties.sessionID === resumedID), "approval events stay in their session")
  console.log("PASS  web: startup approval replay, reconnect, session-scoped interrupt and provider options")

  await srv.close()
  srv = await startServer({ ...serverOptions, model: "sc-queued" })
  const restarted = await getOtherStatus()
  assert.equal(restarted.running, false)
  assert.deepEqual(restarted.queue, stopped.queue, "Stop retains the same parked prompts across restart")
  assert.equal(mock.bodies("sc-queued").length, 0, "startup does not wake a parked queue")
  const compacting = await subscribe(otherID)
  assert.equal((await post(`/api/sessions/${otherID}/compact`)).status, 200)
  await waitForEvent(compacting, "session.compaction.done")
  await waitForEvent(compacting, "session.idle")
  assert.deepEqual((await getOtherStatus()).queue, stopped.queue, "compaction leaves queued prompts paused")
  assert.equal(mock.bodies("sc-queued").length, 1, "only compaction calls the model while the queue is parked")

  const reopened = await subscribe(otherID)
  assert.equal((await post(`/api/sessions/${otherID}/resume`)).status, 200)
  await waitForEvent(reopened, "session.idle")
  const afterResume = await getOtherStatus()
  assert.equal(afterResume.running, false)
  assert.deepEqual(afterResume.queue, { paused: false, prompts: [] })
  const queuedRequests = mock.bodies("sc-queued").slice(1)
  assert.deepEqual(queuedRequests.map(({ messages }) => messages.filter((m) => m.role === "user").at(-1)?.content), [
    "queued before Stop",
    "queued during Stop",
  ], "Resume runs each retained prompt exactly once and in order")
  console.log("PASS  web: Stop parks queued prompts across restart and Resume drains them in order")
} catch (err) {
  failed++
  console.log(`FAIL  web: ${err.message}`)
} finally {
  await srv.close()
  await mock.close()
  fs.rmSync(tmp, { recursive: true, force: true })
}
process.exit(failed === 0 ? 0 : 1)
