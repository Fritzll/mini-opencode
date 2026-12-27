// Mirrors packages/core/src/session/system-prompt.ts + runner/prompt/system.txt.
// The baseline text is upstream's, placeholder and all; render() performs the same
// tool-name-driven substitution into ${OPENCODE_TOOL_GUIDANCE}. An agent's configured
// system prompt overrides the baseline entirely (model-request.ts: agent.system ?? make()).
// The skills catalog and AGENTS.md/CLAUDE.md discovery are separate instruction sources
// (src/instructions.js) joined after this baseline — they are NOT part of it.

import { readFileSync } from "node:fs"

const PROMPT = readFileSync(new URL("./system-prompt.txt", import.meta.url), "utf8").replace(/\r\n/g, "\n")

export function make(toolNames, { agentSystem } = {}) {
  // An agent with its own system prompt replaces the baseline (upstream model-request.ts).
  if (agentSystem) return agentSystem
  return render(PROMPT, toolNames)
}

export function render(prompt, tools) {
  const instructions = []
  if (tools.includes("shell")) {
    instructions.push(
      "- Prefer dedicated tools over shell commands; fall back to the shell when a tool cannot do what you need.",
      "- Do not chain shell commands with separators like `echo \"====\";` or `printf '---'`; the output becomes noisy in a way that makes the user's side of the conversation worse.",
    )
  }
  if (tools.includes("write")) {
    instructions.push("- Use the write tool to create files or completely replace their content. Prefer using the edit tool for targeted changes.")
  }
  if (tools.includes("edit")) {
    instructions.push(
      "- Use the edit tool for targeted changes to existing text files. It replaces the exact text in `oldString` with `newString`, and the values must differ. By default, `oldString` must occur exactly once. If it occurs multiple times, include more surrounding context to make it unique or set `replaceAll` to true to replace every occurrence.",
    )
  }
  return prompt.replace("${OPENCODE_TOOL_GUIDANCE}", instructions.join("\n"))
}
