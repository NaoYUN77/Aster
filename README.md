# Piko

[![TypeScript](https://img.shields.io/badge/TypeScript-7.0.2-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/) [![Node.js](https://img.shields.io/badge/Node.js-24.19.0-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org/) [![SQLite](https://img.shields.io/badge/SQLite-node:sqlite-003B57?logo=sqlite&logoColor=white)](https://nodejs.org/api/sqlite.html) [![Docker](https://img.shields.io/badge/Docker-2496ED?logo=docker&logoColor=white)](https://docs.docker.com/) [![Release](https://img.shields.io/github/v/release/NaoYUN77/Piko)](https://github.com/NaoYUN77/Piko/releases/latest) [![License](https://img.shields.io/badge/License-AGPL--3.0--only-blue)](LICENSE)

**English** | [简体中文](README.zh-CN.md)

**Piko is a self-hosted, single-owner personal AI agent — native Web, Windows Desktop & Android clients over a zero-config EasyTier private mesh.**

Web, Windows Desktop (Tauri) and native Android (Kotlin + Jetpack Compose) clients connect peer-to-peer over a zero-config EasyTier private mesh. Messages run inside a durable checkpoint/replay runtime — replies persist to disk before SSE delivery.

> 🎬 **One-shot Demo Video** — coming soon.

## Core Capabilities

- **Event-driven dual-level inbox & One-Shot workers**: two-level inbox (0-token deterministic routing + Main Agent dispatch); stateless One-Shot Workers with exit-on-approval checkpoints, cancel-and-respawn, idempotent receipts and TTL leases; webpage-diff, connector-polling and webhook triggers.
- **Nightly Dreaming layered memory**: long-term memory consolidated inside an isolated staging copy, applied file-by-file via CAS, with one-command snapshot rollback.
- **Host-enforced approval gates & blind credential injection**: high-risk commands and out-of-scope writes suspend for owner approval; credentials injected via `{{secret:...}}` — plaintext secrets never enter model context.
- **Built-in on-demand browser with live human takeover**: bundled Headful Chromium sidecar (Xvfb, ~10 MiB idle, auto-stops after 180 s, persistent login profile); streams live view to Web, Desktop & Android so you can take over QR login, SMS, or CAPTCHAs with one tap and hand back to the agent.
- **106 built-in tools + dynamic MCP & connectors**: 11 connectors (GitHub / Gmail / Outlook / Linear / Notion / Calendar / Drive / Feishu / Slack / Discord / Spotify), live MCP & Skills hot-reload.
- **Multi-model role routing**: per-role models (`chat` / `subagent` / `dreaming` / `compaction`) with OpenAI-compatible and multi-protocol endpoints.
- **Three clients, zero public API exposure**: Web, Windows Desktop and native Android peer-to-peer over the EasyTier mesh — only `11010/tcp+udp` exposed; lightweight always-on daemon (~89 MiB RSS).

## One-Click Deploy

One command: environment check → auto-install Docker → model provider wizard → pull prebuilt images (Piko + EasyTier + on-demand Chromium browser) → print `aster://pair` link and QR code. The firewall only needs TCP+UDP `11010`; the Web port binds loopback only — do not expose it publicly.

```sh
# Remote one-liner (no clone needed)
curl -fsSL https://raw.githubusercontent.com/NaoYUN77/Piko/main/deploy.sh | bash

# Or clone, then deploy
git clone https://github.com/NaoYUN77/Piko.git && cd Piko && ./deploy.sh

# Build from modified source / China mirror
./deploy.sh --build    |    ./deploy.sh --cn-mirror
```

| Command | Action |
| --- | --- |
| `./deploy.sh update` | `git pull`, rebuild & smooth restart (volumes preserved) |
| `./deploy.sh status` | container status + health check + resource usage |
| `./deploy.sh pair` | re-print pairing link & QR code |
| `./deploy.sh logs` | live logs |

Non-interactive: `./deploy.sh --provider <id> --model <id> --api-key <key> --yes`; `--dry-run` previews without writing. Pulls GHCR prebuilt release images by default (~30 s on small VPS, auto-fallback to source build); use `--build` after editing source, `--image <ref>` for other images.

**Clients**: Web at `http://127.0.0.1:8787`; Windows Desktop & Android installers at [Latest Release](https://github.com/NaoYUN77/Piko/releases/latest) — paste or scan an `aster://pair` link to join the mesh.

## Architecture

```mermaid
flowchart TB
  clients["Web / Windows Desktop (Tauri) / Android (Kotlin+Compose)"] --> http["Fastify HTTP/SSE<br/>EasyTier mesh · only 11010 exposed"]
  http --> inbox["Two-level inbox<br/>0-token rules + Main Agent dispatch"]
  inbox --> agent["Main Agent<br/>durable session · host approval gates"]
  inbox --> worker["One-Shot Worker<br/>stateless · idempotent · TTL leases"]
  agent --> caps["Layered memory + 106 built-in tools<br/>MCP / 11 connectors / skills"]
  worker --> caps
  worker --> browser["Built-in On-Demand Browser<br/>Headful Chromium · live takeover"]
  caps --> model["Multi-model role routing<br/>12 built-in providers + custom gateways"]
  agent --> db[("SQLite<br/>agent / web / memory-fs")]
```

Single owner means serialized requests with concurrent tool calls per turn; replies persist before delivery and restarts resume from checkpoints without losing completed turns. Observability runs off-band — identifiers and latency only, never bodies or credentials.

Data directory: `agent.sqlite` (durable sessions & recovery state), `web.sqlite` (request queue & history), `memory-fs/` (layered memory & rollback snapshots).

## Local Development

Requires Node.js 24.19.0+; `cp .env.example .env` and fill in your provider's API key. All tests run offline (faux models + local SQLite).

```sh
npm ci          # install dependencies
npm run check   # typecheck
npm test        # full offline test suite
npm run build   # build
```

Run `npm run dev` for development.

## Contracts & Invariants

- [OpenAPI contract](api/three-client-v1.openapi.yaml): shared v1 HTTP/SSE schema for Web / Desktop / Android
- [Repository invariants](test/repo-invariants.test.ts): executable architecture, dependency pinning, Android & eval checks
- [CI policy gate](scripts/ci/policy-rules.json): automated PR rules, secret scanning & protected paths
- [One-click deploy script](scripts/deploy/quick-deploy.sh): GHCR pull-first deployment & Compose bootstrap

## License

Aster's first-party source code and documentation are licensed **AGPL-3.0-only** — full text in [LICENSE](LICENSE). Releases published before the license change (Apache-2.0 at the time) remain available under Apache-2.0; the change does not revoke granted licenses. Third-party components keep their own licenses.
