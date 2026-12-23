// Feature flags. The tool's core is "score a ticket, route it to a model". Everything that stops or
// delays that (asking a human, planning first) sits behind a flag that is OFF unless turned on.
//
// A flag is on when MODEL_ROUTER_FLAGS lists it (e.g. MODEL_ROUTER_FLAGS=askHuman,planFirst), or when
// the ConfigCat flag of the same name is true (needs CONFIGCAT_SDK_KEY). Otherwise it is off.
// If ConfigCat cannot be reached, flags stay off and scoring carries on.

export interface Flags {
  /** Blocked or low-readiness tickets stop with an ask-human decision and clarifying questions. */
  askHuman: boolean;
  /** Thin tickets (readiness 5-7, no plan) get a plan-first decision. */
  planFirst: boolean;
}

export const NO_FLAGS: Flags = { askHuman: false, planFirst: false };
const KEYS = Object.keys(NO_FLAGS) as (keyof Flags)[];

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
