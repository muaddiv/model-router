import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decide, MARKER } from "../src/intake.ts";
import { ALL_FLAGS } from "../src/flags.ts";
import { defaultConfig } from "../src/router.ts";

const on = { ...defaultConfig, flags: ALL_FLAGS };

const good = {
  number: 7,
  title: "Rename the retry flag",
  body: `Rename \`retryCount\` to \`maxRetries\` in src/http/client.ts and src/http/config.ts.

## Acceptance criteria
- [ ] The config key is maxRetries
- [ ] Old key still works with a warning

## Out of scope
Changing retry timing.

Run \`npm test\` to check.`,
};

test("a ready issue routes to sonnet because size is unknown and two files are named", () => {
  const r = decide(good);
  assert.equal(r.decision.action, "run");
  assert.ok(r.decision.action === "run" && r.decision.tier === "sonnet");
  assert.ok(r.comment.startsWith(MARKER));
  assert.match(r.comment, /Route to `sonnet`/);
});

test("unknown size never routes to haiku, even for a perfect one-file ticket", () => {
  const r = decide({ ...good, body: good.body.replace("src/http/client.ts and src/http/config.ts", "src/http/client.ts") });
  assert.ok(r.decision.action === "run" && r.decision.tier === "sonnet");
});

test("with the flags off, a vague issue is still scored and routed, with no questions", () => {
  const r = decide({ number: 1, title: "Make it better", body: null });
  assert.equal(r.decision.action, "run");
  assert.match(r.comment, /Route to `sonnet`/);
  assert.match(r.comment, /Readiness \d\/10/);
  assert.doesNotMatch(r.comment, /Needs a human|Please answer/);
});

test("a vague issue asks a human and lists questions when askHuman is on", () => {
  const r = decide({ number: 1, title: "Make it better", body: null }, on);
  assert.equal(r.decision.action, "ask-human");
  assert.match(r.comment, /Needs a human/);
  assert.match(r.comment, /acceptance criteria/);
});

test("a TBD blocks even a detailed ticket", () => {
  const r = decide({ ...good, body: `${good.body}\nName is TBD.` }, on);
  assert.equal(r.decision.action, "ask-human");
});

test("a risk path needs plan approval only when humanPlanApproval is on", () => {
  const issue = { ...good, body: `${good.body}\nAlso touch src/auth/session.ts.` };
  assert.match(decide(issue, on).comment, /human must approve the plan/);
  assert.doesNotMatch(decide(issue).comment, /human must approve the plan/);
});

// A stub `gh` records its arguments, so the CLI can be driven without network access.
function runCli(extraArgs: string[], existingComments: unknown[], extraEnv: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "mr-gh-"));
  const log = join(dir, "calls.log");
  writeFileSync(join(dir, "gh"), `#!/bin/sh\necho "$@" >> "${log}"\ncase "$*" in *--paginate*) cat <<'JSON'\n${JSON.stringify(existingComments)}\nJSON\n;; esac\n`);
  chmodSync(join(dir, "gh"), 0o755);
  const ev = join(dir, "event.json");
  writeFileSync(ev, JSON.stringify({ issue: good, repository: { full_name: "o/r" } }));
  const r = spawnSync("node", [join(import.meta.dirname, "../src/intake-github.ts"), ev, ...extraArgs], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, GITHUB_REPOSITORY: "o/r", MODEL_ROUTER_OFF: "", CONFIGCAT_SDK_KEY: "", ...extraEnv },
  });
  let calls = "";
  try { calls = readFileSync(log, "utf8"); } catch { /* no gh call */ }
  return { r, calls };
}

test("--dry-run prints the comment and never calls gh", () => {
  const { r, calls } = runCli(["--dry-run"], []);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /Route to `sonnet`/);
  assert.equal(calls, "");
});

test("posts a new comment when ours is absent, updates it when present", () => {
  const first = runCli([], [{ id: 1, body: "someone else" }]);
  assert.equal(first.r.status, 0, first.r.stderr);
  assert.match(first.calls, /--method POST repos\/o\/r\/issues\/7\/comments -f body=<!-- model-router -->/);
  const second = runCli([], [{ id: 42, body: `${MARKER}\nold` }]);
  assert.match(second.calls, /--method PATCH repos\/o\/r\/issues\/comments\/42/);
});

test("bad event exits 1 without calling gh", () => {
  const dir = mkdtempSync(join(tmpdir(), "mr-bad-"));
  const ev = join(dir, "e.json");
  writeFileSync(ev, "{}");
  const r = spawnSync("node", [join(import.meta.dirname, "../src/intake-github.ts"), ev], { encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /^error: event has no issue/);
});

test("the githubIntake kill switch makes the workflow script exit 0 without calling gh", () => {
  const { r, calls } = runCli([], [], { MODEL_ROUTER_OFF: "githubIntake" });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /githubIntake feature flag is off/);
  assert.equal(calls, "");
});
