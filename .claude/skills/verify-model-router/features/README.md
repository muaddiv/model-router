# model-router feature map

Surface is the CLI plus library. Each file: what it is, how to reach it, how to drive it, what proves it.

| Feature | File | Surface |
| --- | --- | --- |
| Readiness gate and tier routing | [route-decision.md](route-decision.md) | `src/cli.ts` |
| Risk-path tier bump | [risk-paths.md](risk-paths.md) | `src/cli.ts` |
| Mid-run escalation | [escalation.md](escalation.md) | `escalate()` via `node -e` |
| Cost estimate | [cost-estimate.md](cost-estimate.md) | `estimateCostUsd()` via `node -e` |
| Readiness scoring | [readiness.md](readiness.md) | `src/score.ts` |
