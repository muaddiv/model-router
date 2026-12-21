import { test } from "node:test";
import assert from "node:assert/strict";
import { extractPaths, scoreTicket } from "../src/readiness.ts";

const good = {
  title: "Rename the retry flag",
  body: `Rename \`retryCount\` to \`maxRetries\` in src/http/client.ts and src/http/config.ts.

## Acceptance criteria
- [ ] The config key is maxRetries
- [ ] Old key still works with a warning

## Out of scope
Changing retry timing.

Run \`npm test\` to check.`,
};

test("a well specified ticket scores 10", () => {
  const r = scoreTicket(good);
  assert.equal(r.score, 10);
  assert.equal(r.blocked, false);
});

test("a vague ticket scores low", () => {
  const r = scoreTicket({ title: "Make it better", body: "The app feels slow" });
  assert.ok(r.score <= 3, `score ${r.score}`);
});

test("a zero criterion caps the score at 7 even when the rest is perfect", () => {
  const r = scoreTicket({ ...good, body: good.body.replace(/## Out of scope\nChanging retry timing\./, "") });
  assert.equal(r.criteria.scopeBoundary.points, 0);
  assert.equal(r.score, 7);
});

test("TBD marks the ticket blocked and zeroes open questions", () => {
  const r = scoreTicket({ ...good, body: `${good.body}\nWhich name to use is TBD.` });
  assert.equal(r.criteria.openQuestions.points, 0);
  assert.equal(r.blocked, true);
});

test("repoLinked false blocks; undefined does not", () => {
  assert.equal(scoreTicket({ ...good, repoLinked: false }).blocked, true);
  assert.equal(scoreTicket(good).blocked, false);
});

test("extractPaths finds paths and ignores URLs", () => {
  assert.deepEqual(extractPaths("see https://example.com/a/b.html and src/a.ts, README.md"), ["src/a.ts", "README.md"]);
  assert.deepEqual(extractPaths("no files here"), []);
});

test("question mark alone is a partial", () => {
  assert.equal(scoreTicket({ title: "x", body: "Why does it fail?" }).criteria.openQuestions.points, 1);
});
