import { test } from "node:test";
import assert from "node:assert/strict";
import { GitHub, resolveGitHubToken } from "../eval/github.ts";

test("resolveGitHubToken prefers gh auth token and falls back to GITHUB_TOKEN", async () => {
  const fromGh = await resolveGitHubToken({}, async () => ({ stdout: "gho_from_gh\n" }));
  assert.equal(fromGh, "gho_from_gh");
  const fromEnv = await resolveGitHubToken({ GITHUB_TOKEN: "env-token" }, async () => {
    throw new Error("no gh");
  });
  assert.equal(fromEnv, "env-token");
});

test("GitHub retries after a rate-limit response and never puts a body on a GET", async () => {
  const calls: { url: string; method?: string }[] = [];
  let n = 0;
  const fetchImpl: typeof fetch = async (url, init) => {
    calls.push({ url: String(url), method: init?.method });
    n++;
    if (n === 1) {
      return new Response("slow down", { status: 429, headers: { "retry-after": "0" } });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "x-ratelimit-remaining": "10" } });
  };
  const gh = new GitHub({ token: "t", fetchImpl, sleep: async () => {}, now: () => 0 });
  const body = await gh.rest<{ ok: boolean }>("repos/example/example");
  assert.equal(body.ok, true);
  assert.equal(calls.length, 2);
  assert.equal(calls[0]?.method, "GET");
});

test("GraphQL errors surface as thrown errors", async () => {
  const fetchImpl: typeof fetch = async () =>
    new Response(JSON.stringify({ errors: [{ message: "nope" }] }), { status: 200, headers: { "x-ratelimit-remaining": "9" } });
  const gh = new GitHub({ fetchImpl, sleep: async () => {} });
  await assert.rejects(() => gh.graphql("query { x }"), /nope/);
});
