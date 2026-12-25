// One-shot text completion. Three backends, no SDK dependency:
//   groq  any OpenAI-compatible chat API with LLM_API_KEY (GROQ_API_KEY still works). Defaults to Groq's free tier
//         (openai/gpt-oss-120b); set LLM_BASE_URL and LLM_MODEL to use OpenAI, OpenRouter, Together, a local server, etc.
//         The id stays "groq" so MODEL_ROUTER_LLM=groq and the groqBackend flag keep working.
//   cli   the local `claude` CLI (Haiku), which uses your existing Claude login. Needs a logged-in machine.
//   api   the Anthropic Messages API (Haiku) with ANTHROPIC_API_KEY. Paid backup.
// Set MODEL_ROUTER_LLM=groq, cli or api to force one; otherwise each backend with a key is tried in that order,
// with cli always in the list, and the first failure is rethrown if all fail.
// CLAUDE_BIN points at a specific claude binary when the one first on PATH is broken or the wrong one.
import { execFile } from "node:child_process";
import { DEFAULT_FLAGS, type Flags } from "./flags.ts";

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

const DEFAULT_BASE_URL = "https://api.groq.com/openai/v1";
const DEFAULT_MODEL = "openai/gpt-oss-120b";

/** The key for the OpenAI-compatible backend: LLM_API_KEY, or the older GROQ_API_KEY. */
export const llmKey = (env = process.env): string | undefined => env.LLM_API_KEY || env.GROQ_API_KEY || undefined;

/** Groq's free tier is 10 req/min and 8K tokens/min, so cap the output; a 429 is an error and the chain moves on. */
export function viaOpenAiCompatible(fetchImpl: typeof fetch = fetch, key = llmKey()): Complete {
  return async (prompt) => {
    if (!key) throw new Error("LLM_API_KEY is not set");
    const model = process.env.LLM_MODEL ?? process.env.GROQ_MODEL ?? DEFAULT_MODEL;
    const base = (process.env.LLM_BASE_URL ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    const res = await fetchImpl(`${base}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: prompt }],
        temperature: 0,
        ...(model.includes("gpt-oss") ? { reasoning_effort: "low" } : {}), // other models may reject the field
        max_completion_tokens: 1500,
      }),
    });
    if (!res.ok) throw new Error(`llm api ${res.status}`);
    const body = (await res.json()) as { choices?: { message?: { content?: unknown } }[] };
    const text = body.choices?.[0]?.message?.content;
    if (typeof text !== "string" || !text) throw new Error("llm api returned no text");
    return text;
  };
}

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

export type Backends = Record<"groq" | "cli" | "api", Complete>;
type Name = keyof Backends;

const isName = (m: unknown): m is Name => m === "groq" || m === "cli" || m === "api";

/** Backends with a key, in preference order; cli needs no key so it is always tried. */
function autoOrder(env = process.env): Name[] {
  return [llmKey(env) && "groq", "cli", env.ANTHROPIC_API_KEY && "api"].filter((n): n is Name => Boolean(n));
}

function firstThatWorks(order: Name[], backends: Backends): Complete {
  return async (prompt) => {
    let first: unknown;
    for (const name of order) {
      try {
        return await backends[name](prompt);
      } catch (e) {
        first ??= e;
      }
    }
    throw first;
  };
}

// Each backend has a kill switch, so a broken one can be turned off from the flag service.
const SWITCH: Record<Name, keyof Flags> = { groq: "groqBackend", cli: "claudeCliBackend", api: "anthropicApiBackend" };

const refuse = (why: string): Complete => async () => {
  throw new Error(why);
};

export function defaultComplete(
  mode = process.env.MODEL_ROUTER_LLM,
  backends: Backends = { groq: viaOpenAiCompatible(), cli: viaCli, api: viaApi() },
  flags: Flags = DEFAULT_FLAGS,
): Complete {
  const allowed = (n: Name) => flags[SWITCH[n]];
  if (isName(mode)) return allowed(mode) ? backends[mode] : refuse(`${mode} backend is switched off (feature flag ${SWITCH[mode]})`);
  const order = autoOrder().filter(allowed);
  return order.length ? firstThatWorks(order, backends) : refuse("every LLM backend is switched off by feature flags");
}
