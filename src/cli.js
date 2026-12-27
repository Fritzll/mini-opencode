#!/usr/bin/env node
// Terminal chat client — the role opencode's TUI plays (packages/tui): renders the event
// stream live, asks permissions, collects input (including steers into a running turn).
// Everything below the surface is the opencode-architecture stack:
// store (event log) → inbox → execution (doorbell) → runner (drain/step) → provider.
//
// Usage:
//   node src/cli.js                          interactive chat (auto-detects a local server)
//   node src/cli.js -s http://127.0.0.1:1234/v1 -m my-model
//   node src/cli.js -p "summarize this repo" [--yes]
import readline from "node:readline"
import fs from "node:fs"
import { randomBytes } from "node:crypto"

import { Event } from "./bus.js"
import { createApp } from "./app.js"
import { skillID } from "./skills.js"

const args = parseArgs(process.argv.slice(2))
if (args.help) {
  usage()
  process.exit(0)
}

const cwd = process.cwd()

const baseURL = (args.server ?? process.env.OPENAI_BASE_URL ?? "http://localhost:11434/v1").replace(/\/$/, "")
const apiKey = args.key ?? process.env.OPENAI_API_KEY ?? "ollama"
let model = args.model ?? process.env.OPENAI_MODEL
if (!model) model = (await autodetectModel(baseURL)) ?? "gpt-4o-mini"

const { store, bus, inbox, execution, skills } = createApp({
  cwd,
  dataDir: args.dataDir,
  baseURL,
  apiKey,
  model,
  maxTokens: args.maxTokens,
  contextWindow: args.contextWindow,
  ask: askPermission,
  agent: { steps: args.maxSteps },
})

let sessionID = args.session ?? newSessionID()
if (!fs.existsSync(store.file(sessionID))) store.create(sessionID, args.print ? args.print.slice(0, 60) : "chat")
store.recoverInterrupted(sessionID)
// Resume work left by a crash. Work parked by Ctrl+C stays queued.
if (!inbox.isParked(sessionID) && inbox.pending(sessionID).length > 0) execution.wake(sessionID).catch(() => {})

const cliCommands = new Set(["help", "status", "skills", "compact", "new", "quit", "exit", "q"])

function slashSkill(text) {
  const id = /^\/(\S+)/.exec(text.trim())?.[1]
  if (!id || cliCommands.has(id)) return undefined
  return skills.some((skill) => skillID(skill) === id) ? [{ id }] : undefined
}

// ---- rendering (event stream → terminal) ----
let paused = false
let buffer = []
const write = (s) => {
  if (paused) buffer.push(s)
  else process.stdout.write(s)
}
const flush = () => {
  const text = buffer.join("")
  buffer = []
  if (text) process.stdout.write(text)
}

// In print mode, text deltas are withheld: the final answer is printed once at the end.
// Tool activity still streams live so the loop is visible.
if (!args.print) {
  bus.subscribe(Event.TextPart, (e) => write(e.properties.delta))
  bus.subscribe(Event.UserMessage, ({ properties }) => {
    for (const name of new Set(properties.skills?.map((skill) => skill.name))) {
      write(`→ Skill "${name}"\n`)
    }
  })
}
bus.subscribe(Event.ToolCalled, (e) => {
  const p = e.properties
  write(`\n⚙ ${p.name} ${summarizeArgs(p.name, p.arguments)}\n`)
})
bus.subscribe(Event.ToolResult, (e) => {
  const p = e.properties
  const out = String(p.output ?? "")
  const first = out.split("\n")[0].slice(0, 160)
  write(`  ${p.isError ? "✗" : "✓"} ${first}${out.includes("\n") || out.length > 160 ? " …" : ""}\n`)
})
bus.subscribe(Event.TurnInterrupted, () => write("\n(interrupted)\n"))
bus.subscribe(Event.Error, (e) => write(`\n(error) ${e.properties.error}\n`))

// ---- permissions ----
let rl = null
let asking = false

async function askPermission(question, { signal } = {}) {
  signal?.throwIfAborted()
  if (args.print) return args.yes ? "always" : "no"
  paused = true
  asking = true
  process.stdout.write(`\n${question}\n  Allow? [y]es / [n]o / al[w]ays > `)
  // Read the answer from the same line stream. The main "line" handler swallows this
  // line (asking === true while the promise is pending), so the answer is never
  // mistaken for a new prompt. If stdin closes mid-question, default to "no".
  const answer = await new Promise((resolve) => {
    const onLine = (line) => {
      cleanup()
      resolve(line)
    }
    const onClose = () => {
      cleanup()
      resolve("no")
    }
    const cleanup = () => {
      rl.off("line", onLine)
      rl.off("close", onClose)
      signal?.removeEventListener("abort", onClose)
    }
    rl.on("line", onLine)
    rl.once("close", onClose)
    signal?.addEventListener("abort", onClose, { once: true })
  })
  asking = false
  paused = false
  flush()
  const a = answer.trim().toLowerCase()
  if (a === "y" || a === "yes") return "yes"
  if (a === "w" || a === "always") return "always"
  return "no"
}

// ---- print mode: one turn, then exit ----
if (args.print) {
  await execution.prompt(sessionID, args.print, { skills: slashSkill(args.print) })
  const events = store.events(sessionID)
  const err = events.findLast((e) => e.type === "session.error")
  const projected = store.project(sessionID)
  const last = [...projected.messages].reverse().find((m) => m.role === "assistant" && m.content)
  const isError = Boolean(err) && !last
  const text = isError ? `error: ${err.properties.error}\n` : (last?.content ?? "(no answer)") + "\n"
  const stream = isError ? process.stderr : process.stdout
  await new Promise((resolve) => stream.write(text, resolve)) // wait for the flush, then exit
  process.exit(isError ? 1 : 0)
}

// ---- interactive mode ----
rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
  terminal: process.stdin.isTTY,
})
let busy = false

process.stdout.write(
  `mini-opencode · model ${model} @ ${baseURL}\n` +
    `session ${sessionID} · ${skills.length} skill${skills.length === 1 ? "" : "s"} (${skills.map((s) => s.name).join(", ") || "none"})\n` +
    `type /help for commands — Ctrl+C interrupts a running turn\n\n> `,
)

rl.on("line", async (line) => {
  if (asking) return // the permission question owns this line
  const text = line.trim()
  if (!text) {
    if (!busy) process.stdout.write("> ")
    return
  }
  const attachedSkills = slashSkill(text)
  if (text.startsWith("/") && !attachedSkills) {
    await runCommand(text)
    if (!busy) process.stdout.write("> ")
    return
  }
  if (busy) {
    // Mid-turn input is a steer: it lands in the inbox and is picked up at the next
    // step boundary (mirrors opencode's steering).
    execution.prompt(sessionID, text, { delivery: "steer", skills: attachedSkills }).catch(() => {})
    process.stdout.write("  (steered into the running turn)\n")
    return
  }
  busy = true
  process.stdout.write("\n")
  try {
    await execution.prompt(sessionID, text, { skills: attachedSkills })
  } finally {
    busy = false
    process.stdout.write("\n> ")
  }
})

rl.on("SIGINT", () => {
  if (busy) {
    execution.interrupt(sessionID)
    process.stdout.write("\n(interrupting…)\n")
  } else {
    process.stdout.write("\n")
    rl.close()
  }
})

rl.on("close", () => {
  process.stdout.write("bye\n")
  process.exit(0)
})

async function runCommand(text) {
  const [cmd, ...rest] = text.slice(1).split(/\s+/)
  switch (cmd) {
    case "help":
      process.stdout.write(
        [
          "commands:",
          "  /status          session, model, steps, token usage",
          "  /skills          list discovered skills",
          "  @<skill-id>      attach a skill to your prompt",
          "  /<skill-id>      start a prompt with a skill attached",
          "  /compact         summarize the history now (frees context)",
          "  /new             start a new session",
          "  /quit            exit (also /exit, /q)",
          "",
          "while the agent is running, any other text is steered into the turn.",
          "",
        ].join("\n"),
      )
      break
    case "quit":
    case "exit":
    case "q":
      rl.close()
      break
    case "skills": {
      if (skills.length === 0) process.stdout.write("no skills found (.opencode/skill/*/SKILL.md)\n")
      for (const s of skills) process.stdout.write(`  @${skillID(s)} — ${s.description}\n    ${s.path}\n`)
      break
    }
    case "status": {
      const projected = store.project(sessionID)
      process.stdout.write(
        [
          `  session   ${sessionID}${busy ? " (running)" : " (idle)"}`,
          `  model     ${model} @ ${baseURL}`,
          `  steps     ${projected.steps} (allowance: ${args.maxSteps ?? "unlimited"})`,
          `  tokens    ${projected.usage.input} in / ${projected.usage.output} out`,
          `  skills    ${skills.map((s) => s.name).join(", ") || "(none)"}`,
          `  data      ${store.file(sessionID)}`,
        ].join("\n") + "\n",
      )
      break
    }
    case "new": {
      sessionID = newSessionID()
      store.create(sessionID, "chat")
      process.stdout.write(`  new session ${sessionID}\n`)
      break
    }
    case "compact": {
      process.stdout.write("  (compaction queued)\n")
      await execution.enqueueControl(sessionID, "compact")
      break
    }
    default:
      process.stdout.write(`  unknown command /${cmd} — try /help\n`)
  }
}

// ---- helpers ----

function newSessionID() {
  return `s-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`
}

async function autodetectModel(base) {
  try {
    const res = await fetch(`${base}/models`, { signal: AbortSignal.timeout(3000) })
    if (!res.ok) return undefined
    const json = await res.json()
    return json.data?.[0]?.id
  } catch {
    return undefined
  }
}

function summarizeArgs(name, raw) {
  try {
    const a = JSON.parse(raw || "{}")
    switch (name) {
      case "shell":
        return truncate(String(a.command ?? ""), 100)
      case "read":
      case "write":
      case "edit":
      case "ls":
        return String(a.path ?? "")
      case "skill":
        return String(a.id ?? a.name ?? "")
      default:
        return truncate(raw ?? "", 100)
    }
  } catch {
    return truncate(raw ?? "", 100)
  }
}

function truncate(s, n) {
  const oneLine = s.replace(/\s+/g, " ").trim()
  return oneLine.length > n ? oneLine.slice(0, n) + "…" : oneLine
}

function parseArgs(argv) {
  const out = { print: undefined, yes: false, help: false, maxSteps: undefined }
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
      case "--print":
      case "-p":
        out.print = next()
        break
      case "--session":
        out.session = next()
        break
      case "--data-dir":
        out.dataDir = next()
        break
      case "--max-steps":
        out.maxSteps = Number(next())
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
      case "--yes":
      case "-y":
        out.yes = true
        break
      case "--help":
      case "-h":
        out.help = true
        break
      default:
        process.stderr.write(`unknown argument: ${a}\n`)
        usage()
        process.exit(1)
    }
  }
  if (out.print !== undefined && out.print === null) {
    process.stderr.write("--print needs a prompt\n")
    process.exit(1)
  }
  return out
}

function usage() {
  process.stdout.write(
    [
      "mini-opencode — an OpenCode-architecture chat agent for any OpenAI-compatible server",
      "",
      "usage: mini-opencode [flags]",
      "",
      "  -s, --server <url>    OpenAI-compatible base URL (env OPENAI_BASE_URL,",
      "                        default http://localhost:11434/v1 for Ollama)",
      "  -m, --model <id>      model id (env OPENAI_MODEL; auto-detected from /models otherwise)",
      "  -k, --key <key>       API key (env OPENAI_API_KEY, default 'ollama')",
      "  -p, --print <text>    run one turn non-interactively and print the answer",
      "  -y, --yes             in --print mode, allow tools that would ask",
      "      --session <id>    resume a session by id",
      "      --data-dir <dir>  where session logs live (default ./.mini-opencode/sessions)",
      "      --max-steps <n>   step allowance per turn (default unlimited)",
      "      --max-tokens <n>  maximum output tokens per model request",
      "      --context-window <n>  model context size for compaction",
      "  -h, --help            show this help",
      "",
      "examples:",
      "  mini-opencode -s http://127.0.0.1:1234/v1 -m qwen2.5-coder-7b",
      "  OPENAI_BASE_URL=http://localhost:11434/v1 OPENAI_MODEL=llama3.1 mini-opencode",
      "  mini-opencode -p 'list the files here and summarize them' --yes",
    ].join("\n") + "\n",
  )
}
