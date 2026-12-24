# Isolation mode (Docker)

With isolation mode on, the AI agent CLIs run inside a Docker container. aidev itself stays on your machine and keeps doing the task provider calls, git commits, pushes and pull requests.

## Quick start

This example runs [OpenCode](https://opencode.ai) with a model from [OpenRouter](https://openrouter.ai). Other agents follow the same steps with their own [key](#authentication).

**1. Start Docker.** You need Docker on macOS or Linux (on Windows, run aidev inside WSL). `docker info` should succeed.

**2. Turn isolation on** by answering yes in `aidev init`, or in your project's `.env.aidev`:

```bash
AIDEV_ISOLATION=true
AGENTS=opencode
```

**3. Add the key and model.** They can go in the same file, or in a shared file named by `AIDEV_ENV_EXTEND` so all your projects use them:

```bash
# ~/.aidev.global
OPENROUTER_API_KEY=sk-or-...
OPENCODE_MODEL=openrouter/nvidia/nemotron-3.5-lightning:free
```

`OPENCODE_MODEL` is `openrouter/` followed by the model ID from the OpenRouter model page. Free models change over time and may keep your prompts, so check the model's data policy before using one on private code.

In isolation mode, agent keys, models (`*_MODEL`) and `AIDEV_ISOLATION*` settings from `.env.aidev` and the shared file win over your shell, so a key exported in your shell profile later does not end up paying for this project. `.env.aidev` wins over the shared file. A key that neither file sets is still taken from the shell. To keep one out, write it blank, for example `ANTHROPIC_API_KEY=`: a blank agent key, `*_MODEL`, `AIDEV_STRICT_MODEL`, `AIDEV_ISOLATION*` or `AIDEV_ENV_EXTEND` is not taken from the shell. `AIDEV_ENV_EXTEND=` also stops the file named by your shell from being loaded, and `AIDEV_ISOLATION=` turns isolation off even if your shell turns it on. If a file sets one Anthropic or one Codex/OpenAI credential, the shell's other credentials for that vendor are ignored.

**4. Run as usual:**

```bash
aidev run
```

The first run pulls or builds the image, which can take a few minutes. These lines confirm that isolation is active:

```
[aidev] Isolation mode: agents run in Docker image ...
[aidev] Configured runners (in order): opencode
```

If isolation is enabled and Docker or the image is unavailable, the run fails. aidev never falls back to running an agent on your machine.

## What is in the image

- `aidev`, `better-mcp` and the agent CLIs.
- Node.js 26 with `npm`, `pnpm` and `yarn`, and Python 3 with `pip` and `venv`.
- `git`, `curl`, `wget`, `jq`, `ripgrep` (`rg`), `fd`, `tree`, `file`, `less`, `lsof`, `patch`, `zip`, `unzip`, `sqlite3`.
- `make` and a C/C++ compiler, for packages that build native modules.
- A headless Chromium, with Playwright (not in the [slim image](#the-slim-image)).
- [`rtk`](https://github.com/rtk-ai/rtk) (the Apache-2.0 `oss` build).

### The slim image

The browser is the largest part of the image. If your agents don't need it, set:

```bash
AIDEV_ISOLATION_BROWSER=false
```

aidev then uses the `-slim` tags, which are the same images without Chromium and Playwright.

### Saving tokens with rtk

`rtk` shortens the output of commands such as `git status` or `npm test` before the agent reads it. At the start of a run aidev hooks it into `claude`, `codex`, `cursor`, `opencode` and `antigravity`; `devin` and `aider` are not supported by rtk. Only the container's `HOME` is changed, and rtk telemetry is off.

Codex asks you to trust a new hook before running it, so there it may only follow the instructions rtk adds to its global `AGENTS.md`.

Set `AIDEV_ISOLATION_RTK=false` to remove the hooks, for example when an agent needs full command output.

### Using the browser

Agents can write scripts that `require('playwright')` without installing anything in your project:

```js
const { chromium } = require('playwright');
const browser = await chromium.launch();
```

Puppeteer installed in your project uses the same Chromium, through `PUPPETEER_EXECUTABLE_PATH`. Use CommonJS `require`: an ES module `import` only finds packages installed in the project.

If your project pins its own Playwright version, run `npx playwright install chromium` inside the container. The download is lost when the container exits unless you point `PLAYWRIGHT_BROWSERS_PATH` somewhere in the repository or `HOME`.

The browser can reach a server the agent starts inside the container at `localhost`. Use `host.docker.internal` for one running on your machine.

`anthropic-sdk` runs inside the aidev process itself, so it cannot be isolated and is disabled in this mode. Use `claude` instead.

## Authentication

The container does not see your keychain or your home directory, so a subscription login on your computer (including Claude's) is **not** shared with it. Give each agent a key in `.env.aidev` (or your shell, or the `AIDEV_ENV_EXTEND` file):

| Agent | Variable |
|---|---|
| `claude` | `ANTHROPIC_API_KEY`, or `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`, uses your subscription) |
| `codex` | `CODEX_API_KEY` or `OPENAI_API_KEY` |
| `cursor` | `CURSOR_API_KEY` |
| `devin` | `WINDSURF_API_KEY` |
| `antigravity` | `GEMINI_API_KEY` (billed through the Gemini API) |
| `opencode`, `aider` | Provider keys: `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`, ... |

Each container receives only the variables of the agent it runs. A comma-separated `ANTHROPIC_API_KEY` pool is rotated, one key per container.

### Checking and removing logins

```bash
aidev isolation status            # who can sign in; add -o json for scripts
aidev isolation logout claude     # or no agent name, for all configured ones
aidev isolation clean             # delete this project's container HOME
```

`status` exits with code 1 when any configured agent cannot sign in. It reports a variable as soon as it is set; it does not check that the key is valid. `logout` removes logins stored in the container, not keys in your env files.

### Logging in instead of using a key

Open a shell in the container and use the agent's own login command:

```bash
aidev isolation shell claude   # the image of that agent; defaults to the first in AGENTS
```

| Agent | Command inside the shell |
|---|---|
| `claude` | `claude auth login` |
| `codex` | `codex login --device-auth` |
| `cursor` | `NO_OPEN_BROWSER=1 agent login` |
| `devin` | `devin auth login --force-manual-token-flow` |
| `opencode` | `opencode auth login` |

These options avoid relying on a browser callback to `localhost`, which cannot reach the container. The container's home directory is kept per project under `~/.aidev/isolation/`, so you log in once per project. For `antigravity`, use `GEMINI_API_KEY`.

The shell does not receive agent API keys. It does have your task provider settings, the same as agent containers.

## Models

| Agent | Variable |
|---|---|
| `claude` | `CLAUDE_MODEL` |
| `codex` | `CODEX_MODEL` |
| `cursor` | `CURSOR_MODEL` (`auto` when unset) |
| `devin` | `DEVIN_MODEL` |
| `opencode` | `OPENCODE_MODEL` |

If the chosen Claude model is unavailable, aidev retries with the default model and then `auto`. When someone else pays for the model, set `AIDEV_STRICT_MODEL=true` to fail instead. It also applies to an explicit `CURSOR_MODEL`. A failed agent still hands over to the next one in `AGENTS`, so list only agents you are willing to pay for.

These variables work with and without isolation.

## Using aidev from inside the container

The task provider settings are passed into every container, so an agent can run `aidev` itself, for example:

```bash
aidev tasks list --remote -o json
```

Only the active provider's variables (such as `CLICKUP_*`) and aidev's own tag and status settings are passed, including values that come from your `AIDEV_ENV_EXTEND` file. Other variables in that file are not.

This means the agent holds your task tracker token and can change tickets. Set `AIDEV_ISOLATION_PROVIDER_ACCESS=false` to keep it out. Values written directly in the project's `.env.aidev` remain readable, since that file is mounted.

The agent is not told about this automatically. Mention it in the task, or in your project's agent instructions (`CLAUDE.md`, `AGENTS.md`, `.cursor/rules`):

```markdown
Use `aidev tasks list --remote -o json` to look up related tickets.
```

`aidev tasks help` lists the other task commands.

## Scripts before and after the agent

Export `beforeAgentRun` and `afterAgentRun` from your hooks file as strings of bash, to run them in the agent's container: install dependencies, start a test database, run checks. See [Hooks](./hooks.md#bash-around-the-agent-isolation-mode).

```ts
export const beforeAgentRun = `npm ci --prefer-offline`;
```

## MCP servers

[MCP configuration](./mcp.md) works as usual, but the servers start inside the container:

```json
{
  "mcpServers": {
    "everything": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-everything"] }
  }
}
```

- Servers started with `npx`, or reached by `url`, work as they are.
- Servers that need a program installed only on your machine need a [custom image](#building-on-top-of-ours).
- MCP settings in your home directory, such as `~/.cursor/mcp.json`, are not visible. Put what the project needs in `.aidev/mcp.json`.
- To reach a server running on your machine, use `host.docker.internal` instead of `localhost`. On Linux also set `AIDEV_ISOLATION_DOCKER_ARGS=--add-host host.docker.internal:host-gateway`.

## What the container can reach

| Path | Access |
|---|---|
| The repository (same path as on your machine) | read and write |
| `.env.aidev`, the hooks module, `.git/config`, `.git/hooks` | read only |
| External skills source and OpenCode config directory | read only |
| `~/.aidev/isolation/<project>/home`, mounted as `HOME` | read and write |

The rest of your filesystem is not mounted. Containers run as your user, with all capabilities dropped, and are removed after each agent call.

## Limits

- The network is open, so an agent can send anything it can read, including `.env.aidev` and its own API key.
- The agent can change code in the repository. That code runs on your machine if you, or a git hook kept in the repository (such as husky), run it. The read-only mounts are hardening, not a guarantee.
- Dependencies installed on macOS contain macOS binaries. Tests or builds that load them fail in the Linux container, and installing inside the container overwrites them. One way around it is a volume over `node_modules`, for example `AIDEV_ISOLATION_DOCKER_ARGS=-v myproject-nm:/path/to/repo/node_modules`. A new volume is owned by root, so `chown` it to your user once.
- MCP servers start inside the container, so they cannot use programs or files that exist only on your machine.
- `localhost` inside the container is the container, not your machine.

## Configuration

| Variable | Default | Description |
|---|---|---|
| `AIDEV_ISOLATION` | `false` | Run agent CLIs in Docker |
| `AIDEV_ISOLATION_IMAGE` | published image | Use this image instead of building one |
| `AIDEV_ISOLATION_DOCKERFILE` | bundled | Build this Dockerfile instead (its folder is the build context) |
| `AIDEV_ISOLATION_BROWSER` | `true` | Use the image with a headless browser; `false` picks `-slim` |
| `AIDEV_ISOLATION_RTK` | `true` | Hook rtk into the agents to shorten command output |
| `AIDEV_ISOLATION_PROVIDER_ACCESS` | `true` | Pass the task provider settings into containers |
| `AIDEV_ISOLATION_ENV` | none | Comma-separated extra variables to pass into containers |
| `AIDEV_ISOLATION_DOCKER_ARGS` | none | Extra `docker run` flags, split on spaces |

## Image

aidev uses one published image per agent in `AGENTS`, `ghcr.io/qelos-io/aidev-isolation:<aidev version>-<agent>` (`-slim-<agent>` without the browser), for amd64 and arm64. Only the agents you list are downloaded, and their images share the base and browser layers. The tags without an agent name hold all of them, for `AIDEV_ISOLATION_IMAGE` or your own `FROM`. If that tag cannot be pulled, aidev builds the bundled [`docker/Dockerfile`](https://github.com/qelos-io/aidev/blob/main/docker/Dockerfile) locally with only the agents in `AGENTS`, which takes a few minutes.

The published tag is rebuilt weekly with newer agent CLIs. Your local copy is kept until you fetch again:

```bash
aidev isolation update
```

### Using another image

Set `AIDEV_ISOLATION_IMAGE` to run agents in your own image instead. aidev pulls it if it is not present locally.

```bash
AIDEV_ISOLATION_IMAGE=ghcr.io/my-org/agents:latest
```

The image needs `sh`, `cat` and the CLIs of your configured agents on `PATH` (plus `better-mcp` when `BETTER_MCP=true`). An agent missing from the image is skipped. If the image has an `ENTRYPOINT`, it must execute the arguments it is given.

### Building on top of ours

To add your project's toolchain, set `AIDEV_ISOLATION_DOCKERFILE`:

```dockerfile
FROM ghcr.io/qelos-io/aidev-isolation:latest
USER root
RUN apt-get update && apt-get install -y golang
USER node
```

Containers always run with your user ID, whatever `USER` the image declares.

Save it in its own folder, for example `.aidev/docker/Dockerfile`, and point to it:

```bash
AIDEV_ISOLATION_DOCKERFILE=.aidev/docker/Dockerfile
```

## Troubleshooting

| What you see | What to do |
|---|---|
| `the Docker daemon is not reachable` | Start Docker, then check with `docker info`. |
| `Could not pull ... building the image locally instead` | Nothing. The published image for your aidev version is not available, so aidev builds it and reuses the build. |
| `Isolation: none of ... is set for <agent>` | Set one of the listed keys, or log in with `aidev isolation shell`. |
| `Runners not found on this system` | The image lacks that agent. With `AIDEV_ISOLATION_IMAGE`, install its CLI in your image. |
| `bind source path does not exist` | Docker Desktop can remember a folder that was deleted and recreated. Restart Docker Desktop. |
| `Read-only file system` on `.env.aidev`, `.git/config` or `.git/hooks` | Expected. Agents cannot change these files. |
| Tests fail on a native module inside the container | `node_modules` was installed on your machine. See [Limits](#limits). |
| The agent cannot see your tickets | Check that `AIDEV_ISOLATION_PROVIDER_ACCESS` is not `false`. |
