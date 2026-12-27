#!/usr/bin/env node
// HTTP server hosting the agent stack + the browser UI — mirrors opencode's
// server/client split (packages/server): the services run here and any UI is
// just a client of them (web/index.html in the browser, src/cli.js in the
// terminal).
//
// Wire protocol (used by web/index.html and test/web-e2e.js):
//   GET  /                                the chat UI
//   GET  /api/config                      model, baseURL, workspace, skills
//   GET  /api/sessions                    list session ids
//   POST /api/session                     create a session → { sessionID }
//   POST /api/sessions/:id/prompt         { text, skills?, delivery?, deferIfParked? } → { ok }
//   POST /api/sessions/:id/interrupt      abort the turn and park the queue
//   POST /api/sessions/:id/resume         resume the parked queue
//   POST /api/sessions/:id/compact        queue manual compaction
//   GET  /api/sessions/:id/status         { running, steps, usage, queue }
//   GET  /api/sessions/:id/messages       projected history (for rendering on load)
//   GET, POST, DELETE /api/sessions/:id/mcp  inspect, connect, or disconnect the chat's MCP server
//   POST /api/permission                  { sessionID?, id, answer } → resolves a parked question
//   GET  /api/events?session=             SSE stream, including pending permission questions
//
// Usage:
//   node src/server.js                                  http://127.0.0.1:3000 (Ollama default)
//   node src/server.js -s http://127.0.0.1:1234/v1 -m my-model -k key
//   node src/server.js --port 8080
import http from "node:http"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { randomBytes } from "node:crypto"

import { createApp } from "./app.js"
import { Event } from "./bus.js"
import { skillID, SkillNotFoundError } from "./skills.js"
import { McpConnectionError, McpConnections } from "./mcp.js"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const WEB_DIR = path.join(HERE, "..", "web")

export async function startServer(options = {}) {
  const {
    port = Number(process.env.PORT ?? 3000),
    host = "127.0.0.1",
    cwd = process.cwd(),
    home,
    dataDir,
    baseURL = (process.env.OPENAI_BASE_URL ?? "http://localhost:11434/v1").replace(/\/$/, ""),
    apiKey = process.env.OPENAI_API_KEY ?? "ollama",
    model = process.env.OPENAI_MODEL,
    maxTokens,
    contextWindow,
    maxTokensField,
    streamUsage,
    parallelToolCalls,
    temperature,
    topP,
    reasoningEffort,
    replayReasoning,
    agent,
    retryBaseMs,
    yes = false,
  } = options

  // Permission questions round-trip over HTTP: ask() parks a promise and
  // publishes a bus event; the browser answers via POST /api/permission.
  const pending = new Map()
  const recoveredSessions = new Set()
  const mcp = new McpConnections()
  let app // assigned below; ask() only runs during a drain, long after
  app = createApp({
    cwd,
    home,
    dataDir,
    baseURL,
    apiKey,
    model: model ?? (await autodetectModel(baseURL)) ?? "gpt-4o-mini",
    maxTokens,
    contextWindow,
    maxTokensField,
    streamUsage,
    parallelToolCalls,
    temperature,
    topP,
    reasoningEffort,
    replayReasoning,
    agent,
    retryBaseMs,
    sessionTools: (sessionID) => mcp.tools(sessionID),
    ask: (question, { sessionID, signal, external } = {}) => {
      if (signal?.aborted) return Promise.resolve("no")
      if (yes && !external) return Promise.resolve("always")
      return new Promise((resolve) => {
        const id = randomBytes(8).toString("hex")
        const request = { id, sessionID, question }
        const cancel = () => settlePermission(id, "no")
        const timer = setTimeout(cancel, 5 * 60_000)
        pending.set(id, { request, resolve, timer, signal, cancel })
        signal?.addEventListener("abort", cancel, { once: true })
        app.bus.publish("permission.request", request)
      })
    },
  })
  const { store, bus, execution, inbox } = app

  function settlePermission(id, answer) {
    const entry = pending.get(id)
    if (!entry) return
    pending.delete(id)
    clearTimeout(entry.timer)
    entry.signal?.removeEventListener("abort", entry.cancel)
    entry.resolve(answer)
    bus.publish("permission.answered", { id, sessionID: entry.request.sessionID, answer })
  }

  const followedDrains = new WeakSet()
  function followDrain(sessionID, promise) {
    if (followedDrains.has(promise)) return
    followedDrains.add(promise)
    promise.catch(() => {}).finally(() => {
      if (!execution.isActive(sessionID)) bus.publish("session.idle", { sessionID })
    })
  }

  function queueStatus(sessionID) {
    return {
      paused: inbox.isParked(sessionID),
      prompts: inbox.pending(sessionID)
        .filter((item) => item.type === "prompt")
        .map(({ id, text }) => ({ id, text })),
    }
  }

  function publishQueue(sessionID) {
    bus.publish(Event.QueueChanged, { sessionID, ...queueStatus(sessionID) })
  }

  bus.subscribe(Event.UserMessage, ({ properties }) => publishQueue(properties.sessionID))

  // ---- SSE fan-out: every bus event goes to every matching client ----
  const clients = new Set() // res objects, each with res.__session filter
  bus.subscribe("*", (event) => {
    const frame = `data: ${JSON.stringify(event)}\n\n`
    for (const res of clients) {
      const filter = res.__session
      if (filter && event.properties?.sessionID && event.properties.sessionID !== filter) continue
      try {
        res.write(frame)
      } catch {
        clients.delete(res)
      }
    }
  })

  const server = http.createServer(async (req, res) => {
    try {
      await route(req, res)
    } catch (err) {
      if (!res.headersSent) json(res, 500, { error: String(err?.message ?? err) })
      else res.end()
    }
  })
  server.on("error", (err) => {
    if (err.code === "EADDRINUSE") {
      process.stderr.write(`port ${port} is already in use — try --port <other>\n`)
      process.exit(1)
    }
    throw err
  })

  async function route(req, res) {
    const url = new URL(req.url, `http://${req.headers.host ?? "localhost"}`)
    const p = url.pathname

    if (req.method === "GET" && (p === "/" || p === "/index.html")) {
      return sendFile(res, path.join(WEB_DIR, "index.html"), "text/html; charset=utf-8")
    }
    if (req.method === "GET" && p === "/fonts/InterVariable.woff2") {
      return sendFile(res, path.join(WEB_DIR, "fonts", "InterVariable.woff2"), "font/woff2")
    }
    if (req.method === "GET" && p === "/favicon.ico") {
      res.writeHead(204)
      return res.end()
    }
    if (req.method === "GET" && p === "/api/config") {
      return json(res, 200, {
        model: app.model,
        reasoningEffort,
        baseURL: app.baseURL,
        cwd: app.cwd,
        skills: app.skills.map((s) => ({ id: skillID(s), name: s.name, description: s.description })),
      })
    }
    if (req.method === "GET" && p === "/api/sessions") {
      return json(res, 200, { sessions: store.list() })
    }
    if (req.method === "POST" && p === "/api/session") {
      const sessionID = newSessionID()
      store.create(sessionID, "web chat")
      return json(res, 200, { sessionID })
    }

    let m
    if ((m = p.match(/^\/api\/sessions\/([^/]+)\/mcp$/))) {
      const sessionID = m[1]
      const loopback = ["127.0.0.1", "localhost", "::1"].includes(host)
      if ((loopback && !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) ||
          (req.headers.origin && req.headers.origin !== url.origin)) {
        return json(res, 403, { error: "MCP connections must be managed from this Mini OpenCode instance." })
      }
      if (!store.list().includes(sessionID)) return json(res, 404, { error: "Session not found." })
      if (req.method === "GET") return json(res, 200, { connection: mcp.get(sessionID) })
      if (req.method === "DELETE") {
        await mcp.disconnect(sessionID)
        return json(res, 200, { connection: null })
      }
      if (req.method === "POST") {
        if (!/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] ?? "")) {
          return json(res, 415, { error: "Send the MCP configuration as JSON." })
        }
        const body = await readBody(req)
        if (typeof body?.url !== "string" || (body.token !== undefined && typeof body.token !== "string")) {
          return json(res, 400, { error: "Enter an MCP server URL and an optional access token." })
        }
        try {
          const connection = await mcp.connect(sessionID, { url: body.url.trim(), token: body.token?.trim() })
          return json(res, 200, { connection })
        } catch (error) {
          if (error instanceof McpConnectionError) return json(res, error.status, { error: error.message })
          throw error
        }
      }
    }
    if (req.method === "POST" && (m = p.match(/^\/api\/sessions\/([^/]+)\/prompt$/))) {
      const sessionID = m[1]
      const body = await readBody(req)
      const skills = body.skills
      if (skills !== undefined && (!Array.isArray(skills) || !skills.every(validSkillAttachment))) {
        return json(res, 400, { error: "Invalid skill attachments", field: "skills" })
      }
      const submittedText = String(body.text ?? "")
      const text = skills?.length ? submittedText : submittedText.trim()
      if (!text.trim() && !skills?.length) return json(res, 400, { error: "empty prompt" })
      ensureSession(sessionID)
      // The turn runs in the background; the UI follows it on the SSE stream
      // and learns when it ends via the session.idle event.
      let promise
      try {
        promise = execution.prompt(sessionID, text, {
          skills,
          delivery: body.delivery === "steer" ? "steer" : "input",
          deferIfParked: body.deferIfParked === true,
        })
      } catch (error) {
        if (error instanceof SkillNotFoundError) return json(res, 400, { error: error.message, field: "skills" })
        throw error
      }
      if (!inbox.isParked(sessionID)) followDrain(sessionID, promise)
      publishQueue(sessionID)
      return json(res, 200, { ok: true })
    }
    if (req.method === "POST" && (m = p.match(/^\/api\/sessions\/([^/]+)\/interrupt$/))) {
      const sessionID = m[1]
      execution.interrupt(sessionID)
      // Interrupt only the questions belonging to this session.
      for (const [id, entry] of pending) {
        if (entry.request.sessionID === sessionID) settlePermission(id, "no")
      }
      publishQueue(sessionID)
      if (!execution.isActive(sessionID)) bus.publish("session.idle", { sessionID })
      return json(res, 200, { ok: true })
    }
    if (req.method === "POST" && (m = p.match(/^\/api\/sessions\/([^/]+)\/resume$/))) {
      const sessionID = m[1]
      ensureSession(sessionID)
      followDrain(sessionID, execution.wake(sessionID))
      publishQueue(sessionID)
      return json(res, 200, { ok: true })
    }
    if (req.method === "POST" && (m = p.match(/^\/api\/sessions\/([^/]+)\/compact$/))) {
      const sessionID = m[1]
      ensureSession(sessionID)
      followDrain(sessionID, execution.enqueueControl(sessionID, "compact"))
      publishQueue(sessionID)
      return json(res, 200, { ok: true })
    }
    if (req.method === "GET" && (m = p.match(/^\/api\/sessions\/([^/]+)\/status$/))) {
      const sessionID = m[1]
      const projected = store.project(sessionID)
      return json(res, 200, {
        running: execution.isActive(sessionID),
        steps: projected.steps,
        usage: projected.usage,
        queue: queueStatus(sessionID),
      })
    }
    if (req.method === "GET" && (m = p.match(/^\/api\/sessions\/([^/]+)\/messages$/))) {
      const sessionID = m[1]
      ensureSession(sessionID)
      return json(res, 200, { messages: store.project(sessionID).messages })
    }
    if (req.method === "POST" && p === "/api/permission") {
      const body = await readBody(req)
      const id = String(body.id ?? "")
      const entry = pending.get(id)
      if (!entry || (body.sessionID !== undefined && body.sessionID !== entry.request.sessionID)) {
        return json(res, 404, { error: "no such permission question (already answered?)" })
      }
      const answer = ["yes", "no", "always"].includes(body.answer) ? body.answer : "no"
      settlePermission(id, answer)
      return json(res, 200, { ok: true })
    }
    if (req.method === "GET" && p === "/api/events") {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      })
      res.write("retry: 2000\n\n")
      res.__session = url.searchParams.get("session")
      clients.add(res)
      for (const { request } of pending.values()) {
        if (res.__session && request.sessionID !== res.__session) continue
        const event = { type: "permission.request", properties: request, time: Date.now() }
        res.write(`data: ${JSON.stringify(event)}\n\n`)
      }
      const ping = setInterval(() => {
        try {
          res.write(": ping\n\n")
        } catch {
          /* client gone */
        }
      }, 25_000)
      req.on("close", () => {
        clearInterval(ping)
        clients.delete(res)
      })
      return
    }
    json(res, 404, { error: `no route for ${req.method} ${p}` })
  }

  const ensureSession = (sessionID) => {
    if (execution.isActive(sessionID) || recoveredSessions.has(sessionID)) return
    if (!fs.existsSync(store.file(sessionID))) store.create(sessionID, "web chat")
    else store.recoverInterrupted(sessionID)
    recoveredSessions.add(sessionID)
  }

  await new Promise((resolve) => server.listen(port, host, resolve))
  const addr = server.address()
  // Startup recovery: sessions left with pending inbox work by a previous run resume.
  for (const sessionID of app.inbox.pendingSessions()) ensureSession(sessionID)
  for (const { sessionID, promise } of execution.resumePending()) followDrain(sessionID, promise)
  return {
    server,
    app,
    url: `http://${host}:${addr.port}`,
    close: () => Promise.all([
      mcp.close(),
      new Promise((resolve) => {
        for (const id of pending.keys()) settlePermission(id, "no")
        for (const res of clients) {
          try {
            res.end()
          } catch {
            /* already gone */
          }
        }
        clients.clear()
        server.close(resolve)
      }),
    ]),
  }
}

function newSessionID() {
  return `s-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`
}

async function autodetectModel(base) {
  try {
    const res = await fetch(`${base}/models`, { signal: AbortSignal.timeout(3000) })
    if (!res.ok) return undefined
    const j = await res.json()
    return j.data?.[0]?.id
  } catch {
    return undefined
  }
}

function json(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) })
  res.end(text)
}

function validSkillAttachment(attachment) {
  if (!attachment || typeof attachment.id !== "string" || !attachment.id.trim()) return false
  const { mention } = attachment
  if (mention === undefined) return true
  return mention !== null && typeof mention.text === "string" &&
    Number.isSafeInteger(mention.start) && Number.isSafeInteger(mention.end) &&
    mention.start >= 0 && mention.end >= mention.start
}

function sendFile(res, file, type) {
  if (!fs.existsSync(file)) return json(res, 404, { error: `${file} not found` })
  const content = fs.readFileSync(file)
  res.writeHead(200, { "content-type": type, "content-length": content.length })
  res.end(content)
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

// ---- standalone ----
const invokedDirectly = process.argv[1] !== undefined && process.argv[1].endsWith("server.js")
if (invokedDirectly) {
  const args = parseArgs(process.argv.slice(2))
  const started = await startServer({
    port: args.port !== undefined ? Number(args.port) : undefined,
    host: args.host,
    cwd: process.cwd(),
    dataDir: args.dataDir,
    baseURL: (args.server ?? process.env.OPENAI_BASE_URL ?? "http://localhost:11434/v1").replace(/\/$/, ""),
    apiKey: args.key ?? process.env.OPENAI_API_KEY ?? "ollama",
    model: args.model ?? process.env.OPENAI_MODEL,
    maxTokens: args.maxTokens,
    contextWindow: args.contextWindow,
    reasoningEffort: args.reasoningEffort,
    replayReasoning: args.replayReasoning,
    yes: args.yes,
  })
  const { app } = started
  process.stdout.write(
    [
      "mini-opencode web UI",
      `  listening   ${started.url}`,
      `  model       ${app.model} @ ${app.baseURL}`,
      `  workspace   ${app.cwd}`,
      `  skills      ${app.skills.map((s) => s.name).join(", ") || "(none)"}`,
      `  sessions    ${app.store.file("x").replace(/x\.jsonl$/, "")}`,
      "",
      "open the URL in a browser — Ctrl+C to stop",
      "",
    ].join("\n"),
  )
  const stop = () => {
    started.close().then(() => process.exit(0))
  }
  process.on("SIGINT", stop)
  process.on("SIGTERM", stop)
}

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const next = () => argv[++i]
    switch (a) {
      case "--server":
      case "-s":
        out.server = next()
        break
      case "--model":
      case "-m":
        out.model = next()
        break
      case "--key":
      case "-k":
        out.key = next()
        break
      case "--port":
        out.port = next()
        break
      case "--host":
        out.host = next()
        break
      case "--data-dir":
        out.dataDir = next()
        break
      case "--max-tokens":
      case "--context-window": {
        const tokens = Number(next())
        if (!Number.isSafeInteger(tokens) || tokens <= 0) {
          process.stderr.write(`${a} needs a positive integer\n`)
          process.exit(1)
        }
        if (a === "--max-tokens") out.maxTokens = tokens
        else out.contextWindow = tokens
        break
      }
      case "--reasoning-effort":
        out.reasoningEffort = next()
        if (!out.reasoningEffort || out.reasoningEffort.startsWith("-")) {
          process.stderr.write("--reasoning-effort needs a value\n")
          process.exit(1)
        }
        break
      case "--no-replay-reasoning":
        out.replayReasoning = false
        break
      case "--yes":
      case "-y":
        out.yes = true
        break
      case "--help":
      case "-h":
        process.stdout.write(
          "usage: node src/server.js [-s <baseURL>] [-m <model>] [-k <key>] [--port <n>] [--host <h>] [--data-dir <d>] [--max-tokens <n>] [--context-window <n>] [--reasoning-effort <value>] [--no-replay-reasoning] [-y]\n",
        )
        process.exit(0)
        break
      default:
        process.stderr.write(`unknown argument: ${a}\n`)
        process.exit(1)
    }
  }
  return out
}
