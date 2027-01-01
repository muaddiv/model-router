# LLM judge

## Sub-features

- Behind `llmScoring` (off by default). Intake then calls `judgeTicket` once.
- Reply fields: type, effort, risk, confidence, gaps, optional `filesTouched`, `changedLines`, `needsPlan`.
- Judged Opus: any 3 of `needsPlan`, effort `l`/`xl`, files >= `judgeOpusFiles` 4, lines >= `judgeOpusLines` 150, 3 gaps, type not `bug`. Low confidence does not bump to Opus. High risk only lifts Haiku to Sonnet. Feature/refactor floor at Sonnet.
- Judge failure (backend error, invalid reply): keyword scorer, comment line `Judge unavailable, used the keyword scorer.`
- With `askHuman` on, a `needs_decision` gap -> `ask-human`. With `planFirst` on, low confidence, any gap, or `needsPlan` -> `plan-first`. Default flags skip both gates.
- Kill switches can disable each backend.

## How to get to it (user POV)

`MODEL_ROUTER_FLAGS=llmScoring node src/intake-github.ts --dry-run event.json` with a working backend. Owner Mac: set `CLAUDE_BIN` to the logged-in `claude`.

## Driving it with the CLI

This environment has no model backend. Drive the production HTTP boundary with the stub:

```bash
# verify.sh starts scripts/stub-llm.mjs and sets:
# MODEL_ROUTER_FLAGS=llmScoring MODEL_ROUTER_LLM=llm
# LLM_API_KEY=stub LLM_BASE_URL=http://127.0.0.1:<port>/v1 LLM_MODEL=stub
```

Cases: `judge-stub-ok`, `judge-stub-opus`, `judge-stub-lowconf`, `judge-fallback` (stub HTTP 500), `judge-nobackend-fallback`. If no `claude`, `CLAUDE_BIN`, real provider key, or `ANTHROPIC_API_KEY` is present, `judge-real-model` is `UNREACHABLE`. The runner never claims a real-model run.

Owner-run real model (do not claim it happened here):

```bash
CLAUDE_BIN=/path/to/claude MODEL_ROUTER_FLAGS=llmScoring node src/intake-github.ts --dry-run event.json
```

## Gotchas

- Stub success is harness proof, not judge quality.
- Evidence quotes must appear in the ticket or confidence drops one step.
- CLI cannot submit a judgment. Use intake or `route()`.
- Real Carbon calibration of the judge was done on the owner's machine via Claude CLI, not in this VM.
