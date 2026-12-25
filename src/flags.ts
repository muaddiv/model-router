// Feature flags. The tool's core is "score a ticket, route it to a model by size" and "take tickets from
// GitHub issues". Everything else sits behind a flag that is OFF unless turned on.
//
// A flag is on when MODEL_ROUTER_FLAGS lists it (e.g. MODEL_ROUTER_FLAGS=askHuman,planFirst), or when
// the ConfigCat flag of the same name is true (needs CONFIGCAT_SDK_KEY). Otherwise it is off.
// If ConfigCat cannot be reached, flags stay off and scoring carries on.

export interface Flags {
  /** Blocked or low-readiness tickets stop with an ask-human decision and clarifying questions. */
  askHuman: boolean;
  /** Thin tickets (readiness 5-7, no plan) get a plan-first decision. */
  planFirst: boolean;
  /** A risk path (auth, payments, migrations, CI, lockfiles) needs a human to approve the plan first. */
  humanPlanApproval: boolean;
  /** A risk path moves the ticket one tier up. */
  riskTierBump: boolean;
  /** Tickets may route to Haiku. Off, the cheapest tier is Sonnet. */
  haikuRouting: boolean;
  /** escalate() moves a failing run up a tier. Off, it always says continue. */
  escalation: boolean;
  /** `score.ts --llm`: send the ticket to an LLM (Groq, claude CLI or Anthropic API) for scoring. */
  llmScoring: boolean;
  /** The replay.ts eval harness runs. */
  evalReplay: boolean;
  /** The replay.ts report prints dollar costs. */
  costEstimate: boolean;
}

export const NO_FLAGS: Flags = {
  askHuman: false,
  planFirst: false,
  humanPlanApproval: false,
  riskTierBump: false,
  haikuRouting: false,
  escalation: false,
  llmScoring: false,
  evalReplay: false,
  costEstimate: false,
};
const KEYS = Object.keys(NO_FLAGS) as (keyof Flags)[];
/** Every flag on. For tests and for trying the full feature set. */
export const ALL_FLAGS = Object.fromEntries(KEYS.map((k) => [k, true])) as unknown as Flags;

/** Reads every flag from the flag service in one go. Injectable so tests need no network. */
export type Remote = () => Promise<Partial<Record<keyof Flags, unknown>>>;

async function fromConfigCat(sdkKey: string): Promise<Record<string, unknown>> {
  const { getClient, PollingMode } = await import("@configcat/sdk/node");
  const client = getClient(sdkKey, PollingMode.ManualPoll, { requestTimeoutMs: 5000 });
  try {
    await client.forceRefreshAsync();
    return Object.fromEntries(await Promise.all(KEYS.map(async (k) => [k, await client.getValueAsync(k, false)])));
  } finally {
    client.dispose();
  }
}

export async function loadFlags(
  env: NodeJS.ProcessEnv = process.env,
  remote: Remote = async () => (env.CONFIGCAT_SDK_KEY ? fromConfigCat(env.CONFIGCAT_SDK_KEY) : {}),
): Promise<Flags> {
  const forced = new Set((env.MODEL_ROUTER_FLAGS ?? "").split(",").map((s) => s.trim()));
  const fetched: Awaited<ReturnType<Remote>> = await remote().catch((e: Error) => {
    console.error(`warning: feature flags unavailable (${e.message}); flags stay off`);
    return {};
  });
  // `=== true` so a ConfigCat flag of the wrong type (a string, a number) never turns a gate on.
  return Object.fromEntries(KEYS.map((k) => [k, forced.has(k) || fetched[k] === true])) as unknown as Flags;
}
