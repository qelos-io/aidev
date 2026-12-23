# syntax=docker/dockerfile:1
# Image used by `AIDEV_ISOLATION=true`: the AI agent CLIs run in here while aidev
# itself (task provider, git, pull requests) stays on the host.
# Published to ghcr.io/qelos-io/aidev-isolation by .github/workflows/isolation-image.yml;
# aidev builds it locally when no published image matches its version.
# One file for every published image: with a headless browser (the default) or without
# (AIDEV_BROWSER=false, `-slim` tags), and with any set of agents (AIDEV_AGENTS, one
# tag per agent). The agents come last, so all of them share the layers above.
ARG AIDEV_BROWSER="true"

FROM node:26-bookworm-slim AS base

ARG AIDEV_VERSION="latest"
ARG BETTER_MCP_VERSION="latest"
ARG RTK_VERSION=""

LABEL org.opencontainers.image.source="https://github.com/qelos-io/aidev"

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    bash build-essential ca-certificates curl fd-find file git jq less lsof openssh-client patch procps \
    python3 python3-pip python3-venv ripgrep sqlite3 tree unzip wget xz-utils zip \
  && ln -s /usr/bin/fdfind /usr/local/bin/fd \
  && npm install -g pnpm yarn \
  && rm -rf /root/.npm \
  && rm -rf /var/lib/apt/lists/*

# rtk shortens command output before an agent reads it. The `oss` edition is the
# Apache-2.0 build; the default one bundles a BUSL-licensed engine.
RUN set -eu; \
  curl -fsSL https://raw.githubusercontent.com/rtk-ai/rtk/refs/heads/master/install.sh -o /tmp/rtk.sh; \
  RTK_EDITION=oss RTK_INSTALL_DIR=/usr/local/bin RTK_VERSION="$RTK_VERSION" sh /tmp/rtk.sh; \
  rm /tmp/rtk.sh; \
  rtk --version
ENV RTK_TELEMETRY_DISABLED=1

# A packed aidev tarball in the build context wins over the npm release, so the
# published image can be built from a tag before that version reaches npm.
RUN --mount=type=bind,target=/ctx set -eu; \
  spec="@qelos/aidev@${AIDEV_VERSION}"; \
  for tgz in /ctx/qelos-aidev-*.tgz; do [ -f "$tgz" ] && spec="$tgz"; done; \
  npm install -g "$spec" "@qelos/better-mcp@${BETTER_MCP_VERSION}"; \
  # The `anthropic-sdk` runner is disabled in isolation mode, and its SDK is huge.
  rm -rf "$(npm root -g)"/@qelos/aidev/node_modules/@anthropic-ai /root/.npm

FROM base AS browser-false

FROM base AS browser-true
ARG PLAYWRIGHT_VERSION="latest"

# Headless Chromium, for Playwright, Puppeteer and browser MCP servers. NODE_PATH
# lets a script `require('playwright')` without installing it in the project; the
# browser folder is writable so a project pinned to another version can add its own.
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/playwright \
  NODE_PATH=/usr/local/lib/node_modules \
  PUPPETEER_EXECUTABLE_PATH=/usr/local/bin/chromium \
  PUPPETEER_SKIP_DOWNLOAD=true
RUN set -eu; \
  npm install -g "playwright@${PLAYWRIGHT_VERSION}"; \
  # Only the headless build: the full browser is a second copy, needed to show a window.
  playwright install --with-deps --only-shell chromium; \
  shell="$(find /opt/playwright -type f \( -name chrome-headless-shell -o -name headless_shell \) | head -n 1)"; \
  # Chromium's own sandbox cannot start without privileges; the container is the sandbox.
  printf '#!/bin/sh\nexec "%s" --no-sandbox "$@"\n' "$shell" > /usr/local/bin/chromium; \
  chmod +x /usr/local/bin/chromium; \
  chromium --version; \
  chmod -R a+rwX /opt/playwright; \
  rm -rf /var/lib/apt/lists/* /root/.npm

FROM browser-${AIDEV_BROWSER}

# Space separated agent names: aider antigravity claude codex cursor devin opencode
# Declared here: an ARG declared earlier would give each agent set its own base layers.
ARG AIDEV_AGENTS="claude"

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
  # Download caches would otherwise stay in the layer, hundreds of megabytes of it.
  rm -rf /tmp/install.sh /root/.npm /root/.cache /opt/*/.cache; \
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
