// Mirrors opencode skill discovery (packages/core/src/skill/discovery.ts +
// config/plugin/skill-scan.ts + skill-file.ts): skills live in
//   <project>/.opencode/skill/<name>/SKILL.md   (project skills)
//   <user config>/.opencode/skill/<name>/SKILL.md (global skills, ~/.opencode on Windows)
// SKILL.md has YAML frontmatter (name, description) and a markdown body. The system prompt
// lists name+description only; the model loads the body with the `skill` tool on demand
// (progressive disclosure, exactly like opencode).
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const MANIFEST = "SKILL.md"

export function discoverSkills({ cwd, home = os.homedir() }) {
  const roots = [
    path.join(cwd, ".opencode", "skill"),
    path.join(home, ".opencode", "skill"),
  ]
  const skills = new Map() // name -> { name, description, body, path }
  for (const root of roots) {
    if (!fs.existsSync(root)) continue
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const manifest = path.join(root, entry.name, MANIFEST)
      if (!fs.existsSync(manifest)) continue
      const parsed = parseSkillFile(manifest, entry.name)
      if (parsed && !skills.has(parsed.name)) skills.set(parsed.name, parsed)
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
    name: frontmatter.name || fallbackName,
    description: frontmatter.description,
    body: match[2].trim(),
    path: file,
  }
}

/** The "## Skills" section of the system prompt: names + descriptions only. */
export function skillsSection(skills) {
  if (skills.length === 0) return ""
  const lines = skills.map((s) => `- ${s.name}: ${s.description} (load with the skill tool)`)
  return [
    "## Skills",
    "",
    "Available skills. When a task matches a skill, load it with the skill tool before",
    "acting, and follow its instructions:",
    "",
    ...lines,
  ].join("\n")
}
