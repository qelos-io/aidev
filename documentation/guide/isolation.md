# Isolation mode (Docker)

With isolation mode on, the AI agent CLIs run inside a Docker container. aidev itself stays on your machine and keeps doing the task provider calls, git commits, pushes and pull requests.

```bash
# .env.aidev
AIDEV_ISOLATION=true
AGENTS=claude,codex
```

Requires Docker on macOS or Linux (on Windows, run aidev inside WSL). The first run pulls the image (see [Image](#image)).

If isolation is enabled and Docker or the image is unavailable, the run fails. aidev never falls back to running an agent on your machine.

## What is in the image

Node.js 22, git, ripgrep, `aidev`, `better-mcp` and the agent CLIs.

`anthropic-sdk` runs inside the aidev process itself, so it cannot be isolated and is disabled in this mode. Use `claude` instead.

## Authentication

The container does not see your keychain or your home directory. Give each agent a key in `.env.aidev` (or your shell, or the `AIDEV_ENV_EXTEND` file):

| Agent | Variable |
|---|---|
| `claude` | `ANTHROPIC_API_KEY`, or `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`, uses your subscription) |
| `codex` | `CODEX_API_KEY` or `OPENAI_API_KEY` |
| `cursor` | `CURSOR_API_KEY` |
| `devin` | `WINDSURF_API_KEY` |
| `antigravity` | `GEMINI_API_KEY` (billed through the Gemini API) |
| `opencode`, `aider` | Provider keys: `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`, ... |

Each container receives only the variables of the agent it runs. A comma-separated `ANTHROPIC_API_KEY` pool is rotated, one key per container.

To log in interactively instead, open a shell in the container and use the agent's own login command. The container's home directory is kept per project under `~/.aidev/isolation/`, so the login is reused:

```bash
aidev isolation shell
```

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
| `AIDEV_ISOLATION_ENV` | none | Comma-separated extra variables to pass into containers |
| `AIDEV_ISOLATION_DOCKER_ARGS` | none | Extra `docker run` flags, split on spaces |

## Image

aidev uses `ghcr.io/qelos-io/aidev-isolation:<aidev version>`, which contains every supported agent CLI for amd64 and arm64. If that tag cannot be pulled, aidev builds the bundled [`docker/Dockerfile`](https://github.com/qelos-io/aidev/blob/main/docker/Dockerfile) locally with only the agents in `AGENTS`, which takes a few minutes.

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
