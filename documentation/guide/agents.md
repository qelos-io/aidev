# AI agents

aidev supports multiple AI agents with automatic fallback. The first available agent in the list is used; if it fails, the next one is tried with the previous agent's output as additional context.

<AgentGrid />

Agent CLIs run on your machine by default. To run them in Docker instead, see [Isolation mode](/guide/isolation).

## Supported agents

| Agent | Requires |
|---|---|
| `aider` | [aider](https://aider.chat) installed with an LLM API key set |
| `antigravity` | Google **Antigravity** CLI (`agy` or `antigravity`) in PATH |
| `anthropic-sdk` | `ANTHROPIC_API_KEY` set; drives Claude in-process via the Anthropic Agent SDK |
| `claude` | [Claude CLI](https://github.com/anthropics/claude-code) installed and authenticated |
| `codex` | [OpenAI Codex CLI](https://github.com/openai/codex) installed and authenticated |
| `cursor` | Cursor **Agent CLI** (`agent`) in PATH |
| `devin` | [Devin CLI](https://docs.devin.ai/cli) installed and authenticated |
| `opencode` | [OpenCode CLI](https://opencode.ai) installed (`npm install -g opencode-ai`) |

## Follow-up in the same session

For every code task aidev generates a random UUID session and runs the implementation prompt in it. When the agent finishes, aidev sends a second prompt **in the same session** — by default *"If you haven't finished yet - continue…"* — so the agent keeps its full context and the task goes all the way. With Claude this is equivalent to:

```bash
claude -p "<task prompt>" --session-id <uuid> --dangerously-skip-permissions
claude -p "If you haven't finished yet - continue." --resume <uuid> --dangerously-skip-permissions
```

| Agent | How the follow-up reuses the session |
|---|---|
| `claude` | `--session-id <uuid>` first, then `--resume <uuid>` |
| `anthropic-sdk` | SDK `sessionId` option first, then `resume` |
| `cursor` | `agent create-chat` once, then `--resume <chatId>` on both runs (falls back to `--continue`) |
| `opencode` | `--continue` on the follow-up (OpenCode picks its own session ids) |
| `devin` | `--continue` on the follow-up |
| `codex` | `codex exec resume --last` on the follow-up |
| `aider` | per-session `--chat-history-file` in `.aidev/sessions/`, plus `--restore-chat-history` on the follow-up |
| `antigravity` | not supported — no follow-up is sent |

Notes:

- If the follow-up fails, the first run's result is kept.
- Change the prompt (or skip the follow-up by returning an empty one) with the [`beforeContinueTask` hook](/guide/hooks).
- Disable it with `AIDEV_CONTINUE_AFTER_RUN=false`.
- `opencode`, `devin` and `codex` continue the most recent session in the directory, which is the one aidev just ran because tasks run sequentially per directory.

## Claude CLI

The `claude` agent shells out to the [Claude CLI](https://github.com/anthropics/claude-code). Install it and authenticate (`claude login` or set credentials via your environment).

aidev runs:

```bash
claude -p "<prompt>" --dangerously-skip-permissions --model <model>
```

If the chosen model is unavailable on your plan, aidev retries with the CLI default and then `--model auto`.

When [MCP servers](/guide/mcp) are configured, aidev adds `--mcp-config <path> --strict-mcp-config`.

### Environment variables

| Variable | Default | Description |
|---|---|---|
| `CLAUDE_MODEL` | `opusplan` | Model passed to `claude --model`. `opusplan` routes planning to opus and coding to sonnet, saving tokens vs. running opus end-to-end. |

```bash
# .env.aidev
AGENTS=claude,cursor
CLAUDE_MODEL=opusplan
```

## Cursor

The `cursor` agent uses the Cursor **Agent CLI** (`agent` binary) — not the Cursor IDE (`cursor.exe`). aidev passes the prompt on stdin and runs headless with auto-approval flags.

```bash
agent --print --force --trust --workspace <cwd> --model auto
```

### Windows: Cursor Agent CLI

On Windows, the Cursor IDE (`cursor.exe`) is separate from the headless Agent CLI. Install it in PowerShell:

```powershell
irm 'https://cursor.com/install?win32=true' | iex
```

Then ensure `agent` is on your PATH and run `agent --version` to confirm.

When [MCP servers](/guide/mcp) are configured, aidev writes `.cursor/mcp.json` and adds `--approve-mcps`.

### Environment variables

Cursor has no aidev-specific env vars. Authentication and model selection are handled by the `agent` CLI itself.

```bash
AGENTS=cursor
```

## Anthropic SDK

The `anthropic-sdk` agent runs Claude **in-process** via [`@anthropic-ai/claude-agent-sdk`](https://www.npmjs.com/package/@anthropic-ai/claude-agent-sdk) instead of shelling out to the `claude` CLI. The SDK package must be installed in the project (it ships as a dependency of aidev).

Because the SDK uses the `claude_code` system prompt preset with `cwd` set to the project root, it automatically picks up `.claude/skills`, `.claude/commands`, and `.claude/agents` from the repo.

When [MCP servers](/guide/mcp) are configured, aidev passes them in-process via `mcpServers` + `strictMcpConfig: true`.

### Environment variables

| Variable | Default | Description |
|---|---|---|
| `ANTHROPIC_API_KEY` | — | Single key or comma-separated pool; the runner rotates round-robin across `run()` calls and retries |
| `ANTHROPIC_BASE_URL` | — | Optional API base URL override |
| `ANTHROPIC_MODEL` | `claude-opus-4-6` | Model id passed to the SDK |
| `ANTHROPIC_SDK_MAX_RETRIES` | `3` | Retries after transient SDK errors (connection drops, mid-stream failures). Set to `0` to disable. |

```bash
AGENTS=anthropic-sdk
ANTHROPIC_API_KEY=sk-ant-key-1,sk-ant-key-2
ANTHROPIC_MODEL=claude-opus-4-6
ANTHROPIC_SDK_MAX_RETRIES=3
```

`ANTHROPIC_MODEL` is separate from `CLAUDE_MODEL` so the SDK runner and Claude CLI runner can target different models.

## Aider

[aider](https://aider.chat) is an open-source AI pair programming tool that connects to many LLMs. Install it and set an API key for your preferred model:

```bash
pip install aider-install
aider-install
export ANTHROPIC_API_KEY=sk-ant-...
# or
export OPENAI_API_KEY=sk-...
```

aidev runs:

```bash
aider --message "<prompt>" --yes-always <extra-args>
```

Aider inherits `ANTHROPIC_API_KEY` and `OPENAI_API_KEY` from the environment automatically.

Aider has **no MCP support** — [MCP servers](/guide/mcp) are skipped for this agent even when configured.

### Environment variables

| Variable | Default | Description |
|---|---|---|
| `AIDER_ARGS` | — | Extra CLI flags passed to aider (space-separated) |

```bash
AGENTS=aider,claude
AIDER_ARGS=--model gpt-4o --no-auto-commits
AIDER_ARGS=--model claude-sonnet-4-6 --no-auto-commits
```

## Codex

The `codex` agent uses the [OpenAI Codex CLI](https://github.com/openai/codex) in non-interactive mode.

```bash
npm install -g @openai/codex
codex login   # or set OPENAI_API_KEY
```

aidev runs:

```bash
codex exec -c approval_policy="never" --sandbox workspace-write --cd <cwd> "<prompt>"
```

When [MCP servers](/guide/mcp) are configured, aidev writes `.codex/config.toml` (`[mcp_servers.*]` tables) — this requires the project directory to be [trusted](https://developers.openai.com/codex).

### Environment variables

Codex has no aidev-specific env vars. Set `OPENAI_API_KEY` or authenticate via `codex login`.

```bash
AGENTS=codex
```

## OpenCode

The `opencode` agent uses the [OpenCode CLI](https://opencode.ai) for non-interactive agent runs.

```bash
npm install -g opencode-ai
```

aidev runs:

```bash
opencode run --dangerously-skip-permissions --dir <cwd> [--model <model>] "<prompt>"
```

### Environment variables

| Variable | Default | Description |
|---|---|---|
| `OPENCODE_CONFIG_DIR` | — | Custom config directory for agents, commands, modes, and plugins |
| `OPENCODE_MODEL` | — | Model in `provider/model` format (e.g. `anthropic/claude-sonnet-4-6`) |

When [MCP servers](/guide/mcp) are configured, aidev merges an `mcp` block into `opencode.json`, preserving other top-level keys.

```bash
AGENTS=opencode
OPENCODE_CONFIG_DIR=/path/to/my/config-directory
OPENCODE_MODEL=anthropic/claude-sonnet-4-6
```

## Devin

The `devin` agent uses the [Devin CLI](https://docs.devin.ai/cli) in single-turn print mode. Install and authenticate per Devin's docs.

aidev writes the prompt to a temp file (to avoid command-line length limits) and runs:

```bash
devin -p --permission-mode bypass --respect-workspace-trust false --prompt-file <tmpfile>
```

When [MCP servers](/guide/mcp) are configured, aidev merges an `mcpServers` block into `.devin/config.json`, preserving the `permissions` block.

### Environment variables

Devin has no aidev-specific env vars. Authentication is handled by the `devin` CLI.

```bash
AGENTS=devin
```

## Antigravity

The `antigravity` agent uses Google's [Antigravity](https://antigravity.google/download) CLI (`agy` or `antigravity` on some installs). aidev passes the prompt on stdin and opens the current workspace.

```bash
agy --agent --print .
```

When [MCP servers](/guide/mcp) are configured, aidev writes `.agents/mcp_config.json`.

### Environment variables

Antigravity has no aidev-specific env vars.

```bash
AGENTS=antigravity,claude
```

## Task assets (`.aidev/assets/`)

Providers download ticket attachments to `.aidev/assets/<task-id>/`. With **safe mode** enabled (default), secret values redacted from prompts are written to `.aidev/assets/secrets/task-<id>.secrets`. The whole tree is **git-ignored** (via `aidev init`) so attachments and secrets are not committed.

Because git-ignored paths are often out of scope for agents, aidev grants access in two layers:

1. **Cursor Agent CLI** — when task assets exist on disk, aidev passes `--add-dir` for each existing asset directory (`.aidev/assets/` and `.aidev/assets/<task-id>/`) in addition to `--workspace`. `aidev init` also adds `.cursorignore` negation rules (`!.aidev/assets/`, `!.aidev/assets/**`) so Cursor can index the folder without removing the gitignore entry.
2. **Prompt instructions (all agents)** — when attachments exist or the task description references `.aidev/assets/`, aidev appends a short **Aidev task assets** section to the prompt before `runner.run()`. Runners without CLI support (Claude, Aider, Codex, etc.) rely on this fallback.

### Attachments vs secrets

| Path | Agent access |
|---|---|
| `.aidev/assets/<task-id>/…` | Read and copy into the project as needed (e.g. logos → `public/`). |
| `.aidev/assets/secrets/task-<id>.secrets` | Available for **shell workflows only** — use `grep`, `ls`, or pipe values into commands. Do **not** read `*.secrets` files into chat context or use a Read tool on them. |

See [Behaviour configuration — Safe mode](/guide/configuration/behaviour#safe-mode) for `AIDEV_SAFE_MODE` and secrets redaction.

## Configure agent order

```bash
# Claude first, fall back to Cursor
AGENTS=claude,cursor

# Cursor only
AGENTS=cursor

# Aider first, fall back to Claude CLI
AGENTS=aider,claude

# Antigravity first, then Claude
AGENTS=antigravity,claude

# In-process SDK with CLI fallback
AGENTS=anthropic-sdk,claude,cursor
```

See also [Behaviour configuration](/guide/configuration/behaviour) for the `AGENTS` variable reference.
