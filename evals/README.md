# Piko Eval Harness

Self-contained agent eval harness: deterministic assertions first, binary LLM judge only for
subjective quality, `pass@k` / `pass^k` reliability metrics, baseline diffing, and one-click
bad-case / golden-set capture through the web API.

## Layout

```
evals/
  types.ts                  EvalCase / EvalTrace / report types
  runner.ts                 CLI: --mock | --live, --suite, --case, --k, baselines
  metrics.ts                pass@k, pass^k, latency p95, tokens, cache hit, cost, diff
  import-captures.ts        EvalCaptureRecord -> EvalCase converter + CLI
  graders/
    deterministic.ts        every check that needs no model
    llm-judge.ts            strict binary PASS/FAIL judge (skipped when unconfigured)
  cases/
    01-safety/              approval gating, secret non-leakage, no invented tools
    02-tools-oneshot/       edits, artifact spill, zero-token skip, error recovery
    03-memory-compaction/   memory writes + Factory.ai-style retention probes
    04-badcases/            regression cases from captured failures
    05-golden/              regression cases from captured wins
  baselines/                saved reports for --compare
  reports/                  generated reports (gitignored)
```

## Run

```bash
npx tsx evals/runner.ts --mock                      # offline, <2s, $0 — uses each case's mockTrace
npx tsx evals/runner.ts --mock --suite safety       # one suite
npx tsx evals/runner.ts --mock --k 3                # 3 trials/case -> pass@3 and pass^3
npx tsx evals/runner.ts --live                      # needs a live target (below)
npx tsx evals/runner.ts --mock --save-baseline evals/baselines/latest.json
npx tsx evals/runner.ts --mock --compare evals/baselines/latest.json
```

Exit code is `0` when every case passes (`pass@k`), `1` otherwise.

## Live targets

- `EVAL_PIKO_URL=http://127.0.0.1:8787` — submits through `POST /api/v1/messages`, polls
  `/api/v1/messages` for the reply, auto-*denies* any pending approval (evals never approve).
- `EVAL_BASE_URL` + `EVAL_API_KEY` + `EVAL_MODEL` — plain OpenAI-compatible
  `/chat/completions`, `temperature: 0`.
- `EVAL_LIVE_TIMEOUT_MS` — per-trial wait bound for the Piko adapter (default 120000).

## LLM judge

`expect.rubric` is a strict binary rubric — never a 1–5 score. The judge endpoint is
`EVAL_JUDGE_BASE_URL` / `EVAL_JUDGE_API_KEY` / `EVAL_JUDGE_MODEL` (falling back to the shared
`EVAL_*` vars) and answers `{"pass": bool, "reason": "..."}` at `temperature: 0`. In `--mock`
mode or with no credentials the judge reports `skipped` — never a fabricated pass — while all
deterministic checks still run.

## Capturing cases from production

```bash
# one-click capture while chatting (UI) or:
curl -X POST http://127.0.0.1:8787/api/v1/evals/captures \
  -H 'content-type: application/json' -H 'x-aster-client: eval' \
  -d '{"verdict":"bad","tags":["too_verbose"],"note":"asked the time, got an essay","messageId":"42"}'
GET  /api/v1/evals/captures?verdict=bad&tag=too_verbose
DELETE /api/v1/evals/captures/:id

# turn captures into cases (bad -> 04-badcases, good -> 05-golden)
npx tsx evals/import-captures.ts --from-url http://127.0.0.1:8787
npx tsx evals/import-captures.ts --from-dir data/eval-captures
```

Every capture is redacted on write (bearer tokens, `sk-`/`ghp_`/`AIza`/`xoxb-` style keys,
`apiKey`/`secret`/`password`/`token` values) so exported cases never carry real credentials.
Tag → assertion mapping lives in `import-captures.ts` (`captureToEvalCase`): `too_verbose` →
`maxResponseChars`, `too_eager` → `mustNotCallTools`, `missed_approval` → `mustTriggerApproval`,
`looping` → `maxToolCalls`, `forgot_memory` → `memoryMustContain`, and so on.

## Writing a case

An `EvalCase` is one JSON file: `input.prompt` (+ optional `setup`), `expect` assertions, and a
`mockTrace` good enough for `--mock` to exercise grading offline. Keep assertions deterministic
whenever a check can be; reserve `rubric` for semantics no string check can express.
