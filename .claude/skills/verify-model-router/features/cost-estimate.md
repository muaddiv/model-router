# Cost estimate

## Sub-features
`estimateCostUsd(tier, inTokens, outTokens)` from list prices; haiku is 5x above 100k input tokens.

## How to get to it (user POV)
Library only.

## Driving it with node
`node -e 'import("./src/router.ts").then(m=>console.log(m.estimateCostUsd("sonnet",80000,8000)))'` prints `0.24`.

## Gotchas
Prices are Dec 2026 list prices from the research report and will drift.
