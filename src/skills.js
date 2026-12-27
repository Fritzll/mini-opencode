// Mirrors opencode skill discovery (packages/core/src/skill/discovery.ts +
// config/plugin/skill-scan.ts + skill-file.ts): skills live in
//   <project>/.opencode/skill/<name>/SKILL.md   (project skills)
//   <user config>/.opencode/skill/<name>/SKILL.md (global skills, ~/.opencode on Windows)
// SKILL.md has YAML frontmatter (name, description) and a markdown body. The system prompt
// lists names and descriptions. Direct mentions and the skill tool load the same body.
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const MANIFEST = "SKILL.md"
const IGNORED_SKILL_FILES = new Set([MANIFEST, "node_modules", ".git", ".venv", "venv", "__pycache__"])

export function discoverSkills({ cwd, home = os.homedir() }) {
  const roots = [
    path.resolve(cwd, ".opencode", "skill"),
    path.resolve(home, ".opencode", "skill"),
  ]
  const skills = new Map()
  for (const root of roots) {
    if (!fs.existsSync(root)) continue
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const manifest = path.join(root, entry.name, MANIFEST)
      if (!fs.existsSync(manifest)) continue
      const parsed = parseSkillFile(manifest, entry.name)
      if (parsed && !skills.has(parsed.id)) skills.set(parsed.id, parsed)
    }
  }
  return [...skills.values()]
}

/** Parses frontmatter + body. Minimal YAML subset (key: value lines), like opencode's schema decode. */
export function parseSkillFile(file, fallbackName) {
  const text = fs.readFileSync(file, "utf8")
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text)
  if (!match) return null // no frontmatter: skipped, mirroring "Skipped: frontmatter"
  const frontmatter = {}
  for (const line of match[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line.trim())
    if (kv) frontmatter[kv[1]] = kv[2].replace(/^["']|["']$/g, "")
  }
  if (!frontmatter.name || !frontmatter.description) return null
  return {
    id: fallbackName,
    name: frontmatter.name || fallbackName,
    description: frontmatter.description,
    ...(frontmatter.autoinvoke === "false" ? { autoinvoke: false } : {}),
    body: match[2].trim(),
    path: file,
  }
}

/** OpenCode's initial skill guidance from packages/core/src/skill/instructions.ts. */
export function skillsSection(skills) {
  const available = skills.filter((skill) => skill.description !== undefined && skill.autoinvoke !== false)
  if (available.length === 0) return ""
  const entries = available.sort((a, b) => skillID(a).localeCompare(skillID(b))).flatMap((skill) => [
    "  <skill>",
    `    <id>${skillID(skill)}</id>`,
    `    <name>${skill.name}</name>`,
    `    <description>${skill.description}</description>`,
    "  </skill>",
  ])
  return [
    "Skills provide specialized instructions and workflows for specific tasks.",
    "Use the skill tool to load a skill when a task matches its description.",
    "The user may also invoke a skill directly. When that happens, its instructions appear in the conversation as a <skill_content> block, the same shape the skill tool returns. A skill that is already present this way does not need to be invoked again.",
    "<available_skills>",
    ...entries,
    "</available_skills>",
  ].join("\n")
}

export const skillID = (skill) => skill.id ?? skill.name

export class SkillNotFoundError extends Error {
  constructor(id) {
    super(`Skill not found: ${id}`)
    this.name = "SkillNotFoundError"
    this.skill = id
  }
}

/** Snapshot requested skills before the prompt is written to the durable inbox. */
export function materializePromptSkills(skills, text, requested = []) {
  if (requested.length === 0 && !text.includes("@")) return []
  const known = new Map(skills.map((skill) => [skillID(skill), skill]))
  const selected = [...requested]
  const attached = new Set(requested.map(({ id }) => id))
  const taken = requested.flatMap(({ mention }) => mention ? [mention] : [])

  // Match OpenCode's typed skill mentions, keeping prose punctuation and the original prompt intact.
  for (const match of text.matchAll(/(?<=^|\s)@(\S+)/g)) {
    const token = match[1]
    const id = known.has(token) ? token : token.replace(/[.,;:!?)\]}'"]+$/u, "")
    if (!known.has(id) || attached.has(id)) continue
    const start = match.index
    const end = start + id.length + 1
    if (taken.some((mention) => start < mention.end && end > mention.start)) continue
    attached.add(id)
    selected.push({ id, mention: { start, end, text: `@${id}` } })
  }

  const prepared = new Set()
  return selected.map(({ id, mention }) => {
    const skill = known.get(id)
    if (!skill) throw new SkillNotFoundError(id)
    const attachment = { id, name: skill.name, ...(mention ? { mention } : {}) }
    if (prepared.has(id)) return attachment
    prepared.add(id)
    return { ...attachment, text: renderSkill(skill) }
  })
}

export function renderSkill(skill) {
  const directory = skill.path && path.dirname(skill.path)
  const files = directory ? sampleFiles(directory, 10) : []
  const body = skill.path ? (parseSkillFile(skill.path, skillID(skill))?.body ?? skill.body) : skill.body
  return [
    `<skill_content name="${skill.name}">`,
    `# Skill: ${skill.name}`,
    "",
    body.trim(),
    "",
    ...(directory ? [
      `Base directory for this skill: ${directory}`,
      "Relative paths in this skill (e.g., scripts/, reference/) are relative to this base directory.",
      "Note: file list is sampled.",
      "",
    ] : []),
    "<skill_files>",
    ...files.map((file) => `<file>${file}</file>`),
    "</skill_files>",
    "</skill_content>",
  ].join("\n")
}

function sampleFiles(directory, limit) {
  const files = []
  const entries = fs.readdirSync(directory, { withFileTypes: true })
    .filter((entry) => !IGNORED_SKILL_FILES.has(entry.name) && (entry.isDirectory() || entry.isFile()))
    .map((entry) => ({ entry, key: entry.name + (entry.isDirectory() ? path.sep : "") }))
    .sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
  for (const { entry } of entries) {
    if (files.length >= limit) break
    const target = path.join(directory, entry.name)
    if (entry.isDirectory()) {
      files.push(...sampleFiles(target, limit - files.length))
    } else {
      files.push(target)
    }
  }
  return files
}
