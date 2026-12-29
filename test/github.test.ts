import { test } from "node:test";
import assert from "node:assert/strict";
import { GitHub, looksLikeGitHubToken, NO_TOKEN_MESSAGE, resolveGitHubToken } from "../eval/github.ts";

test("looksLikeGitHubToken rejects gh usage text and accepts a compact token", () => {
  assert.equal(looksLikeGitHubToken('unknown command "token" for "gh auth"'), false);
  assert.equal(looksLikeGitHubToken("gho_from_gh"), true);
  assert.equal(looksLikeGitHubToken(`ghs_${"a".repeat(380)}`), true);
});

test("resolveGitHubToken prefers GITHUB_TOKEN over gh", async () => {
  const token = await resolveGitHubToken({ GITHUB_TOKEN: "env-token-value" }, async () => ({ stdout: "gho_from_gh\n", code: 0 }));
  assert.equal(token, "env-token-value");
});

test("resolveGitHubToken ignores gh usage text and a non-zero exit", async () => {
  const usage = await resolveGitHubToken({}, async () => ({
    stdout: 'unknown command "token" for "gh auth"\n\nUsage:  gh auth <command>',
    code: 1,
  }));
  assert.equal(usage, undefined);
  const zeroButUsage = await resolveGitHubToken({}, async () => ({
    stdout: 'unknown command "token" for "gh auth"',
    code: 0,
  }));
  assert.equal(zeroButUsage, undefined);
  const ok = await resolveGitHubToken({}, async () => ({ stdout: "gho_from_gh\n", code: 0 }));
  assert.equal(ok, "gho_from_gh");
});

test("GitHub GraphQL fails fast when requireToken is set and no token is present", async () => {
  const gh = new GitHub({ requireToken: true, fetchImpl: async () => new Response("nope"), sleep: async () => {} });
  await assert.rejects(() => gh.graphql("query { x }"), new RegExp(NO_TOKEN_MESSAGE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});

test("GitHub retries after a rate-limit response, logs the wait, and never puts a body on a GET", async () => {
  const calls: { url: string; method?: string }[] = [];
  const logs: string[] = [];
  let n = 0;
  const fetchImpl: typeof fetch = async (url, init) => {
    calls.push({ url: String(url), method: init?.method });
    n++;
    if (n === 1) {
      return new Response("slow down", { status: 429, headers: { "retry-after": "0" } });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "x-ratelimit-remaining": "10" } });
  };
  const gh = new GitHub({ token: "validtoken", fetchImpl, sleep: async () => {}, now: () => 0, log: (m) => logs.push(m) });
  const body = await gh.rest<{ ok: boolean }>("repos/example/example");
  assert.equal(body.ok, true);
  assert.equal(calls.length, 2);
  assert.equal(calls[0]?.method, "GET");
  assert.ok(logs.some((l) => /waiting/.test(l)));
});

test("a rate-limit wait is capped at 60 seconds", async () => {
  const waits: number[] = [];
  let n = 0;
  const fetchImpl: typeof fetch = async () => {
    n++;
    if (n === 1) {
      return new Response("slow down", { status: 429, headers: { "retry-after": "3600" } });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "x-ratelimit-remaining": "10" } });
  };
  const gh = new GitHub({
    token: "validtoken",
    fetchImpl,
    sleep: async (ms) => {
      waits.push(ms);
    },
    now: () => 0,
    log: () => {},
  });
  await gh.rest("repos/example/example");
  assert.deepEqual(waits, [60_000]);
});

test("GraphQL errors surface as thrown errors", async () => {
  const fetchImpl: typeof fetch = async () =>
    new Response(JSON.stringify({ errors: [{ message: "nope" }] }), { status: 200, headers: { "x-ratelimit-remaining": "9" } });
  const gh = new GitHub({ token: "validtoken", fetchImpl, sleep: async () => {} });
  await assert.rejects(() => gh.graphql("query { x }"), /nope/);
});
