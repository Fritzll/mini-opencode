// Mirrors opencode's tool registry (packages/core/src/tool.ts + tool implementations):
// each tool has a name, description, JSON-schema parameters, a permission level
// ("allow" = read-only runs silently, "ask" = a human approves) and an execute function.
// Tool errors settle as results the model can see (Tool.Error); permission declines
// throw PermissionDeclined which stops the turn (see permission.js / runner/step.js).
import fs from "node:fs"
import path from "node:path"
import { spawn } from "node:child_process"
import { createInterface } from "node:readline"

const MAX_OUTPUT = 50_000 // truncate oversized tool output, mirroring ToolOutput.truncate
const MAX_DIRECTORY_ENTRIES = 2_000
const SEARCH_LIMIT = 100

export function buildTools({ cwd, skills }) {
  const skillByName = new Map(skills.map((s) => [s.name, s]))

  const tools = [
    {
      name: "shell",
      description:
        "Execute a shell command and return its output. Quote file paths containing spaces or special characters. Prefer dedicated read, glob, and grep tools. Commands still running after their timeout are stopped.",
      permission: "ask",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string", minLength: 1, description: "Shell command string to execute" },
          workdir: {
            type: "string",
            description:
              "Working directory to execute the command in. Defaults to the current working directory. When possible, avoid changing directories in the command and set the working directory here instead.",
          },
          timeout: {
            type: "integer",
            minimum: 1,
            description:
              "Optional timeout in milliseconds. The foreground wait defaults to 120000 and is capped at 600000 (10 minutes).",
          },
        },
        required: ["command"],
      },
      async execute(args, { signal, cwd }) {
        const workdir = args.workdir ? resolveSafe(args.workdir, cwd) : cwd
        const shell = process.platform === "win32" ? "pwsh" : "sh"
        const shellArgs = process.platform === "win32" ? ["-NoProfile", "-Command", args.command] : ["-c", args.command]
        const timeout = Math.min(args.timeout ?? 120_000, 600_000)
        const result = await runProcess(shell, shellArgs, workdir, { signal, timeout })
        return result
      },
    },
    {
      name: "read",
      description: "Read a file or directory. Returns numbered lines for text files and one name per line for directories. Use offset and limit to read in pages.",
      permission: "allow",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", minLength: 1, description: "File or directory path, relative to the working directory or absolute" },
          offset: { type: "integer", description: "1-based line or directory entry, or a negative offset for the last lines of a file" },
          limit: { type: "integer", minimum: 1, description: "Maximum number of lines or directory entries to read" },
        },
        required: ["path"],
      },
      async execute(args, { cwd }) {
        const file = resolveSafe(args.path, cwd)
        const stat = fs.statSync(file, { throwIfNoEntry: false })
        if (!stat) throw new ToolError(`File not found: ${args.path}`)
        if (stat.isDirectory()) return readDirectory(file, args)
        const text = fs.readFileSync(file, "utf8")
        const all = text.split(/\r?\n/)
        if (all.at(-1) === "") all.pop()
        const requestedOffset = args.offset ?? 1
        const offset = Math.max(1, requestedOffset < 0 ? all.length + requestedOffset + 1 : requestedOffset)
        const limit = Math.min(args.limit ?? MAX_DIRECTORY_ENTRIES, MAX_DIRECTORY_ENTRIES)
        const slice = all.slice(offset - 1, offset - 1 + limit)
        const numbered = slice.map((line, i) => `${offset + i}: ${line}`).join("\n")
        const more = offset - 1 + limit < all.length ? `\n(${all.length - (offset - 1 + limit)} more lines)` : ""
        return truncate(numbered + more)
      },
    },
    {
      name: "glob",
      description: "Find files by glob pattern. Use patterns like **/*.js and read the matching paths to inspect their contents.",
      permission: "allow",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string", minLength: 1, description: "Glob pattern to match against file paths" },
          path: { type: "string", minLength: 1, description: "Directory to search. Defaults to the working directory" },
          hidden: { type: "boolean", description: "Include hidden files and directories" },
          limit: { type: "integer", minimum: 1, description: "Maximum number of paths to return, default 100" },
        },
        required: ["pattern"],
      },
      async execute(args, { cwd, signal }) {
        const directory = resolveSafe(args.path ?? ".", cwd)
        if (!fs.statSync(directory, { throwIfNoEntry: false })?.isDirectory()) {
          throw new ToolError(`Directory not found: ${args.path ?? "."}`)
        }
        const flags = ["--files", `--glob=${args.pattern}`]
        if (args.hidden) flags.push("--hidden")
        else flags.push("--glob=!**/.*")
        const { results, truncated } = await runSearch(flags, ["."], directory, signal, args.limit, (line) => path.resolve(directory, line))
        if (results.length === 0) return "No files found"
        if (truncated) results.push(`(Results limited to ${results.length} files. Use a narrower path or pattern.)`)
        return truncate(results.join("\n"))
      },
    },
    {
      name: "grep",
      description: "Search file contents by regular expression or literal text. Returns matching paths and line numbers.",
      permission: "allow",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string", minLength: 1, description: "Search pattern in ripgrep regex syntax, or literal text when literal is true" },
          path: { type: "string", minLength: 1, description: "File or directory to search. Defaults to the working directory" },
          include: { type: "string", minLength: 1, description: "Glob filter for files, such as *.js" },
          literal: { type: "boolean", description: "Match the search pattern as literal text" },
          caseSensitive: { type: "boolean", description: "Match case exactly, default true" },
          limit: { type: "integer", minimum: 1, description: "Maximum number of matching lines to return, default 100" },
        },
        required: ["pattern"],
      },
      async execute(args, { cwd, signal }) {
        const target = resolveSafe(args.path ?? ".", cwd)
        const stat = fs.statSync(target, { throwIfNoEntry: false })
        if (!stat) throw new ToolError(`Path not found: ${args.path ?? "."}`)
        const directory = stat.isDirectory() ? target : path.dirname(target)
        const flags = ["--json", "--hidden", "--no-messages"]
        if (args.include) flags.push(`--glob=${args.include}`)
        if (args.literal) flags.push("--fixed-strings")
        if (args.caseSensitive === false) flags.push("--ignore-case")
        const searchPath = stat.isDirectory() ? "." : target
        const { results, truncated } = await runSearch(flags, [args.pattern, searchPath], directory, signal, args.limit, (line) => {
          const event = JSON.parse(line)
          if (event.type !== "match") return undefined
          const { path: matchPath, line_number, lines } = event.data
          return {
            path: path.resolve(directory, decodeSearchText(matchPath)),
            line: line_number,
            text: decodeSearchText(lines).replace(/\r?\n$/, "").slice(0, 2_000),
          }
        })
        if (results.length === 0) return "No matches found"
        const output = [`Found ${results.length} match${results.length === 1 ? "" : "es"}`]
        let previousPath
        for (const match of results) {
          if (match.path !== previousPath) output.push(`\n${match.path}:`)
          output.push(`  Line ${match.line}: ${match.text}`)
          previousPath = match.path
        }
        if (truncated) output.push(`\n(Results limited to ${results.length} matches. Use a narrower path or pattern.)`)
        return truncate(output.join("\n"))
      },
    },
    {
      name: "write",
      description: "Create or overwrite a file in the workspace. Parent directories are created automatically.",
      permission: "ask",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", minLength: 1, description: "File path, relative to the working directory or absolute" },
          content: { type: "string", description: "Full file content" },
        },
        required: ["path", "content"],
      },
      async execute(args, { cwd }) {
        const file = resolveSafe(args.path, cwd)
        fs.mkdirSync(path.dirname(file), { recursive: true })
        fs.writeFileSync(file, args.content, "utf8")
        return `Wrote ${args.content.length} characters to ${args.path}`
      },
    },
    {
      name: "edit",
      description:
        "Edit a file by replacing an exact string match. The oldString must appear exactly once unless replaceAll is true.",
      permission: "ask",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", minLength: 1, description: "File path" },
          oldString: { type: "string", minLength: 1, description: "Exact text to replace" },
          newString: { type: "string", description: "Replacement text" },
          replaceAll: { type: "boolean", description: "Replace every occurrence" },
        },
        required: ["path", "oldString", "newString"],
      },
      async execute(args, { cwd }) {
        const file = resolveSafe(args.path, cwd)
        if (!fs.existsSync(file)) throw new ToolError(`File not found: ${args.path}`)
        const text = fs.readFileSync(file, "utf8")
        if (!args.oldString) throw new ToolError("oldString must be non-empty")
        const lineEnding = text.match(/\r?\n/)?.[0]
        const oldString = text.includes(args.oldString) || !lineEnding
          ? args.oldString
          : args.oldString.replace(/\r?\n/g, lineEnding)
        const newString = lineEnding ? args.newString.replace(/\r?\n/g, lineEnding) : args.newString
        if (oldString === newString) throw new ToolError("oldString and newString must differ")
        const parts = text.split(oldString)
        const count = parts.length - 1
        if (count === 0) throw new ToolError(`oldString not found in ${args.path}`)
        if (count > 1 && !args.replaceAll) {
          throw new ToolError(`oldString appears ${count} times in ${args.path}; add more context or set replaceAll`)
        }
        const next = args.replaceAll ? parts.join(newString) : text.replace(oldString, () => newString)
        fs.writeFileSync(file, next, "utf8")
        return `Edited ${args.path} (${args.replaceAll ? count : 1} replacement${count > 1 && args.replaceAll ? "s" : ""})`
      },
    },
    {
      name: "ls",
      description: "List directory entries (names only, one per line).",
      permission: "allow",
      parameters: {
        type: "object",
        properties: { path: { type: "string", minLength: 1, description: "Directory path (default: working directory)" } },
      },
      async execute(args, { cwd }) {
        const dir = resolveSafe(args.path ?? ".", cwd)
        if (!fs.existsSync(dir)) throw new ToolError(`Directory not found: ${args.path ?? "."}`)
        const entries = fs.readdirSync(dir, { withFileTypes: true })
        return truncate(entries.map((e) => (e.isDirectory() ? e.name + "/" : e.name)).join("\n"))
      },
    },
    {
      name: "skill",
      description:
        "Load a specialized skill's instructions and resources into the current conversation when the task at hand matches its description. The skill ID must match an available skill or a skill explicitly referenced by the user.",
      permission: "allow",
      parameters: {
        type: "object",
        properties: {
          id: { type: "string", minLength: 1, description: "The ID of an available skill or a skill explicitly referenced by the user" },
        },
        required: ["id"],
      },
      async execute(args) {
        // `name` is accepted as a legacy alias so calls learned from older history still resolve.
        const id = args.id ?? args.name
        const skill = skillByName.get(id)
        if (!skill) throw new ToolError(`Unable to load skill ${id}. Available: ${[...skillByName.keys()].join(", ") || "(none)"}`)
        return truncate(`# ${skill.name}\n\n${skill.body}`)
      },
    },
  ]

  return tools
}

export class ToolError extends Error {
  constructor(message) {
    super(message)
    this.name = "ToolError"
  }
}

/** Validate model arguments before asking for permission or executing a tool. */
export function parseToolArguments(tool, call) {
  let args
  try {
    args = JSON.parse(call.arguments || "{}")
  } catch {
    throw new ToolError("Could not parse tool arguments as JSON")
  }
  if (args === null || typeof args !== "object" || Array.isArray(args)) {
    throw new ToolError("Tool arguments must be a JSON object")
  }
  if (tool.name === "skill" && !Object.hasOwn(args, "id") && Object.hasOwn(args, "name")) args.id = args.name
  if (call.name === "bash" && !Object.hasOwn(args, "workdir") && Object.hasOwn(args, "cwd")) args.workdir = args.cwd
  for (const key of tool.parameters?.required ?? []) {
    if (!Object.hasOwn(args, key)) throw new ToolError(`Missing required tool argument "${key}"`)
  }
  for (const [key, field] of Object.entries(tool.parameters?.properties ?? {})) {
    if (!Object.hasOwn(args, key)) continue
    const value = args[key]
    const valid = field.type === "integer" ? Number.isSafeInteger(value) : typeof value === field.type
    if (!valid) throw new ToolError(`Tool argument "${key}" must be of type ${field.type}`)
    if (field.minLength !== undefined && value.length < field.minLength) {
      throw new ToolError(`Tool argument "${key}" must be non-empty`)
    }
    if (field.minimum !== undefined && value < field.minimum) {
      throw new ToolError(`Tool argument "${key}" must be at least ${field.minimum}`)
    }
  }
  return args
}

function resolveSafe(p, cwd) {
  // Relative paths resolve against the session's working directory.
  return path.resolve(cwd ?? process.cwd(), p)
}

function readDirectory(directory, { path: requestedPath, offset = 1, limit = MAX_DIRECTORY_ENTRIES }) {
  if (!Number.isSafeInteger(offset) || offset < 0) throw new ToolError("Directory offset must be a non-negative integer")
  if (!Number.isSafeInteger(limit) || limit < 1) throw new ToolError("Directory limit must be a positive integer")
  const start = offset || 1
  const entries = fs.readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() || entry.isFile() || entry.isSymbolicLink())
    .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
  const end = Math.min(entries.length, start - 1 + Math.min(limit, MAX_DIRECTORY_ENTRIES))
  const header = (last) => `Read directory ${requestedPath}, entries ${start}-${last}`
  const nextPage = (next) => `[Output truncated. Continue reading with offset: ${next}]`
  // Reserve space for the header and continuation so the output bound never cuts a filename.
  let remaining = MAX_OUTPUT - header(end).length - nextPage(end + 1).length - 2
  const names = []
  for (const entry of entries.slice(start - 1, end)) {
    const name = entry.isDirectory() ? entry.name + path.sep : entry.name
    if (name.length + 1 > remaining) break
    names.push(name)
    remaining -= name.length + 1
  }
  const next = start + names.length
  const lines = [names.length ? header(next - 1) : `Read directory ${requestedPath}, 0 entries`, ...names]
  if (next <= entries.length) lines.push(nextPage(next))
  return lines.join("\n")
}

async function runSearch(flags, args, cwd, signal, limit = SEARCH_LIMIT, parseLine) {
  signal?.throwIfAborted()
  const child = spawn("rg", ["--no-config", ...flags, "--glob=!**/.git/**", "--", ...args], { cwd, windowsHide: true })
  const exit = new Promise((resolve) => {
    child.once("error", (error) => resolve({ error }))
    child.once("close", (code) => resolve({ code }))
  })
  let stderr = ""
  child.stderr.setEncoding("utf8")
  child.stderr.on("data", (chunk) => {
    if (stderr.length < 1_000) stderr = (stderr + chunk).slice(0, 1_000)
  })
  const onAbort = () => child.kill()
  signal?.addEventListener("abort", onAbort, { once: true })
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  const results = []
  let truncated = false
  let outputLength = 0
  try {
    for await (const line of lines) {
      signal?.throwIfAborted()
      const result = parseLine(line)
      if (result === undefined) continue
      outputLength += typeof result === "string" ? result.length + 1 : result.path.length + result.text.length + 30
      if (results.length === limit || outputLength > MAX_OUTPUT - 200) {
        truncated = true
        child.kill()
        break
      }
      results.push(result)
    }
    const { code, error } = await exit
    signal?.throwIfAborted()
    if (error?.code === "ENOENT") throw new ToolError("File search requires ripgrep (rg) on PATH")
    if (error) throw new ToolError(`Could not start file search: ${error.message}`)
    if (!truncated && code !== 0 && code !== 1) throw new ToolError(`Search failed: ${stderr.trim() || `exit code ${code}`}`)
    return { results, truncated }
  } finally {
    lines.close()
    child.kill()
    signal?.removeEventListener("abort", onAbort)
  }
}

function decodeSearchText(value) {
  return value.text ?? Buffer.from(value.bytes, "base64").toString("utf8")
}

function runProcess(cmd, args, cwd, { signal, timeout }) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted()
    const child = spawn(cmd, args, { cwd, windowsHide: true })
    let out = ""
    let timedOut = false
    let fellBack = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill()
    }, timeout)
    const onAbort = () => child.kill()
    signal?.addEventListener("abort", onAbort, { once: true })
    child.stdout.on("data", (d) => (out += d))
    child.stderr.on("data", (d) => (out += d))
    child.on("error", (err) => {
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
      // Windows: fall back to PowerShell 5.1 when pwsh (7+) is not installed.
      if (err.code === "ENOENT" && cmd === "pwsh" && !fellBack) {
        fellBack = true
        return resolve(runProcess("powershell", ["-NoProfile", "-Command", args[args.length - 1]], cwd, { signal, timeout }))
      }
      reject(new ToolError(`Failed to start ${cmd}: ${err.message}`))
    })
    child.on("close", (code) => {
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
      if (signal?.aborted) return resolve("Command aborted by user")
      if (timedOut) return resolve(truncate(`Command timed out after ${timeout}ms\n${out}`))
      const text = out.trim() || `(exit code ${code}, no output)`
      resolve(truncate(code === 0 ? text : `exit code ${code}\n${text}`))
    })
  })
}

function truncate(text) {
  if (text.length <= MAX_OUTPUT) return text
  return text.slice(0, MAX_OUTPUT) + `\n…(${text.length - MAX_OUTPUT} characters truncated)`
}

/** Converts the registry into OpenAI-compatible tool schemas for the provider request. */
export function toolSchemas(tools) {
  return tools.map((t) => ({
    type: "function",
    function: { name: t.name, description: t.description, parameters: t.parameters },
  }))
}
