// Mirrors the permission gate in front of every tool call (packages/core tool permission
// system + Permission.DeclinedError in runner/step.ts). Tools declare "allow" (read-only,
// run silently) or "ask" (a human must approve). A declined call surfaces to the step as a
// user interaction, which stops the turn — the model cannot approve itself.
export class PermissionDeclined extends Error {
  constructor(message) {
    super(message)
    this.name = "PermissionDeclined"
    this.user = true // classifies as a user interaction in step.ts, like opencode's Permission.DeclinedError
  }
}

export class PermissionGate {
  #ask // (question, { sessionID, signal }) => Promise<"yes" | "no" | "always">
  #always = new Set() // tool names approved for the rest of the session

  constructor({ ask }) {
    this.#ask = ask
  }

  /** Returns undefined when allowed, or throws PermissionDeclined when the human said no. */
  async check(tool, args, context = {}) {
    const { signal } = context
    signal?.throwIfAborted()
    if (tool.permission === "allow") return
    if (this.#always.has(tool.name)) return
    const question = describe(tool, args)
    const answer = await askUntilAborted(() => this.#ask(question, { ...context, external: Boolean(tool.mcp) }), signal)
    signal?.throwIfAborted()
    if (answer === "always") this.#always.add(tool.name)
    if (answer !== "yes" && answer !== "always") {
      throw new PermissionDeclined("The user declined this tool call")
    }
  }
}

async function askUntilAborted(ask, signal) {
  if (!signal) return ask()
  let onAbort
  const aborted = new Promise((_, reject) => {
    onAbort = () => reject(signal.reason)
    signal.addEventListener("abort", onAbort, { once: true })
  })
  try {
    const answer = Promise.resolve().then(() => {
      signal.throwIfAborted()
      return ask()
    })
    return await Promise.race([answer, aborted])
  } finally {
    signal.removeEventListener("abort", onAbort)
  }
}

function describe(tool, args) {
  if (tool.mcp) return `Allow MCP server ${tool.mcp.server} to run ${tool.mcp.tool}?\n${JSON.stringify(args, null, 2)}`
  switch (tool.name) {
    case "shell":
      return `Allow command?\n  ${args.command}\n  (cwd: ${args.workdir ?? "."})`
    case "write":
      return `Allow writing ${args.path}?\n  ${preview(args.content)}`
    case "edit":
      return `Allow editing ${args.path}?`
    default:
      return `Allow ${tool.name}?`
  }
}

function preview(text, lines = 3) {
  const shown = String(text ?? "").split("\n").slice(0, lines).join("\n")
  return shown.length > 200 ? shown.slice(0, 200) + "…" : shown
}
