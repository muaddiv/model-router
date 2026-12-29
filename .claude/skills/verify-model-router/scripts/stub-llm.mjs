#!/usr/bin/env node
// Local OpenAI-compatible stub for the production LLM boundary (LLM_BASE_URL).
// Not a model. Returns canned JSON so the judge and --llm scorer can be driven
// without CLAUDE_BIN, LLM_API_KEY from a real provider, or ANTHROPIC_API_KEY.
//
// Usage: STUB_LLM_PORT_FILE=/tmp/port node stub-llm.mjs
// Env:
//   STUB_LLM_PORT        listen port (default 0 = ephemeral)
//   STUB_LLM_PORT_FILE   write the chosen port here
//   STUB_LLM_MODE        ok | http500 | badjson   (default ok)
//   STUB_JUDGE_EXTRA     JSON object merged into the default judge reply
import { createServer } from "node:http";
import { writeFileSync } from "node:fs";

const mode = process.env.STUB_LLM_MODE ?? "ok";
const extra = process.env.STUB_JUDGE_EXTRA ? JSON.parse(process.env.STUB_JUDGE_EXTRA) : {};

const titleOf = (prompt) => {
  const m = /<title>([\s\S]*?)<\/title>/.exec(prompt);
  return (m?.[1] ?? "ticket").trim() || "ticket";
};

const judgeReply = (prompt) =>
  JSON.stringify({
    type: "bug",
    effort: "xs",
    risk: "low",
    confidence: "high",
    filesTouched: 1,
    changedLines: 12,
    needsPlan: false,
    gaps: [],
    evidence: [titleOf(prompt)],
    reasoning: "Stubbed judgment for verification.",
    ...extra,
  });

const scoreReply = () =>
  JSON.stringify({
    acceptanceCriteria: { points: 2, why: "stub" },
    scopeBoundary: { points: 2, why: "stub" },
    namedFiles: { points: 2, why: "stub" },
    testability: { points: 2, why: "stub" },
    openQuestions: { points: 2, why: "stub" },
  });

const server = createServer((req, res) => {
  if (req.method !== "POST" || !req.url?.includes("/chat/completions")) {
    res.writeHead(404);
    res.end("not found");
    return;
  }
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    if (mode === "http500") {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "stubbed failure" }));
      return;
    }
    let prompt = "";
    try {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      prompt = body?.messages?.[0]?.content ?? "";
    } catch {
      prompt = "";
    }
    const content =
      mode === "badjson"
        ? "not json"
        : prompt.includes("You size a software ticket")
          ? judgeReply(prompt)
          : prompt.includes("You grade a software ticket")
            ? scoreReply()
            : "unrecognized prompt";
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
});

server.listen(Number(process.env.STUB_LLM_PORT || 0), "127.0.0.1", () => {
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  if (process.env.STUB_LLM_PORT_FILE) writeFileSync(process.env.STUB_LLM_PORT_FILE, String(port));
  process.stderr.write(`stub-llm ready ${port}\n`);
});
