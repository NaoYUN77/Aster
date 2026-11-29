# ADR-0008: Sub-agent 读写分层并行化（只读并发免审批 / 写操作串行加审批）

## Status

Accepted (2026-11-29), implemented in the same change as this document. Builds on
[ADR-0005](0005-sub-agents-use-disposable-sqlite.md) and [ADR-0006](0006-sensitive-operations-suspend-in-tool-harness.md).

## Context

ADR-0005 gave every sub-agent its own disposable SQLite store and a concurrency cap, but two
problems kept real-world delegation effectively serial and permission-confused:

1. Read-only investigation sub-agents and workspace-mutating sub-agents shared one tool pool and
   one approval path, so a research branch could carry (and be prompted for) write authority it
   never needed.
2. Spawning past the concurrency cap failed with `SUBAGENT_CONCURRENCY_LIMIT`, pushing batching
   orchestration back onto the model, which degrades parallel fan-out into serial `wait` cycles.

## Decision

Sub-agents carry an explicit execution class `kind: "readonly" | "write"` (default `readonly`;
`allowWrite: true` maps to `write` for backward compatibility):

- **`readonly`** runs in the concurrent pool. Its tool pool is *statically filtered* to tools whose
  governance metadata is `authz: "read"` (falling back to the same name table the registry itself
  uses, so filter and enforcement can never disagree): write/shell tools are absent from the
  registration entirely, so neither an explicit `tools`/`extraTools` request nor `tool_search`
  discovery can reach them — such requests fail validation with `SUBAGENT_INVALID_TOOLS`. The
  approval hook is not installed at all: there is nothing the gate could act on.
- **`write`** keeps the full approval gate of ADR-0006 and serializes on the single-writer
  workspace mutex as a real queue: a second writer waits in line instead of degrading to
  no-write-authority or erroring, and its execution timeout starts only when it actually begins.
- Spawning beyond `maxConcurrent` (default 6) **queues inside the manager** instead of throwing;
  `wait_subagent` understands queued tickets. A hard ceiling of 20 active + queued still raises
  `SUBAGENT_CONCURRENCY_LIMIT`.
- A new batch tool `spawn_subagents({ tasks: [...], waitAll })` fans out read-only branches in one
  call and aggregates every branch's outcome (completed/failed/timed-out) in a single payload;
  partial failure never cancels siblings, and branches asking for write tools fail validation
  individually. Cancelling a queued sub-agent resolves it as cancelled and reclaims nothing (no
  store was ever opened).

## Consequences

- Watcher triage and multi-source research run concurrently with zero approval prompts; the main
  agent's prompt guidance now routes write work through a single serial `kind: "write"` spawn.
- Custom tools without governance metadata are treated as write tools (name-table fallback covers
  only host builtins), so read-only connector/MCP tools must declare `authz: "read"` in governance
  to be reachable from read-only sub-agents.
- The old graceful degradation (running a would-be writer without write authority) is gone: write
  work either holds the lock or waits for it.
