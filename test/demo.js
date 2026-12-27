// Live demo: runs the REAL CLI (src/cli.js) as a child process against the scripted
// mock server and drives a full interactive session:
//   banner → prompt → skill call → permission question → "y" → shell call → answer → /quit
// This proves the shipped program works end to end, not just the library stack.
//
// Run with: node test/demo.js
import { spawn } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { startMockServer } from "./mock-server.js"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const mock = await startMockServer({ port: 0 })
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "mini-opencode-demo-"))

process.stdout.write(`mock server: ${mock.url}\n\n──── live session begins ────\n\n`)

const child = spawn(
  process.execPath,
  [path.join(root, "src", "cli.js"), "--server", mock.url, "--model", "sc-tool", "--data-dir", dataDir],
  { cwd: root, stdio: ["pipe", "pipe", "inherit"] },
)

let out = ""
let sentPrompt = false
let answered = false
let quitScheduled = false

child.stdout.on("data", (d) => {
  const text = d.toString()
  out += text
  process.stdout.write(text) // show the live session as it happens

  if (!sentPrompt && out.includes("type /help for commands")) {
    sentPrompt = true
    child.stdin.write("verify the loop works\n")
  }
  if (!answered && out.includes("Allow command?")) {
    answered = true
    child.stdin.write("y\n")
  }
  if (!quitScheduled && out.includes("Loop verified")) {
    quitScheduled = true
    setTimeout(() => child.stdin.write("/quit\n"), 300)
  }
})

const timeout = setTimeout(() => {
  process.stdout.write("\n(demo timeout — killing)\n")
  child.kill()
}, 60_000)

const code = await new Promise((resolve) => child.on("close", resolve))
clearTimeout(timeout)

const ok =
  code === 0 &&
  sentPrompt &&
  answered &&
  out.includes("⚙ skill") &&
  out.includes("⚙ shell") &&
  out.includes("✓ canary-ok") &&
  out.includes("Loop verified")

await mock.close()
fs.rmSync(dataDir, { recursive: true, force: true })
process.stdout.write(`\n──── live session ended (exit ${code}) ────\n\n`)
process.stdout.write(ok ? "DEMO PASS\n" : "DEMO FAIL\n")
process.exit(ok ? 0 : 1)