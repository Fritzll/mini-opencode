# mini-opencode

A minimal AI chat agent that mirrors the **OpenCode** architecture
(https://github.com/anomalyco/opencode), rebuilt from the cloned source as a
Node.js program. It talks to any OpenAI-compatible server —
Ollama, LM Studio, vLLM, llama.cpp, OpenRouter…

Node 20+ (tested on Node 24). Run `npm ci` from a fresh checkout to install the MCP client.

## Quick start

### Browser UI (recommended)

```powershell
npm run web   # or: node src/server.js
# open http://127.0.0.1:3000
```

Point the web server at your model:

```powershell
node src/server.js -s http://127.0.0.1:8000/v1 -m <model-id> -k <api-key>
```

Use `--max-tokens <n>` and `--reasoning-effort <value>` to set supported model request options.
Set `--context-window <n>` to the model's context size to compact proactively and
reserve room for output. Without it, compaction can still recover from a provider
context-overflow error.
Use `--no-replay-reasoning` to omit previous reasoning from requests.

The UI streams every event live: assistant text as it generates, tool-call
cards (click to expand output, ✓/✗ state), permission prompts with
**Yes / No / Always** buttons, interrupt, compaction, and a status bar with
step count and token usage. Reconnecting restores pending permission prompts for
the current session. During a run, press **Enter** to steer, or **Ctrl+Enter** or
**Queue** to save the draft for a later turn. The composer shows **Stop** while a
turn is running and the draft is empty. **Stop** and **Esc** both interrupt the
active turn and pause pending prompts, including across restarts. **Resume queue**
runs them in order. **Compact** can summarize history while the queue stays paused.

This mirrors opencode's real architecture: the agent stack runs in an HTTP
server (`src/server.js`), and the UI is just a client of it (`web/index.html`
in the browser, `src/cli.js` in the terminal — both talk to the same
services).

#### The streaming effect (ported from the opencode source)

The chat's streaming animation is a port of opencode's real implementations,
not a lookalike:

| Effect | Ported from |
| --- | --- |
| **Causal Adaptive Drip** — leaky-bucket pacing that smooths server delta batches into a steady word flow (init rate `clamp(len/0.08, 90, 420)` B/s, arrival-rate EMA, backlog acceleration, a cursor that integrates the smoothed rate every frame while behind the arrived bytes). The first displayable word is seeded from the first nonempty delta (`initial_stream_seed`), so the row never opens empty. At the end of the 90 ms drain the raw length is committed and the snap hold released (`drip.rs:323` final release) — a trailing bare marker (a lone `1` line, an open fence) can't hold the drain open — and the last words finish inking before the part settles (`Inking` phase, `drip.rs:244-254`) | `packages/desktop/crates/session-view/src/line_reveal/drip.rs` + `…/line_reveal/snap.rs` |
| **Markdown-safe word snapping** — the reveal cursor snaps to whole words and never flashes dangling `**`, backticks, `[label](url`, bare block markers (`- `, `### `, fences) or incomplete table rows | `…/line_reveal/snap.rs` |
| **Word ink fade** — every word the drip releases inks up from 0 on its own clock (`word_fade`, 0.18 s default), so several words are mid-fade at once and the frontier is a gradient rather than a hard edge. Offset-tracked, not text-matched: `mdRender`'s tracked mode wraps every word run in a span carrying its source offset (`data-s`), threaded exactly through recursion (links, bold, code spans, list/table cells, nested quotes via per-line offsets). The DOM rebuilds only when the drip reveals another word — never per frame — and each frame `applyInk` ages the spans inside the active tail from their release timestamps, so partial words and Markdown links can't bypass the fade the way matching rendered words against raw Markdown did | `…/line_reveal.rs` (`presentation` → `has_live_ink`) + `…/session-view/src/experiments.rs` (`word_fade` knob) |
| **Markdown rendering** — assistant text (live and history) renders as Markdown: headings, bold/italic/strike, inline code, fenced code blocks with language labels, nested lists, blockquotes, tables, links/images. Zero-dependency GFM subset (`mdRender` in `web/index.html`); all output escaped — model text is never trusted HTML; unclosed constructs degrade to literal text until closed | opencode's UIs render assistant text as Markdown; this port is dependency-free |
| **"Thinking" heading + running-tool title shimmer** — per-character sweep, phase-shifted 45 ms/char, 1200 ms period, 220 ms crossfade back (`active → fading → inactive` state machine) | `packages/ui/src/typography/text-shimmer/` + `…/session-view/src/working/sweep.rs` |
| **Activity heading** — consecutive tool calls share one expandable summary, even across steps with only a temporary Thinking indicator. Real Thinking, replies, and notices start a new group. Mode priority Edit > Run > Tool > Explore determines the leading clause. Exploration counts distinct read paths as files and lists searches separately, as in "Ran 1 command · Explored 2 files, 1 search". The disclosure lists individual calls and their results. | `…/session-view/src/activity/{rules,label}.rs` + `turns/plan.rs` (`Heading::text`) + `turns/chrome.rs` (trigger face) |
| **Message layout** — assistant replies are a shared, transparent Markdown row across the transcript column (no bubble, no fill); the only rail in the transcript belongs to Thinking: a 1 px line 2 px inside the row, starting at half the border's opacity and brightening to full on hover, text inset 14 px, 8 px below the summary, muted 13 px/20 px at weight 440, collapsing on click — live and saved Thinking share it. User prompts keep their right-aligned bubble | `…/session-view/src/timeline/row_build/turn_text.rs` (reply row) + `packages/desktop/crates/opencode-ui/src/style.rs:369` (rail) |
| **Auto-scroll** — the view eases toward the bottom while streaming. Bottom padding gives new lines room to appear at full height during the scroll. Reduced motion pins immediately. Scrolling up or selecting text pauses following. Returning to the bottom or using the jump button resumes it. A 300 ms settle window continues following after work ends. Boot and New chat remount the machine (as the session view remounts per session in opencode), so a paused view and its jump button never carry across sessions, and the view pins to the bottom on mount. | `packages/ui/src/hooks/auto-scroll-machine.ts` + `create-auto-scroll.tsx` |
| **Reasoning "Thinking" section** — reasoning models' `reasoning_content` stream (llama.cpp / vLLM / Ollama wire format) into a collapsible section per step: shimmer "Thinking" label while it streams, opens on first delta, folds the moment the answer text starts, settles as Markdown; persisted in the session log, rendered folded in history, and replayed to the model on later requests as `reasoning_content` (the generic OpenAI-compatible path in `openai-chat.ts` `lowerAssistantMessage`; opt out with `replayReasoning: false`) | opencode shows model reasoning in a collapsible section; the `reasoning_content` capture + replay follows the OpenAI-compatible convention opencode's provider adapters use |

All constants (rates, clamps, drain time, table-hold pause) are taken verbatim
from the Rust sources; `prefers-reduced-motion` disables the animations, as
the originals do.

### Connect an MCP server

Click **MCP** in the browser header and enter your server's Streamable HTTP URL.
Supply a bearer token if the endpoint requires one. Connected tools appear in the
dialog and are available to the model in that chat. Mini asks for approval before
calling an MCP tool. The connection and token live in server memory until you
disconnect or restart Mini. Connect again in each chat where you want the tools.

### Terminal chat

```powershell
# Ollama (default server http://localhost:11434/v1, model auto-detected)
node src/cli.js

# LM Studio
node src/cli.js -s http://127.0.0.1:1234/v1 -m <model-id>

# Any OpenAI-compatible endpoint
node src/cli.js -s http://my-server:8000/v1 -m my-model -k my-key

# One-shot (non-interactive), tools auto-approved
node src/cli.js -p "summarize this repo" --yes
```

Environment variables work too: `OPENAI_BASE_URL`, `OPENAI_MODEL`, `OPENAI_API_KEY`.

### Interactive commands

| command    | what it does                                        |
|------------|-----------------------------------------------------|
| `/status`  | session, model, steps, token usage                  |
| `/skills`  | list discovered skills                              |
| `/compact` | summarize the history now (frees context)           |
| `/new`     | start a new session                                 |
| `/quit`    | exit                                                |

While the agent is running, **any other text you type is steered into the
running turn** and picked up at the next step boundary (like opencode).
`Ctrl+C` interrupts the turn.

Tools that touch the system (`shell`, `write`, `edit`) ask for permission
(`y` / `n` / `w` = always). Read-only tools (`read`, `ls`, `skill`) run silently.

## The architecture (file-by-file mapping to opencode)

| mini-opencode                     | opencode source                                        | role |
|-----------------------------------|--------------------------------------------------------|------|
| `src/bus.js`                      | `packages/core/src/bus/event.ts`                       | process-wide event bus; durable vs transient event split |
| `src/store.js`                    | `session/store.ts` + `projector.ts` + `history.ts`    | append-only event log per session, projected into messages; history is rebuilt from the log every step |
| `src/inbox.js`                    | `session/inbox.ts` + the durable `session_inbox`      | durable prompt admission (JSONL-backed, survives restarts); steer-vs-input boundary semantics, one queued item per idle boundary |
| `src/session/execution.js`        | `session/execution.ts`                                 | doorbell/wake/interrupt; prompts never run the model directly; `resumePending()` wakes sessions left with inbox work by a previous run |
| `src/session/runner/llm.js`       | `session/runner/llm.ts`                                | the drain loop: `advanceToStep` → `runStep` → position state machine; reloads system + instructions at every step boundary |
| `src/session/runner/step.js`      | `session/runner/step.ts`                               | one streamed attempt: tool calls forked concurrently once the stream finalizes them, outcome classification |
| `src/session/runner/retry.js`     | `session/runner/retry.ts`                              | exponential backoff for retryable failures |
| `src/session/compaction.js`       | `session/compaction.ts`                                | reactive (overflow) + proactive (threshold) summarization |
| `src/provider/openai.js`          | the `@opencode/ai` provider layer (`openai-chat.ts`)   | SSE framing (LF/CRLF/CR), independent per-index tool-call delta accumulation, completion-only-when-complete finalization, `reasoning_content` capture + replay, typed error mapping |
| `src/tools/index.js`              | the tool registry (shell/read/write/edit/ls + skill)   | tool schemas, permissions, and execution, including paged file and directory reads |
| `src/skills.js` + `.opencode/skill/` | `skill/discovery.ts` + `config/plugin/skill-scan.ts` + `skill-file.ts` | `SKILL.md` frontmatter discovery, progressive disclosure |
| `src/permission.js`               | the permission system + `Permission.DeclinedError`    | human gate in front of mutating tools |
| `src/system-prompt.js`            | `session/system-prompt.ts` + `runner/prompt/system.txt` | the upstream baseline prompt verbatim, with the same `${OPENCODE_TOOL_GUIDANCE}` substitution; an agent's own system prompt overrides it |
| `src/instructions.js`             | `config/plugin/instruction.ts` + `instruction-discovery.ts` | AGENTS.md/CLAUDE.md discovery: global scope first, then an ancestor walk (nearest-first), first-name-wins per directory, 512 KiB cap, upstream `Instructions from: <path>` rendering |
| `src/cli.js`                      | `packages/tui` + `packages/cli`                        | terminal client: renders events, asks permissions, collects steers |
| `src/server.js` + `web/index.html` | `packages/server` + the web client                    | HTTP server (SSE event stream, prompt/permission API) + browser chat UI |
| `src/app.js`                      | the app composition layer                              | single composition root wiring store/bus/inbox/provider/execution |

### The loop, in one paragraph

A prompt is enqueued in the durable inbox and rings the session's doorbell. The
drain loop then runs `while (true) { advanceToStep(); runStep(); }`:
`advanceToStep` applies inbox boundary rules (mid-turn boundaries take *steers*
only; at an idle boundary steers take priority, otherwise exactly **one** queued
*prompt* delivers before the runner reevaluates continuation — each prompt gets
its own turn) and promotes admitted items into history. `runStep` makes **one
explicit streaming LLM call that continues from history reloaded from the event
log** — there is no in-memory tool loop; that is what makes crash-resume and
steering fall out for free. Tool calls only finalize when the stream ends with
`stop`/`tool_calls` (a truncated stream never executes a half-assembled call);
finalized calls fork concurrent executions. The step settles durably (text, tool
called/result, step ended + usage) and returns a typed outcome:
`Completed{needsContinuation}` (loop while the model made tool calls), `Retry`
(backoff), `Compacted` (summarize and retry), `OutputLimit` / `EmptyResponse`
(at most 2 continuations in a row, then fail), or `Interrupt` (declined
permission / user abort stops the turn).

### System prompt, project instructions, and the wire format

- **Baseline prompt** — `src/system-prompt.js` carries opencode's `system.txt`
  verbatim in `src/system-prompt.txt`, placeholder included, and performs the same tool-name-driven
  `${OPENCODE_TOOL_GUIDANCE}` substitution (shell / write / edit guidance lines).
  An agent's configured `system` prompt overrides the baseline, as upstream does.
- **Project instructions** — `src/instructions.js` discovers `AGENTS.md` (and
  `CLAUDE.md` as fallback) globally first, then by an ancestor walk from the cwd
  up to the project root (git toplevel, or cwd itself outside a repo), nearest
  first, first-name-wins per directory, paths deduped, 512 KiB cap, missing or
  oversized files skipped. Content is rendered upstream-style
  (`Instructions from: <path>`) and joined into the single system message after
  the baseline — reloaded at every step boundary, so mid-session edits reach the
  model on the next step.
- **Requests** — one system message (baseline + instructions), assistant messages
  with `content: null` when they carry tool calls but no text, reasoning replayed
  as `reasoning_content`, tool results paired to calls by `tool_call_id`
  (unanswered calls dropped, as after an interrupt), `tool_choice: "auto"`, and
  optional output limit and `reasoning_effort`. The output limit defaults to
  `max_completion_tokens` on OpenAI and Azure hosts and `max_tokens` on other
  compatible endpoints. App configuration supports `maxTokensField`, `streamUsage`,
  `parallelToolCalls`, `temperature`, and `topP`. The runner validates tool arguments
  before permission checks and execution. SSE frames support LF, CRLF, CR, and
  multiline data.
- **Retries and compaction** — transient failures use abortable backoff with jitter
  and honor `Retry-After`. A failed stream can retry from committed history before
  any tool starts. Compaction uses OpenCode's summary and update prompts and
  sends the saved summary in a conversation checkpoint. It summarizes older history with a separate request,
  keeps recent exchanges intact when they fit, and includes compaction usage in
  session totals. Context sizing uses a wire-size estimate.

### Skills

Skills live in `.opencode/skill/<name>/SKILL.md` with YAML frontmatter
(`name`, `description`). Type `@git-basics` in a message to attach that skill. In
the browser, type `@` to choose a skill. In the terminal, `/git-basics` also works
at the start of a prompt. The skill instructions travel with your message in the
same `<skill_content>` format the model receives from the `skill` tool.
Two example skills ship with the repo
(`git-basics`, `note-keeper`). Global skills are discovered from
`~/.opencode/skill/` as well.

## Tests

```powershell
npm run e2e       # runner scenarios against a scripted mock OpenAI-compatible server
npm run web-e2e   # full HTTP flow (server API + SSE + permission round-trip)
npm run mcp-e2e   # MCP discovery, approval, and tool calls over Streamable HTTP
npm run mock      # run the mock server standalone (port 8787)
node test/demo.js # drives the REAL CLI through a live session (permission prompt included)
```

The e2e suite covers: the 3-step tool loop (skill → shell → answer, incl.
reasoning replay on the wire), retry on 503, compaction on context-overflow,
permission decline stopping the turn, the system prompt + AGENTS.md discovery
asserted on the captured first request, instruction precedence / CLAUDE.md
fallback / caps / ancestor walk, genuinely interleaved tool-call deltas
(completing independently and pairing by id), CRLF-framed streams, truncated
streams (`finish=length` never executes a half-assembled call), streams that end
without a finish reason (retried), queued prompts delivering one per turn
(capture-proven: turn 1's request never sees the queued prompt), interrupt while
a tool is running, inbox boundary semantics, durable inbox across a simulated
restart, and skill discovery.

## Deliberate simplifications vs opencode

- **JSONL event log** instead of SQLite — same event-sourcing contract, no native deps.
- **No Effect runtime** — plain async/await + AbortController; the control flow (positions, outcomes, claims) is mirrored, not the effect system.
- **readline chat** instead of the bubbletea TUI.
- No file-snapshot diffing, no LSP integration, no sub-agents, no plugins.
- Skill scan looks in `.opencode/skill/<name>/SKILL.md` (two levels), not an arbitrary-depth scan.
- Streaming Markdown grows in normal browser layout. A newly wrapped line gets its full height immediately, while word opacity still fades and bottom-follow tracks the new height.
- The activity heading borrows OpenCode's mode priority and the separate `Explored` clause. Mini-opencode maps `ls` to OpenCode's `list` and renders the summary as one line of text.
- **Instruction discovery**: no file-watch refresh (the runner re-reads at step boundaries instead); load failures are skipped like missing files (upstream tracks an `unavailable` sentinel that blocks prompt initialization); the "global config directory" is `~/.config/opencode`; outside a git repo the ancestor walk stops at the cwd; mid-stream instruction *diffs* (upstream's `renderUpdate` patches) are not sent — the full text is re-rendered each step.
- **Tool coverage** — the registry includes `shell`, `read`, `write`, `edit`, `glob`, `grep`, `ls`, and `skill`. Shared descriptions follow OpenCode's wording for supported behavior. `shell` runs commands in the foreground. `glob` and `grep` use `rg` on PATH. `read` handles text files and directories and lists subdirectories first. `ls` provides a names-only listing.
- **Provider scope** — model calls use the OpenAI-compatible Chat Completions protocol. Compaction uses the active model to summarize text history.
- **Tool output** is truncated at 50 K characters inline; upstream shells spool full output to a file and return a bounded tail with the file path.
- Reasoning replay defaults to **on** (`reasoning_content` on past assistant messages, matching the generic OpenAI-compatible path); set `replayReasoning: false` in `createApp` for servers that reject it.
