# Eval cases

`cases.synthetic.json` is **synthetic**. The `minTier` labels are invented to exercise the harness (including deliberate under- and over-routes), not measured on real tickets. It proves the replay math, not the router's quality.

## Real cases

Build a real set from closed tickets that have a merged PR (the research report suggests 100 to 200, stratified by diff size). Each case:

```json
{
  "id": "PROJ-123",
  "workItem": { "readinessScore": 9, "filesTouched": 2, "changedLines": 40, "paths": ["src/a.ts"] },
  "minTier": "sonnet",
  "inputTokens": 80000,
  "outputTokens": 8000
}
```

- A `workItem` may also carry the judge's output as `judgment` (`type`, `effort`, `risk`, `confidence`, `gaps`, and optional scale fields `filesTouched`, `changedLines`, `needsPlan`). The router then picks the tier from it, and `Config.judgeFields` (`effort`, `effort+risk`, `full`) lets a replay ablate which fields count. The CLI does not accept `judgment`. Missing scale fields are treated as unknown, not big. Missing `needsPlan` counts as false. Judged Opus needs `needsPlan` and either `filesTouched` >= `judgeOpusFiles` (default 10) or `changedLines` >= `judgeOpusLines` (default 700). Those defaults are uncalibrated guesses in the judge's estimate units.
- `workItem` fields are the same as the CLI's. Take `filesTouched`, `changedLines` and `paths` from the merged PR's diff.
- `minTier` is the cheapest tier that passes the PR's tests. Get it by replaying the ticket on Haiku, then Sonnet, then Opus and keeping the first pass.
- Tokens come from a real run on `minTier`.

Keep a date-held-out slice of newer tickets so thresholds are never tuned on them.

```bash
node src/replay.ts eval/cases.synthetic.json
```

Reading the report: **under-routed** cases failed on the cheap tier and escalated (extra cost). **over-routed** cases passed on a tier that was more expensive than needed. Cases the router would not run (`ask-human`, `plan-first`) are excluded from cost. Cost compares against an all-Sonnet baseline that escalates to Opus only when Sonnet fails, and an oracle that always uses `minTier`.
