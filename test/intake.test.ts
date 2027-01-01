import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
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

test("a ready issue routes to sonnet because size is unknown and two files are named", async () => {
  const r = await decide(good);
  assert.equal(r.decision.action, "run");
  assert.ok(r.decision.action === "run" && r.decision.tier === "sonnet");
  assert.ok(r.comment.startsWith(MARKER));
  assert.match(r.comment, /Route to `sonnet`/);
});

test("unknown size never routes to haiku, even for a perfect one-file ticket", async () => {
  const r = await decide({ ...good, body: good.body.replace("src/http/client.ts and src/http/config.ts", "src/http/client.ts") });
  assert.ok(r.decision.action === "run" && r.decision.tier === "sonnet");
});

test("with the flags off, a vague issue is still scored and routed, with no questions", async () => {
  const r = await decide({ number: 1, title: "Make it better", body: null });
  assert.equal(r.decision.action, "run");
  assert.match(r.comment, /Route to `sonnet`/);
  assert.match(r.comment, /Readiness \d\/10/);
  assert.doesNotMatch(r.comment, /Needs a human|Please answer/);
});

test("a vague issue asks a human and lists questions when askHuman is on", async () => {
  const r = await decide({ number: 1, title: "Make it better", body: null }, on);
  assert.equal(r.decision.action, "ask-human");
  assert.match(r.comment, /Needs a human/);
  assert.match(r.comment, /acceptance criteria/);
});

test("a TBD blocks even a detailed ticket", async () => {
  const r = await decide({ ...good, body: `${good.body}\nName is TBD.` }, on);
  assert.equal(r.decision.action, "ask-human");
});

test("a risk path needs plan approval only when humanPlanApproval is on", async () => {
  const issue = { ...good, body: `${good.body}\nAlso touch src/auth/session.ts.` };
  assert.match((await decide(issue, on)).comment, /human must approve the plan/);
  assert.doesNotMatch((await decide(issue)).comment, /human must approve the plan/);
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
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, GITHUB_REPOSITORY: "o/r", MODEL_ROUTER_OFF: "llmScoring", CONFIGCAT_SDK_KEY: "", ...extraEnv },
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

// ---- judge path (llmScoring is on by default) ----
const judging = defaultConfig;
const judgeOff = { ...defaultConfig, flags: { ...defaultConfig.flags, llmScoring: false } };
const stats = { files: 40, lines: 9000, packages: 1, languages: ["ts", "md"] };
const verdict = (o: Record<string, unknown> = {}) =>
  JSON.stringify({ type: "bug", effort: "xs", risk: "low", confidence: "high", gaps: [], evidence: ["Rename the retry flag"], reasoning: "One rename.", ...o });
const stub = (reply: string) => ({ complete: async () => reply, stats });

test("llmScoring off: the judge is never called and the comment has no judge text", async () => {
  let called = false;
  const r = await decide(good, judgeOff, { complete: async () => { called = true; return verdict(); }, stats });
  assert.equal(called, false);
  assert.doesNotMatch(r.comment, /Judge|Judged/);
  assert.match(r.comment, /Readiness \d+\/10 from ticket text/);
});

test("llmScoring on: the judge's verdict picks the tier and the comment shows it", async () => {
  const flags = { ...judging.flags, haikuRouting: true };
  const r = await decide(good, { ...judging, flags }, stub(verdict({ gaps: [{ what: "which release?", kind: "discoverable" }] })));
  assert.ok(r.decision.action === "run" && r.decision.tier === "haiku");
  assert.ok(r.comment.startsWith(MARKER));
  assert.match(r.comment, /type `bug`, effort `xs`, risk `low`, confidence `high`, scale unavailable/);
  assert.match(r.comment, /One rename\./);
  assert.match(r.comment, /- which release\? \(discoverable\)/);
  assert.match(r.comment, /Repo: 40 files, 9,000 lines/);
  assert.doesNotMatch(r.comment, /Judge unavailable|Readiness \d/);
  const sonnet = await decide(good, judging, stub(verdict())); // haikuRouting still off
  assert.ok(sonnet.decision.action === "run" && sonnet.decision.tier === "sonnet");
});

test("llmScoring on: three agreeing signals go to opus, and a needs_decision gap asks a human when askHuman is on", async () => {
  const big = await decide(good, judging, stub(verdict({ effort: "l", risk: "high", filesTouched: 10, changedLines: 40, needsPlan: true })));
  assert.ok(big.decision.action === "run" && big.decision.tier === "opus");
  assert.match(big.comment, /files `10`, lines `40`, needsPlan `true`/);
  const almost = await decide(good, judging, stub(verdict({ effort: "l", filesTouched: 3, changedLines: 149, needsPlan: true })));
  assert.ok(almost.decision.action === "run" && almost.decision.tier === "sonnet");
  const medium = await decide(good, judging, stub(verdict({ effort: "m", risk: "elevated", confidence: "low" })));
  assert.ok(medium.decision.action === "run" && medium.decision.tier === "sonnet");
  const flags = { ...judging.flags, askHuman: true };
  const stuck = await decide(good, { ...judging, flags }, stub(verdict({ confidence: "low", gaps: [{ what: "REST or gRPC?", kind: "needs_decision" }] })));
  assert.equal(stuck.decision.action, "ask-human");
  assert.match(stuck.comment, /Please answer:\n- REST or gRPC\?/);
});

test("model text in the comment is one line with no live @mentions", async () => {
  const r = await decide(good, judging, stub(verdict({ reasoning: "ping @someone\nnow", gaps: [{ what: "ask @team", kind: "discoverable" }] })));
  assert.doesNotMatch(r.comment, /@(?!\u200b)/);
  assert.match(r.comment, /ping @\u200bsomeone now/);
});

test("GitHub intake uses model-router.config.json so judgeOpusFiles=10 keeps a 4-file judged ticket on sonnet", async () => {
  const reply = JSON.stringify({
    type: "bug", effort: "l", risk: "low", confidence: "high",
    filesTouched: 4, changedLines: 40, needsPlan: true,
    gaps: [], evidence: ["Rename the retry flag"], reasoning: "Four files, needs a plan.",
  });
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: reply } }] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const dir = mkdtempSync(join(tmpdir(), "mr-intake-cfg-"));
  writeFileSync(join(dir, "model-router.config.json"), JSON.stringify({ judgeOpusFiles: 10 }));
  const ev = join(dir, "event.json");
  writeFileSync(ev, JSON.stringify({ issue: good, repository: { full_name: "o/r" } }));
  try {
    const r = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn("node", [join(import.meta.dirname, "../src/intake-github.ts"), "--dry-run", ev], {
        cwd: dir,
        env: {
          ...process.env,
          GITHUB_REPOSITORY: "o/r",
          CONFIGCAT_SDK_KEY: "",
          MODEL_ROUTER_OFF: "",
          MODEL_ROUTER_FLAGS: "",
          MODEL_ROUTER_LLM: "llm",
          MODEL_ROUTER_CONFIG: "",
          LLM_API_KEY: "stub",
          LLM_BASE_URL: `http://127.0.0.1:${port}`,
          LLM_MODEL: "stub",
        },
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (c) => { stdout += c; });
      child.stderr.on("data", (c) => { stderr += c; });
      child.on("error", reject);
      child.on("close", (status) => resolve({ status, stdout, stderr }));
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Judged by a model/);
    assert.match(r.stdout, /files `4`/);
    assert.match(r.stdout, /needsPlan `true`/);
    assert.match(r.stdout, /Route to `sonnet`/);
  } finally {
    server.close();
  }
});

test("GitHub intake with no config file keeps the default judged Opus cutoff", async () => {
  const reply = JSON.stringify({
    type: "bug", effort: "l", risk: "low", confidence: "high",
    filesTouched: 4, changedLines: 40, needsPlan: true,
    gaps: [], evidence: ["Rename the retry flag"], reasoning: "Four files, needs a plan.",
  });
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: reply } }] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const dir = mkdtempSync(join(tmpdir(), "mr-intake-nocfg-"));
  const ev = join(dir, "event.json");
  writeFileSync(ev, JSON.stringify({ issue: good, repository: { full_name: "o/r" } }));
  try {
    const r = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn("node", [join(import.meta.dirname, "../src/intake-github.ts"), "--dry-run", ev], {
        cwd: dir,
        env: {
          ...process.env,
          GITHUB_REPOSITORY: "o/r",
          CONFIGCAT_SDK_KEY: "",
          MODEL_ROUTER_OFF: "",
          MODEL_ROUTER_FLAGS: "",
          MODEL_ROUTER_LLM: "llm",
          MODEL_ROUTER_CONFIG: "",
          LLM_API_KEY: "stub",
          LLM_BASE_URL: `http://127.0.0.1:${port}`,
          LLM_MODEL: "stub",
        },
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (c) => { stdout += c; });
      child.stderr.on("data", (c) => { stderr += c; });
      child.on("error", reject);
      child.on("close", (status) => resolve({ status, stdout, stderr }));
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Judged by a model/);
    assert.match(r.stdout, /Route to `opus`/);
  } finally {
    server.close();
  }
});

test("GitHub intake exits 2 with a one-line error on a bad config file", () => {
  const dir = mkdtempSync(join(tmpdir(), "mr-intake-badcfg-"));
  writeFileSync(join(dir, "model-router.config.json"), "{");
  const ev = join(dir, "event.json");
  writeFileSync(ev, JSON.stringify({ issue: good, repository: { full_name: "o/r" } }));
  const r = spawnSync("node", [join(import.meta.dirname, "../src/intake-github.ts"), "--dry-run", ev], {
    encoding: "utf8",
    cwd: dir,
    env: { ...process.env, GITHUB_REPOSITORY: "o/r", CONFIGCAT_SDK_KEY: "", MODEL_ROUTER_OFF: "", MODEL_ROUTER_CONFIG: "" },
  });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /^error: config model-router\.config\.json is not valid JSON/);
  assert.equal(r.stderr.trim().split("\n").length, 1);
});

test("llmScoring on: any judge failure falls back to the keyword scorer and says so", async () => {
  const keyword = await decide(good);
  for (const deps of [stub("not json"), stub(verdict({ effort: "huge" })), { complete: async () => { throw new Error("429"); } }, undefined]) {
    const r = await decide(good, judging, deps);
    assert.match(r.comment, /Judge unavailable, used the keyword scorer\./);
    assert.deepEqual(r.decision, keyword.decision);
    assert.deepEqual(r.workItem, keyword.workItem);
    assert.ok(r.comment.startsWith(MARKER));
    assert.match(r.comment, /Readiness \d+\/10 from ticket text/);
  }
});
