import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InputError, parseConfig, parseWorkItem } from "../src/validate.ts";
import { ALL_FLAGS } from "../src/flags.ts";
import { route } from "../src/router.ts";

const ok = { readinessScore: 9, filesTouched: 1, changedLines: 10 };

test("parseWorkItem accepts a valid item and rejects bad ones, listing every problem", () => {
  assert.deepEqual(parseWorkItem(ok), ok);
  assert.throws(() => parseWorkItem(null), InputError);
  assert.throws(() => parseWorkItem([]), /JSON object/);
  assert.throws(() => parseWorkItem({}), /readinessScore is required.*filesTouched is required.*changedLines is required/);
  assert.throws(() => parseWorkItem({ ...ok, readinessScore: 11 }), /<= 10/);
  assert.throws(() => parseWorkItem({ ...ok, filesTouched: -1 }), /filesTouched must be a number/);
  assert.throws(() => parseWorkItem({ ...ok, filesTouched: "3" }), /filesTouched must be a number/);
  assert.throws(() => parseWorkItem({ ...ok, paths: "a" }), /paths must be an array/);
  assert.throws(() => parseWorkItem({ ...ok, blocked: "yes" }), /blocked must be true or false/);
  assert.throws(() => parseWorkItem({ ...ok, filesTouch: 2 }), /unknown field filesTouch/);
});

test("parseConfig adds risk paths to the defaults and overrides budgets", () => {
  const cfg = parseConfig({ riskPaths: ["^infra/"], tokenBudget: { opus: 3_000_000 }, judgeOpusFiles: 8, judgeOpusLines: 400 });
  assert.equal(cfg.tokenBudget.opus, 3_000_000);
  assert.equal(cfg.tokenBudget.haiku, 150_000);
  assert.deepEqual([cfg.judgeOpusFiles, cfg.judgeOpusLines], [8, 400]);
  const full = { ...cfg, flags: ALL_FLAGS };
  const d = route({ ...ok, paths: ["infra/main.tf"] }, full);
  assert.ok(d.action === "run" && d.tier === "sonnet" && d.requiresHumanPlanApproval);
  const builtIn = route({ ...ok, paths: ["src/auth/x.ts"] }, full);
  assert.ok(builtIn.action === "run" && builtIn.requiresHumanPlanApproval);
});

test("parseConfig rejects bad config", () => {
  assert.throws(() => parseConfig({ riskPaths: ["("] }), /invalid regex/);
  assert.throws(() => parseConfig({ tokenBudget: { gpt: 1 } }), /unknown tier/);
  assert.throws(() => parseConfig({ tokenBudget: { haiku: 0 } }), /> 0/);
  assert.throws(() => parseConfig({ judgeOpusFiles: 0 }), /judgeOpusFiles must be a number > 0/);
  assert.throws(() => parseConfig({ judgeOpusLines: "1000" }), /judgeOpusLines must be a number > 0/);
  assert.throws(() => parseConfig({ nope: 1 }), /unknown config key/);
});

function cli(args: string[], stdin: string, flags = "") {
  const env = { ...process.env, MODEL_ROUTER_FLAGS: flags, CONFIGCAT_SDK_KEY: "" };
  return spawnSync("node", [join(import.meta.dirname, "../src/cli.ts"), ...args], { input: stdin, encoding: "utf8", env, cwd: mkdtempSync(join(tmpdir(), "mr-")) });
}

test("cli exits 2 with a one-line error on bad input, 0 on good", () => {
  const bad = cli([], "nope");
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /^error: stdin is not valid JSON/);
  assert.doesNotMatch(bad.stderr, /at /); // no stack trace
  assert.equal(cli([], "{}").status, 2);
  assert.equal(cli(["/no/such/file.json"], "").status, 2);
  const good = cli([], JSON.stringify(ok));
  assert.equal(good.status, 0);
  assert.equal(JSON.parse(good.stdout).tier, "sonnet"); // haikuRouting is off by default
  assert.equal(JSON.parse(cli([], JSON.stringify(ok), "haikuRouting").stdout).tier, "haiku");
});

test("cli with riskTierBump keeps a sonnet-sized risk path on sonnet", () => {
  const item = { readinessScore: 9, filesTouched: 2, changedLines: 40, paths: ["src/auth/login.ts"] };
  const r = cli([], JSON.stringify(item), "riskTierBump");
  assert.equal(r.status, 0);
  assert.equal(JSON.parse(r.stdout).tier, "sonnet");
});

test("cli --config applies a config file", () => {
  const dir = mkdtempSync(join(tmpdir(), "mr-cfg-"));
  const cfgPath = join(dir, "c.json");
  writeFileSync(cfgPath, JSON.stringify({ riskPaths: ["^infra/"] }));
  const r = cli(["--config", cfgPath], JSON.stringify({ ...ok, paths: ["infra/x.tf"] }), "haikuRouting,riskTierBump");
  assert.equal(JSON.parse(r.stdout).tier, "sonnet"); // haiku-sized, bumped one tier by the config's risk path
  assert.equal(cli(["--config"], JSON.stringify(ok)).status, 2);
  writeFileSync(cfgPath, "{");
  assert.equal(cli(["--config", cfgPath], JSON.stringify(ok)).status, 2);
});
