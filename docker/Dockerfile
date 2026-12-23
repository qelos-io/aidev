# syntax=docker/dockerfile:1
# Image used by `AIDEV_ISOLATION=true`: the AI agent CLIs run in here while aidev
# itself (task provider, git, pull requests) stays on the host.
# Published to ghcr.io/qelos-io/aidev-isolation by .github/workflows/isolation-image.yml;
# aidev builds it locally when no published image matches its version.
FROM node:22-bookworm-slim

# Space separated agent names: aider antigravity claude codex cursor devin opencode
ARG AIDEV_AGENTS="claude"
ARG AIDEV_VERSION="latest"
ARG BETTER_MCP_VERSION="latest"

LABEL org.opencontainers.image.source="https://github.com/qelos-io/aidev"

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    bash ca-certificates curl git jq openssh-client procps python3 python3-venv ripgrep unzip xz-utils \
  && rm -rf /var/lib/apt/lists/*

# A packed aidev tarball in the build context wins over the npm release, so the
# published image can be built from a tag before that version reaches npm.
RUN --mount=type=bind,target=/ctx set -eu; \
  spec="@qelos/aidev@${AIDEV_VERSION}"; \
  for tgz in /ctx/qelos-aidev-*.tgz; do [ -f "$tgz" ] && spec="$tgz"; done; \
  npm install -g "$spec" "@qelos/better-mcp@${BETTER_MCP_VERSION}"

# Installers that default to $HOME get a throwaway one under /opt: the runtime
# HOME is a mounted volume and would hide anything installed there.
RUN set -eu; \
  for agent in ${AIDEV_AGENTS}; do \
    case "$agent" in \
      claude) npm install -g @anthropic-ai/claude-code ;; \
      codex) npm install -g @openai/codex ;; \
      opencode) npm install -g opencode-ai ;; \
      cursor) \
        curl -fsSL https://cursor.com/install -o /tmp/install.sh; \
        HOME=/opt/cursor bash /tmp/install.sh; \
        ln -s /opt/cursor/.local/bin/agent /usr/local/bin/agent ;; \
      devin) \
        curl -fsSL https://cli.devin.ai/install.sh -o /tmp/install.sh; \
        # The installer ends with an interactive `devin setup`, which fails here.
        HOME=/opt/devin bash /tmp/install.sh < /dev/null || true; \
        ln -s /opt/devin/.local/bin/devin /usr/local/bin/devin ;; \
      antigravity) \
        curl -fsSL https://antigravity.google/cli/install.sh -o /tmp/install.sh; \
        HOME=/opt/antigravity bash /tmp/install.sh --dir /usr/local/bin ;; \
      aider) \
        python3 -m venv /opt/aider; \
        /opt/aider/bin/pip install --no-cache-dir aider-chat; \
        ln -s /opt/aider/bin/aider /usr/local/bin/aider ;; \
      *) echo "Unknown agent: $agent" >&2; exit 1 ;; \
    esac; \
  done; \
  rm -f /tmp/install.sh; \
  chmod -R a+rX /opt

# Fail the build rather than ship an image where a requested agent does not start.
RUN set -eu; \
  for agent in ${AIDEV_AGENTS}; do \
    case "$agent" in cursor) bin=agent ;; antigravity) bin=agy ;; *) bin="$agent" ;; esac; \
    HOME=/tmp/verify "$bin" --version; \
  done; \
  rm -rf /tmp/verify

# aidev runs containers with the host user's uid and mounts a matching /etc/passwd.
RUN mkdir -p /home/aidev && chown node:node /home/aidev

ENV HOME=/home/aidev
USER node
CMD ["bash"]
