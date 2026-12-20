# Sandbox-image for nokto-agent-orchestrator (P0-2).
#
# Implementereren (claude/codex) og verifiseringskommandoene kjører i containere fra dette
# imaget; egress-proxyen kjører også herfra (skriptet monteres inn ved kjøring). Orkestratoren
# starter containerne med --read-only, --cap-drop ALL, no-new-privileges, tom tmpfs-HOME,
# brukerens uid:gid og et internt nettverk der proxyen er eneste vei ut.
#
# Bygg:  docker build -t nokto-agent-sandbox:latest sandbox/
#
# Versjonene skal være de kontrakttestede i src/providers/cliVersions.ts
# (tests/sandbox/dockerfile.test.ts sjekker det). CI bygger med versjonene derfra.
ARG BASE_IMAGE=node:22-bookworm-slim
FROM ${BASE_IMAGE}

ARG CLAUDE_CODE_VERSION=2.1.352
ARG CODEX_VERSION=0.179.0
ARG PNPM_VERSION=9.15.0

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates git python3 \
  && rm -rf /var/lib/apt/lists/*

RUN npm install -g --no-audit --no-fund \
    "pnpm@${PNPM_VERSION}" \
    "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
    "@openai/codex@${CODEX_VERSION}" \
  && npm cache clean --force

ENV LANG=C.UTF-8 \
    DISABLE_AUTOUPDATER=1 \
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1

# Orkestratoren overstyrer alltid med --user <uid>:<gid>; dette er standarden ellers.
USER node
WORKDIR /home/node
