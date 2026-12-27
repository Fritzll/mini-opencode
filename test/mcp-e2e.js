import assert from "node:assert/strict"
import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { startServer } from "../src/server.js"
import { startMockServer } from "./mock-server.js"

const calls = []
const headers = []
const token = "mcp-fixture-access-token"
const mcp = http.createServer(async (req, res) => {
  if (req.headers.authorization !== `Bearer ${token}`) {
    res.writeHead(401).end()
    return
  }
  if (req.method === "DELETE") {
    headers.push(req.headers["mcp-session-id"])
    res.writeHead(204).end()
    return
  }
  if (req.method !== "POST") {
    res.writeHead(405).end()
    return
  }
  let body = ""
  for await (const chunk of req) body += chunk
  const { method, params, id } = JSON.parse(body)
  const respond = (result, extraHeaders = {}) => res.writeHead(200, {
    "content-type": "application/json", ...extraHeaders,
  }).end(JSON.stringify({ jsonrpc: "2.0", id, result }))
  if (method === "initialize") {
    respond({ protocolVersion: "2025-11-25", serverInfo: { name: "Reference fixtures", version: "1" }, capabilities: { tools: {} } },
      { "mcp-session-id": "fixture-session" })
  } else if (method === "notifications/initialized") {
    res.writeHead(202).end()
  } else if (method === "tools/list") {
    headers.push(req.headers["mcp-session-id"])
    const tools = params?.cursor ? [{ name: "help", inputSchema: { type: "object" } }] : [{
      name: "lookup", description: "Look up fixture terms.",
      inputSchema: { type: "object", properties: { query: { type: "array", items: { type: "string" } } }, required: ["query"] },
    }]
    respond(params?.cursor ? { tools } : { tools, nextCursor: "second" })
  } else if (method === "tools/call") {
    headers.push(req.headers["mcp-session-id"])
    calls.push(params)
    const payload = { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "MCP fixture result" }] } }
    res.writeHead(200, { "content-type": "text/event-stream" }).end(`event: message\ndata: ${JSON.stringify(payload)}\n\n`)
  } else {
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" },
    }))
  }
})
await new Promise((resolve) => mcp.listen(0, "127.0.0.1", resolve))
const url = `http://127.0.0.1:${mcp.address().port}/mcp`
const mock = await startMockServer({ port: 0 })
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mini-mcp-test-"))
const server = await startServer({ port: 0, cwd: tmp, dataDir: tmp, baseURL: mock.url, model: "sc-mcp", yes: true })
const events = []
server.app.bus.subscribe("*", (event) => events.push(event))

const request = (endpoint, method = "GET", body, extraHeaders) => fetch(server.url + endpoint, {
  method,
  ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...extraHeaders },
  signal: AbortSignal.timeout(10_000),
})
async function waitForEvent(type, sessionID, since = 0) {
  for (let i = 0; i < 400; i++) {
    const event = events.slice(since).find((event) => event.type === type && event.properties.sessionID === sessionID)
    if (event) return event.properties
    await delay(20)
  }
  throw new Error(`Timed out waiting for ${type}`)
}

try {
  const { sessionID } = await (await request("/api/session", "POST", {})).json()
  const { sessionID: other } = await (await request("/api/session", "POST", {})).json()
  const endpoint = `/api/sessions/${sessionID}/mcp`
  assert.equal((await request(endpoint, "POST", { url, token }, { origin: "https://unrelated.example" })).status, 403)
  assert.equal((await request(endpoint, "POST", { url: "file:///tmp/file" })).status, 400)
  assert.equal((await request(endpoint, "POST", { url, token: "wrong" })).status, 502)

  const connected = await request(endpoint, "POST", { url, token })
  assert.equal(connected.status, 200, await connected.clone().text())
  const info = await connected.json()
  assert.deepEqual(info.connection, { name: "Reference fixtures", connected: true, tools: ["lookup", "help"] })
  assert.ok(!JSON.stringify(info).includes(token))
  assert.equal((await request(endpoint, "POST", { url, token })).status, 409)
  assert.deepEqual(await (await request(`/api/sessions/${other}/mcp`)).json(), { connection: null })

  await request(`/api/sessions/${sessionID}/prompt`, "POST", { text: "Look up Mini OpenCode with MCP." })
  const approval = await waitForEvent("permission.request", sessionID)
  assert.match(approval.question, /Reference fixtures.*lookup/)
  assert.equal(calls.length, 0, "even auto-approval for built-in tools does not approve MCP calls")
  assert.equal((await request("/api/permission", "POST", { sessionID, id: approval.id, answer: "yes" })).status, 200)
  await waitForEvent("session.idle", sessionID)
  assert.deepEqual(calls, [{ name: "lookup", arguments: { query: ["mini", "opencode"] } }])
  const { messages } = await (await request(`/api/sessions/${sessionID}/messages`)).json()
  assert.equal(messages.at(-1).content, "MCP fixture result")
  assert.ok(!JSON.stringify(mock.bodies("sc-mcp")).includes(token))

  await request(`/api/sessions/${other}/prompt`, "POST", { text: "Is a tool connected?" })
  await waitForEvent("session.idle", other)
  assert.ok(!mock.bodies("sc-mcp").at(-1).tools.some(({ function: fn }) => fn.name.startsWith("mcp_")))
  await request(endpoint, "DELETE")
  assert.deepEqual(await (await request(endpoint)).json(), { connection: null })
  assert.deepEqual(headers, Array(4).fill("fixture-session"))
  const since = events.length
  await request(`/api/sessions/${sessionID}/prompt`, "POST", { text: "Check the tool after disconnect." })
  await waitForEvent("session.idle", sessionID, since)
  assert.ok(!mock.bodies("sc-mcp").at(-1).tools.some(({ function: fn }) => fn.name.startsWith("mcp_")))
  console.log("PASS  MCP: connection, pagination, credentials, session isolation, tool approval, and streamed results")
} finally {
  await server.close()
  await mock.close()
  mcp.closeAllConnections()
  await new Promise((resolve) => mcp.close(resolve))
  fs.rmSync(tmp, { recursive: true, force: true })
}
