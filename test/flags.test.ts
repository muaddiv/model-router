import { test } from "node:test";
import assert from "node:assert/strict";
import { loadFlags, NO_FLAGS, type Remote } from "../src/flags.ts";

const none: Remote = async () => ({});

test("with no env and no flag service, every flag is off", async () => {
  assert.deepEqual(await loadFlags({}, none), NO_FLAGS);
  assert.deepEqual(await loadFlags({}), NO_FLAGS); // no CONFIGCAT_SDK_KEY: the real reader is never called
});

test("MODEL_ROUTER_FLAGS turns on the listed flags only, tolerating spaces and unknown names", async () => {
  assert.deepEqual(await loadFlags({ MODEL_ROUTER_FLAGS: " askHuman , nope" }, none), { askHuman: true, planFirst: false });
});

test("the flag service turns flags on, and the env list adds to it", async () => {
  const remote: Remote = async () => ({ planFirst: true });
  assert.deepEqual(await loadFlags({}, remote), { askHuman: false, planFirst: true });
  assert.deepEqual(await loadFlags({ MODEL_ROUTER_FLAGS: "askHuman" }, remote), { askHuman: true, planFirst: true });
});

test("only a real boolean true counts, so a mistyped ConfigCat flag stays off", async () => {
  const remote: Remote = async () => ({ askHuman: "true", planFirst: 1 });
  assert.deepEqual(await loadFlags({}, remote), NO_FLAGS);
});

test("a flag service failure leaves flags off, warns once, and does not throw", async () => {
  const seen: string[] = [];
  const orig = console.error;
  console.error = (m: string) => void seen.push(m);
  try {
    const flags = await loadFlags({ MODEL_ROUTER_FLAGS: "planFirst" }, async () => { throw new Error("network down"); });
    assert.deepEqual(flags, { askHuman: false, planFirst: true }); // the env override still applies
  } finally {
    console.error = orig;
  }
  assert.equal(seen.length, 1);
  assert.match(seen[0]!, /network down/);
});
