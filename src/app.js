// Composition root — mirrors how opencode's app layer constructs its services
// (packages/core/src/index.ts wiring): one place that builds the full stack.
// Both clients (src/cli.js for the terminal, src/server.js for the browser UI)
// are built on top of this, exactly like opencode's TUI/web clients talk to
// the same server-side services.
import path from "node:path"

import { Bus } from "./bus.js"
import { SessionStore } from "./store.js"
import { SessionInbox } from "./inbox.js"
import { PermissionGate } from "./permission.js"
import { discoverSkills } from "./skills.js"
import { make as makeSystemPrompt } from "./system-prompt.js"
import { createInstructions } from "./instructions.js"
import { buildTools } from "./tools/index.js"
import { OpenAIProvider } from "./provider/openai.js"
import { SessionExecution } from "./session/execution.js"

export function createApp(options) {
  const {
    cwd = process.cwd(),
    dataDir,
    baseURL = "http://localhost:11434/v1",
    apiKey = "ollama",
    model = "gpt-4o-mini",
    maxTokens,
    contextWindow,
    maxTokensField,
    streamUsage,
    parallelToolCalls,
    temperature,
    topP,
    reasoningEffort,
    replayReasoning = true,
    claudeFallback = true,
    home,
    ask, // (question: string) => Promise<"yes" | "no" | "always">
    agent = {},
    sessionTools,
    retryBaseMs,
    compactionThreshold,
  } = options

  const store = new SessionStore(dataDir ?? path.join(cwd, ".mini-opencode", "sessions"))
  // The inbox is durable next to the session logs: pending prompts survive a restart.
  const inbox = new SessionInbox({ dir: path.join(path.dirname(store.file("x")), "inbox") })
  const bus = new Bus()
  const skills = discoverSkills({ cwd, home })
  const registeredTools = buildTools({ cwd, skills })
  const tools = Array.isArray(agent.tools)
    ? registeredTools.filter((tool) => agent.tools.includes(tool.name))
    : registeredTools
  // Baseline prompt (upstream system.txt with tool guidance) + instruction sources
  // (skills catalog, AGENTS.md/CLAUDE.md discovery) loaded fresh at each step boundary.
  const systemPrompt = makeSystemPrompt(tools.map((t) => t.name), { agentSystem: agent.system })
  const instructions = createInstructions({ cwd, skills, claudeFallback, ...(home !== undefined ? { home } : {}) })
  const provider = new OpenAIProvider({
    baseURL, apiKey, model, maxTokens, maxTokensField, streamUsage,
    parallelToolCalls, temperature, topP, reasoningEffort,
  })
  const permission = new PermissionGate({ ask: ask ?? (async () => "no") })
  const execution = new SessionExecution({
    store,
    bus,
    inbox,
    provider,
    tools,
    sessionTools,
    skills,
    permission,
    systemPrompt,
    instructions,
    replayReasoning,
    agent,
    cwd,
    retryBaseMs,
    contextWindow,
    compactionThreshold,
  })

  return {
    store,
    bus,
    inbox,
    provider,
    tools,
    permission,
    execution,
    skills,
    systemPrompt,
    instructions,
    cwd,
    baseURL,
    model,
  }
}
