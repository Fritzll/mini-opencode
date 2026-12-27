// Mirrors the project-instruction pipeline:
//   config/plugin/instruction.ts  — candidate discovery (global + ancestor walk), precedence
//   instruction-discovery.ts      — render(): `Instructions from: <path>\n<content>` joined "\n\n"
//   session/instructions.ts       — MAX_BYTES cap, missing/denied skipped, first-name-wins per dir
//
// Render order (upstream): global files first, then project files nearest-to-farthest.
// Within one directory, AGENTS.md wins over CLAUDE.md (CLAUDE.md stands in when the
// directory has no AGENTS.md). Paths are deduped, so a global file inside the walked
// ancestry is injected once.
//
// Simplifications vs upstream (documented in README):
//   - no file-watch refresh: the runner re-reads at every step boundary instead
//   - load failures are skipped like missing files (upstream tracks an `unavailable`
//     sentinel that blocks prompt initialization)
//   - the "global config directory" is ~/.config/opencode (upstream reads it from config)
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

export const MAX_BYTES = 512 * 1024

export function createInstructions({ cwd, skills = [], claudeFallback = true, globalConfigDir, home = os.homedir() }) {
  const filenames = claudeFallback ? ["AGENTS.md", "CLAUDE.md"] : ["AGENTS.md"]
  const globalDir = globalConfigDir ?? path.join(home, ".config", "opencode")

  /** Fresh read on every call: the runner loads at step boundaries, so an AGENTS.md
   *  edited mid-session reaches the model on the next step. */
  function load() {
    const sources = []
    const skillsText = skillsSection(skills)
    if (skillsText) sources.push(skillsText)
    const files = discover({ cwd, filenames, globalDir, claudeFallback, home })
    const discoveryText = renderFiles(files)
    if (discoveryText) sources.push(discoveryText)
    return sources.join("\n\n")
  }

  return { load }
}

function discover({ cwd, filenames, globalDir, claudeFallback, home }) {
  const files = []
  const seen = new Set()
  const add = (file) => {
    if (file && !seen.has(file.path)) {
      seen.add(file.path)
      files.push(file)
    }
  }

  // Global scope first.
  const globalInstructions = readFile(path.join(globalDir, "AGENTS.md"))
  // ~/.claude/CLAUDE.md stands in for the global AGENTS.md when it is missing.
  add(globalInstructions ?? (claudeFallback ? readFile(path.join(home, ".claude", "CLAUDE.md")) : undefined))

  // Project scope: ancestor walk from cwd up to the project root (git toplevel when
  // inside a repo, cwd itself otherwise), nearest first.
  for (const dir of ancestors(cwd)) {
    for (const name of filenames) {
      const file = readFile(path.join(dir, name))
      if (file) {
        add(file)
        break // first name found in a directory wins; the rest are skipped
      }
    }
  }
  return files
}

function ancestors(start) {
  // Walk from cwd upward to the project root: the nearest ancestor (inclusive) with a
  // .git directory. Outside a repo the walk is cwd itself — a parent AGENTS.md is not
  // picked up (upstream stops the walk at the Location root the same way).
  const resolved = path.resolve(start)
  if (fs.existsSync(path.join(resolved, ".git"))) return [resolved]
  const dirs = [resolved]
  let current = resolved
  while (true) {
    const parent = path.dirname(current)
    if (parent === current) return [resolved] // filesystem root reached without a repo
    current = parent
    dirs.push(current)
    if (fs.existsSync(path.join(current, ".git"))) return dirs // repo toplevel reached (inclusive)
  }
}

function readFile(file) {
  try {
    const stat = fs.statSync(file)
    if (!stat.isFile() || stat.size > MAX_BYTES) return undefined // oversized files are skipped
    return { path: file, content: fs.readFileSync(file, "utf8") }
  } catch {
    return undefined // missing or denied: skipped
  }
}

/** Mirrors InstructionDiscovery.render. */
export function renderFiles(files) {
  return files.map((file) => `Instructions from: ${file.path}\n${file.content}`).join("\n\n")
}

function skillsSection(skills) {
  if (!skills || skills.length === 0) return ""
  const lines = skills.map((s) => `- ${s.name}: ${s.description} (load with the skill tool)`)
  return [
    "## Skills",
    "",
    "Available skills. When a task matches a skill, load it with the skill tool first",
    "and follow its instructions:",
    "",
    ...lines,
  ].join("\n")
}
