import { test } from "node:test";
import assert from "node:assert/strict";
import { loadFlags, DEFAULT_FLAGS, type Remote } from "../src/flags.ts";

const none: Remote = async () => ({});

test("with no env and no flag service, opt-in flags are off and kill switches are on", async () => {
  assert.deepEqual(await loadFlags({}, none), DEFAULT_FLAGS);
  assert.deepEqual(await loadFlags({}), DEFAULT_FLAGS); // no CONFIGCAT_SDK_KEY: the real reader is never called
});

test("MODEL_ROUTER_FLAGS turns on the listed flags only, tolerating spaces and unknown names", async () => {
  assert.deepEqual(await loadFlags({ MODEL_ROUTER_FLAGS: " askHuman , nope" }, none), { ...DEFAULT_FLAGS, askHuman: true });
});

test("the flag service turns flags on, and the env list adds to it", async () => {
  const remote: Remote = async () => ({ planFirst: true });
  assert.deepEqual(await loadFlags({}, remote), { ...DEFAULT_FLAGS, planFirst: true });
  assert.deepEqual(await loadFlags({ MODEL_ROUTER_FLAGS: "askHuman" }, remote), { ...DEFAULT_FLAGS, askHuman: true, planFirst: true });
});

test("only a real boolean true counts, so a mistyped ConfigCat flag stays off", async () => {
  const remote: Remote = async () => ({ askHuman: "true", planFirst: 1 });
  assert.deepEqual(await loadFlags({}, remote), DEFAULT_FLAGS);
});

test("a flag service failure leaves opt-in flags off, warns once, and does not throw", async () => {
  const seen: string[] = [];
  const orig = console.error;
  console.error = (m: string) => void seen.push(m);
  try {
    const flags = await loadFlags({ MODEL_ROUTER_FLAGS: "planFirst" }, async () => { throw new Error("network down"); });
    assert.deepEqual(flags, { ...DEFAULT_FLAGS, planFirst: true }); // the env override still applies
  } finally {
    console.error = orig;
  }
  assert.equal(seen.length, 1);
  assert.match(seen[0]!, /network down/);
});

test("kill switches are on by default and when the flag service is down or silent", async () => {
  const on = { githubIntake: true, llmBackend: true, claudeCliBackend: true, anthropicApiBackend: true };
  assert.deepEqual(pick(await loadFlags({}, none)), on);
  assert.deepEqual(pick(await loadFlags({}, async () => { throw new Error("down"); })), on);
  assert.deepEqual(pick(await loadFlags({}, async () => ({ llmBackend: "false", githubIntake: 0 }))), on); // mistyped: stays on
});

test("a kill switch goes off from ConfigCat false or MODEL_ROUTER_OFF, and only that one", async () => {
  const f = await loadFlags({ MODEL_ROUTER_OFF: " llmBackend ,nope" }, async () => ({ githubIntake: false }));
  assert.deepEqual(pick(f), { githubIntake: false, llmBackend: false, claudeCliBackend: true, anthropicApiBackend: true });
  assert.equal((await loadFlags({ MODEL_ROUTER_OFF: "llmScoring" }, none)).llmScoring, false); // the judge can be switched off
});

test("MODEL_ROUTER_FLAGS cannot be used to switch a kill switch off, and MODEL_ROUTER_OFF does not enable opt-in flags", async () => {
  assert.equal((await loadFlags({ MODEL_ROUTER_FLAGS: "githubIntake" }, none)).githubIntake, true);
  assert.equal((await loadFlags({ MODEL_ROUTER_OFF: "askHuman" }, none)).askHuman, false);
});

const pick = (f: Awaited<ReturnType<typeof loadFlags>>) => ({
  githubIntake: f.githubIntake, llmBackend: f.llmBackend, claudeCliBackend: f.claudeCliBackend, anthropicApiBackend: f.anthropicApiBackend,
});
