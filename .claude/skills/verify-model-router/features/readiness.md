# Readiness scoring

## Sub-features
`node src/score.ts [ticket.json]` scores a ticket `{title, body, repoLinked?}` on five criteria worth 0-2 each (acceptance criteria, scope boundary, named files, testability, open questions). Any zero caps the total at 7. A TBD marker or `repoLinked:false` sets `blocked`. Output `readinessScore` and `blocked` are the router's inputs.

## How to get to it (user POV)
Pass a ticket's title and body as JSON on stdin or as a file path.

## Driving it with the CLI
`echo '{"title":"Make it better","body":"The app feels slow"}' | node src/score.ts` gives a low score. `verify.sh` runs a strong ticket (10), a vague one, a capped one and a blocked one.

## Gotchas
- Pure text heuristics: a bare `Node.js` counts as a file path, and a ticket can game the rubric with keywords.
- It does not estimate files touched or changed lines, so it cannot produce a full work item alone.
