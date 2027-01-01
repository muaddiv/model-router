// Feature flags. The tool's core is "score a ticket, route it to a model by size" and "take tickets from
// GitHub issues". Optional features sit behind flags that are OFF unless turned on.
//
// A flag is on when MODEL_ROUTER_FLAGS lists it (e.g. MODEL_ROUTER_FLAGS=askHuman,planFirst), or when
// the ConfigCat flag of the same name is true (needs CONFIGCAT_SDK_KEY). Otherwise it is off.
//
// Kill switches (SWITCHES below) work the other way round: ON unless turned off, by MODEL_ROUTER_OFF
// (e.g. MODEL_ROUTER_OFF=llmBackend) or a ConfigCat flag set to false. A missing or unreachable flag
// service leaves them on, so a ConfigCat outage never stops the core.
// If ConfigCat cannot be reached, opt-in flags stay off, kill switches stay on and scoring carries on.

export interface Flags {
  /** Blocked or low-readiness tickets stop with an ask-human decision and clarifying questions. */
  askHuman: boolean;
  /** Thin tickets (readiness 5-7, no plan) get a plan-first decision. */
  planFirst: boolean;
  /** A risk path (auth, payments, migrations, CI, lockfiles) needs a human to approve the plan first. */
  humanPlanApproval: boolean;
  /** A risk path lifts Haiku to Sonnet. Sonnet and Opus stay where they are. */
  riskTierBump: boolean;
  /** Tickets may route to Haiku. Off, the cheapest tier is Sonnet. */
  haikuRouting: boolean;
  /** escalate() moves a failing run up a tier. Off, it always says continue. */
  escalation: boolean;
  /** The replay.ts eval harness runs. */
  evalReplay: boolean;
  /** The replay.ts report prints dollar costs. */
  costEstimate: boolean;
  /** Kill switch. Off, the GitHub workflow exits without scoring or commenting. */
  githubIntake: boolean;
  /** Kill switch. On, ticket text goes to a model (the judge in intake, `score.ts --llm`). Off, only the keyword scorer runs. */
  llmScoring: boolean;
  /** Kill switch. Off, LLM scoring skips the OpenAI-compatible API. */
  llmBackend: boolean;
  /** Kill switch. Off, LLM scoring skips the local `claude` CLI. */
  claudeCliBackend: boolean;
  /** Kill switch. Off, LLM scoring skips the Anthropic API. */
  anthropicApiBackend: boolean;
}

export const DEFAULT_FLAGS: Flags = {
  askHuman: false,
  planFirst: false,
  humanPlanApproval: false,
  riskTierBump: false,
  haikuRouting: false,
  escalation: false,
  evalReplay: false,
  costEstimate: false,
  githubIntake: true,
  llmScoring: true,
  llmBackend: true,
  claudeCliBackend: true,
  anthropicApiBackend: true,
};
const KEYS = Object.keys(DEFAULT_FLAGS) as (keyof Flags)[];
const SWITCHES = new Set<keyof Flags>(["githubIntake", "llmScoring", "llmBackend", "claudeCliBackend", "anthropicApiBackend"]);
/** Every flag on. For tests and for trying the full feature set. */
export const ALL_FLAGS = Object.fromEntries(KEYS.map((k) => [k, true])) as unknown as Flags;

/** Reads every flag from the flag service in one go. Injectable so tests need no network. */
export type Remote = () => Promise<Partial<Record<keyof Flags, unknown>>>;

async function fromConfigCat(sdkKey: string): Promise<Record<string, unknown>> {
  const { getClient, PollingMode } = await import("@configcat/sdk/node");
  const client = getClient(sdkKey, PollingMode.ManualPoll, { requestTimeoutMs: 5000 });
  try {
    await client.forceRefreshAsync();
    return Object.fromEntries(await Promise.all(KEYS.map(async (k) => [k, await client.getValueAsync(k, DEFAULT_FLAGS[k])])));
  } finally {
    client.dispose();
  }
}

export async function loadFlags(
  env: NodeJS.ProcessEnv = process.env,
  remote: Remote = async () => (env.CONFIGCAT_SDK_KEY ? fromConfigCat(env.CONFIGCAT_SDK_KEY) : {}),
): Promise<Flags> {
  const list = (v?: string) => new Set((v ?? "").split(",").map((s) => s.trim()));
  const forced = list(env.MODEL_ROUTER_FLAGS);
  const off = list(env.MODEL_ROUTER_OFF);
  const fetched: Awaited<ReturnType<Remote>> = await remote().catch((e: Error) => {
    console.error(`warning: feature flags unavailable (${e.message}); opt-in flags stay off and kill switches stay on`);
    return {};
  });
  // `=== true` so a ConfigCat flag of the wrong type (a string, a number) never turns a gate on;
  // `!== false` so a missing or mistyped switch never turns the core off.
  const resolve = (k: keyof Flags) => (SWITCHES.has(k) ? !off.has(k) && fetched[k] !== false : forced.has(k) || fetched[k] === true);
  return Object.fromEntries(KEYS.map((k) => [k, resolve(k)])) as unknown as Flags;
}
