// Mirrors opencode's tool registry (packages/core/src/tool.ts + tool implementations):
// each tool has a name, description, JSON-schema parameters, a permission level
// ("allow" = read-only runs silently, "ask" = a human approves) and an execute function.
// Tool errors settle as results the model can see (Tool.Error); permission declines
// throw PermissionDeclined which stops the turn (see permission.js / runner/step.js).
import fs from "node:fs"
import path from "node:path"
import { spawn } from "node:child_process"
import { createInterface } from "node:readline"
import { renderSkill, skillID } from "../skills.js"
import { findOccurrences, matchView, missHint } from "./edit-text.js"

// Model-facing wording follows packages/core/src/tool/plugin in OpenCode e8252515bc.

const MAX_OUTPUT = 50_000 // truncate oversized tool output, mirroring ToolOutput.truncate
const MAX_DIRECTORY_ENTRIES = 2_000
const SEARCH_LIMIT = 100

export function buildTools({ cwd, skills }) {
  const skillByID = new Map(skills.map((skill) => [skillID(skill), skill]))

  const tools = [
    {
      name: "shell",
      description:
        "Execute a shell command and return its output. Quote file paths containing spaces or special characters. Prefer dedicated tools over shell commands when possible. Rely on automatic truncation unless filtering the output is more useful. Commands still running after their timeout are stopped.",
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
      description: [
        "Read the contents of a file or directory. Supports text files.",
        "Each text line is prefixed by its 1-based line number as <line>: <content>. The prefix is for reference and is not part of the file content. Directory entries are returned one per line.",
        "Use offset and limit to read large files or directories in sections. Prefer one larger read over many small slices, and use grep to find specific content in large files.",
      ].join(" "),
      permission: "allow",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", minLength: 1, description: "File or directory to read" },
          offset: { type: "integer", description: "The line or directory entry to start reading from (1-based)" },
          limit: { type: "integer", minimum: 1, description: "The maximum number of lines or directory entries to read (defaults to and capped at 2000)" },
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
        const next = offset + slice.length
        const output = [
          slice.length ? `Read file ${args.path}, lines ${offset}-${next - 1}` : `Read file ${args.path}, 0 lines`,
          ...slice.map((line, i) => `${offset + i}: ${line}`),
        ]
        if (next <= all.length) output.push(`[Output truncated. Continue reading with offset: ${next}]`)
        return truncate(output.join("\n"))
      },
    },
    {
      name: "glob",
      description: 'Search file paths using a glob pattern (examples: "**/*.ts", "src/**/*.tsx").',
      permission: "allow",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string", minLength: 1, description: "Glob pattern to match files against" },
          path: { type: "string", minLength: 1, description: "Directory to search. Defaults to the current working directory." },
          hidden: { type: "boolean", description: "Include hidden files and directories (default: false)." },
          limit: { type: "integer", minimum: 1, description: `Maximum number of matching files to return (default: ${SEARCH_LIMIT})` },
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
        if (truncated) results.push("", searchTruncation(results.length))
        return truncate(results.join("\n"))
      },
    },
    {
      name: "grep",
      description: "Search file contents using ripgrep's regular expression syntax or literal text matching. Use it to locate specific code, symbols, or text patterns, and narrow searches with `path` or `include`. Returns matching file paths, line numbers, and line previews.",
      permission: "allow",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string", minLength: 1, description: "Regular expression or literal text to match in file contents." },
          path: { type: "string", minLength: 1, description: "File or directory to search. Defaults to the current working directory." },
          include: { type: "string", minLength: 1, description: 'Glob pattern to filter files (for example, "*.js" or "*.{ts,tsx}")' },
          literal: { type: "boolean", description: "Treat `pattern` as exact text instead of a regular expression (default: false). When true, alternation (`|`) and other regex operators are matched literally; omit `literal` for regex searches." },
          caseSensitive: { type: "boolean", description: "Use case-sensitive matching (default: true)." },
          limit: { type: "integer", minimum: 1, description: `Maximum number of matching lines to return (default: ${SEARCH_LIMIT})` },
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
        const output = [`Found ${results.length} matches`]
        let previousPath
        for (const match of results) {
          if (match.path !== previousPath) output.push(`\n${match.path}:`)
          output.push(`  Line ${match.line}: ${match.text}`)
          previousPath = match.path
        }
        if (truncated) output.push("", searchTruncation(results.length))
        return truncate(output.join("\n"))
      },
    },
    {
      name: "write",
      description: "Writes a file to the local filesystem, overwriting if one exists.\n\nMissing parent directories are created automatically.\n\nUse this tool to create new files or overwrite existing files. For partial changes, use the edit tool instead.",
      permission: "ask",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", minLength: 1, description: "Path to the file to write to" },
          content: { type: "string", description: "Content to write to the file" },
        },
        required: ["path", "content"],
      },
      async execute(args, { cwd }) {
        const file = resolveSafe(args.path, cwd)
        const existed = fs.existsSync(file)
        fs.mkdirSync(path.dirname(file), { recursive: true })
        fs.writeFileSync(file, args.content, "utf8")
        return `${existed ? "Wrote" : "Created"} file successfully: ${file}`
      },
    },
    {
      name: "edit",
      description:
        "Edit the contents of a file by finding and replacing exact text. When editing text from Read output, preserve the exact indentation (tabs or spaces) and omit the line-number prefix, such as `1: `. Never include the prefix in oldString or newString. Write line breaks as \\n; the file's existing CRLF or LF line endings are matched and preserved. To change line endings themselves, make oldString and newString differ only in \\r; that edit applies to the exact bytes. If there is no exact match, the edit retries while ignoring typographic quote, dash, and space variants, then trailing whitespace on each line. The edit fails if oldString is not found. By default, oldString must identify a UNIQUE location. Multiple matches FAIL unless replaceAll is true. Add more surrounding context to disambiguate, or set replaceAll to true to replace every occurrence. Use replaceAll when the change should apply to every occurrence, such as renaming a variable.",
      permission: "ask",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", minLength: 1, description: "File to edit" },
          oldString: { type: "string", minLength: 1, description: "Exact text to find and replace" },
          newString: { type: "string", description: "Text to replace oldString with (must differ from oldString)" },
          replaceAll: { type: "boolean", description: "Whether to replace every occurrence of oldString. When false, oldString must match exactly once. Defaults to false." },
        },
        required: ["path", "oldString", "newString"],
      },
      async execute(args, { cwd }) {
        const file = resolveSafe(args.path, cwd)
        if (!fs.existsSync(file)) throw new ToolError(`File not found: ${args.path}`)
        if (!args.oldString) throw new ToolError("oldString must not be empty. Use write to create or overwrite a file.")
        if (args.oldString === args.newString) throw new ToolError("No changes to apply: oldString and newString are identical.")
        const text = fs.readFileSync(file, "utf8")
        const endingsOnly = args.oldString.replaceAll("\r", "") === args.newString.replaceAll("\r", "")
        const { matches, replace } = endingsOnly
          ? { matches: findOccurrences(text, args.oldString), replace: () => args.newString }
          : matchView(text, args.oldString, args.newString)
        const count = matches.length
        if (count === 0) {
          const hint = missHint(text, args.oldString, args.newString)
          throw new ToolError(`Could not find oldString in ${args.path}. It must match exactly, including whitespace and indentation.${hint ? `\n\n${hint}` : ""}`)
        }
        if (count > 1 && !args.replaceAll) {
          throw new ToolError(`Found ${count} matches for oldString, but expected exactly one. Add more surrounding context to make oldString unique, or set replaceAll to true to replace every occurrence.`)
        }
        const next = [
          ...matches.flatMap((match, index) => [text.slice(matches[index - 1]?.end ?? 0, match.start), replace(match)]),
          text.slice(matches.at(-1).end),
        ].join("")
        if (next === text) {
          throw new ToolError(endingsOnly
            ? `No changes to apply: ${args.path} already has those line endings.`
            : `No changes to apply: the edit leaves ${args.path} unchanged. Line endings follow the file; to change them, write \\r explicitly in oldString or newString.`)
        }
        fs.writeFileSync(file, next, "utf8")
        return `Edited ${file} (${count} replacement${count === 1 ? "" : "s"})`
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
      description: "Load a specialized skill's instructions and resources into the current conversation when the task at hand matches its description.\n\nThe skill ID must match an available skill or a skill explicitly referenced by the user.",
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
        const skill = skillByID.get(id) ?? skills.find((entry) => entry.name === id)
        if (!skill) throw new ToolError(`Unable to load skill ${id}`)
        return renderSkill(skill)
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
  // MCP servers validate their own schemas, which can use nested and composed JSON Schema types.
  if (tool.mcp) return args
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

const searchTruncation = (shown) =>
  `(Results are truncated: showing first ${shown} results. Consider using a more specific path or pattern.)`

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
