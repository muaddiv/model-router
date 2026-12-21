// One-shot text completion with Haiku. Two backends, no SDK dependency:
//   cli  the local `claude` CLI, which uses your existing Claude login (no API key needed). Preferred.
//   api  the Anthropic Messages API with ANTHROPIC_API_KEY. Backup.
// Set MODEL_ROUTER_LLM=cli or api to force one; otherwise cli first, api if the cli fails or is missing.
// CLAUDE_BIN points at a specific claude binary when the one first on PATH is broken or the wrong one.
import { execFile } from "node:child_process";

export type Complete = (prompt: string) => Promise<string>;

const API_MODEL = "claude-haiku-5-5";

/** The prompt goes in on stdin so ticket text never touches argv or a shell. */
export const viaCli: Complete = (prompt) =>
  new Promise((resolve, reject) => {
    const child = execFile(
      process.env.CLAUDE_BIN ?? "claude",
      ["-p", "--model", "haiku", "--output-format", "json", "--tools", "", "--no-session-persistence", "--setting-sources", ""],
      { encoding: "utf8", timeout: 120_000, maxBuffer: 10 * 1024 * 1024 },
      (err, stdout) => {
        if (err) return reject(new Error(`claude cli failed: ${err.message}`));
        try {
          const out = JSON.parse(stdout) as { result?: unknown; is_error?: boolean };
          if (out.is_error || typeof out.result !== "string") throw new Error("no result");
          resolve(out.result);
        } catch {
          reject(new Error("claude cli returned unexpected output"));
        }
      },
    );
    child.stdin?.end(prompt);
  });

export function viaApi(fetchImpl: typeof fetch = fetch, key = process.env.ANTHROPIC_API_KEY): Complete {
  return async (prompt) => {
    if (!key) throw new Error("ANTHROPIC_API_KEY is not set");
    const res = await fetchImpl("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model: API_MODEL, max_tokens: 1000, messages: [{ role: "user", content: prompt }] }),
    });
    if (!res.ok) throw new Error(`anthropic api ${res.status}`);
    const body = (await res.json()) as { content?: { type: string; text?: string }[] };
    const text = body.content?.find((b) => b.type === "text")?.text;
    if (typeof text !== "string") throw new Error("anthropic api returned no text");
    return text;
  };
}

export function defaultComplete(mode = process.env.MODEL_ROUTER_LLM, cli: Complete = viaCli, api: Complete = viaApi()): Complete {
  if (mode === "cli") return cli;
  if (mode === "api") return api;
  return async (prompt) => {
    try {
      return await cli(prompt);
    } catch (cliErr) {
      if (!process.env.ANTHROPIC_API_KEY) throw cliErr;
      return api(prompt);
    }
  };
}
