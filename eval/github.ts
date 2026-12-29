// Read-only GitHub client for the dataset builder. Uses fetch (never a shell), so issue text cannot
// reach argv. Auth: `gh auth token` when gh works, else GITHUB_TOKEN / GH_TOKEN, else unauthenticated.
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type FetchFn = typeof fetch;
export type SleepFn = (ms: number) => Promise<void>;

export interface GitHubOptions {
  token?: string;
  fetchImpl?: FetchFn;
  sleep?: SleepFn;
  now?: () => number;
  userAgent?: string;
}

const defaultSleep: SleepFn = (ms) => new Promise((r) => setTimeout(r, ms));

export type GhAuthExec = (file: string, args: string[]) => Promise<{ stdout: string }>;

const ghAuthExec: GhAuthExec = async (file, args) => {
  const { stdout } = await execFileAsync(file, args, { encoding: "utf8", timeout: 10_000 });
  return { stdout: String(stdout) };
};

const envToken = (env: NodeJS.ProcessEnv): string | undefined => {
  const fromEnv = env.GITHUB_TOKEN || env.GH_TOKEN;
  return fromEnv?.trim() ? fromEnv.trim() : undefined;
};

/** Token from `gh auth token`, then env. Undefined means unauthenticated public reads. */
export async function resolveGitHubToken(
  env: NodeJS.ProcessEnv = process.env,
  exec: GhAuthExec = ghAuthExec,
): Promise<string | undefined> {
  try {
    const { stdout } = await exec("gh", ["auth", "token"]);
    const t = String(stdout).trim();
    if (t) return t;
  } catch {
    // gh missing or not logged in
  }
  return envToken(env);
}

interface RateHint {
  remaining: number;
  reset: number;
  retryAfter: number;
}

interface HeaderLookup {
  res: Response;
  name: string;
}

const headerNum = (lookup: HeaderLookup): number => Number(lookup.res.headers.get(lookup.name));

const rateHint = (res: Response): RateHint => ({
  remaining: headerNum({ res, name: "x-ratelimit-remaining" }),
  reset: headerNum({ res, name: "x-ratelimit-reset" }),
  retryAfter: headerNum({ res, name: "retry-after" }),
});

interface HttpStatus {
  code: number;
}

const limited = (status: HttpStatus): boolean => status.code === 403 || status.code === 429;

interface Clock {
  hint: RateHint;
  now: number;
}

function waitMs(clock: Clock): number {
  if (Number.isFinite(clock.hint.retryAfter) && clock.hint.retryAfter > 0) return clock.hint.retryAfter * 1000;
  if (Number.isFinite(clock.hint.reset) && clock.hint.reset > 0) return Math.max(1000, clock.hint.reset * 1000 - clock.now + 250);
  return 60_000;
}

function pauseMs(clock: Clock): number {
  if (!Number.isFinite(clock.hint.remaining) || clock.hint.remaining > 1) return 0;
  if (!Number.isFinite(clock.hint.reset) || clock.hint.reset <= 0) return 0;
  return Math.max(0, clock.hint.reset * 1000 - clock.now + 250);
}

interface HttpCall {
  url: string;
  init: RequestInit;
  attempt: number;
}

interface RetryCall extends HttpCall {
  status: number;
  hint: RateHint;
}

export class GitHub {
  readonly token?: string;
  private readonly fetchImpl: FetchFn;
  private readonly sleep: SleepFn;
  private readonly now: () => number;
  private readonly userAgent: string;

  constructor(opts: GitHubOptions = {}) {
    this.token = opts.token;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.sleep = opts.sleep ?? defaultSleep;
    this.now = opts.now ?? Date.now;
    this.userAgent = opts.userAgent ?? "model-router-eval";
  }

  async graphql<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    const body = await this.request({
      url: "https://api.github.com/graphql",
      init: {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query, variables }),
      },
      attempt: 0,
    });
    const parsed = JSON.parse(body) as { data?: T; errors?: { message: string }[] };
    if (parsed.errors?.length) throw new Error(`GitHub GraphQL: ${parsed.errors.map((e) => e.message).join("; ")}`);
    if (parsed.data === undefined) throw new Error("GitHub GraphQL: empty data");
    return parsed.data;
  }

  async rest<T>(path: string): Promise<T> {
    const url = path.startsWith("https://") ? path : `https://api.github.com/${path.replace(/^\//, "")}`;
    return JSON.parse(await this.request({ url, init: { method: "GET" }, attempt: 0 })) as T;
  }

  /** Follows REST pagination until a page is short or `maxPages` is hit. */
  async restPages<T>(path: string, perPage = 100, maxPages = 30): Promise<T[]> {
    const out: T[] = [];
    const join = path.includes("?") ? "&" : "?";
    for (let page = 1; page <= maxPages; page++) {
      const chunk = await this.rest<T[]>(`${path}${join}per_page=${perPage}&page=${page}`);
      if (!Array.isArray(chunk)) throw new Error(`GitHub REST ${path}: expected an array`);
      out.push(...chunk);
      if (chunk.length < perPage) break;
    }
    return out;
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = {
      accept: "application/vnd.github+json",
      "user-agent": this.userAgent,
      "x-github-api-version": "2022-11-28",
    };
    if (this.token) h.authorization = `Bearer ${this.token}`;
    return h;
  }

  private async request(call: HttpCall): Promise<string> {
    const headers = { ...this.headers(), ...(call.init.headers as Record<string, string> | undefined) };
    const res = await this.fetchImpl(call.url, { ...call.init, headers });
    const hint = rateHint(res);
    if (limited({ code: res.status })) return this.retryLimited({ ...call, status: res.status, hint });
    if (!res.ok) throw new Error(`GitHub ${res.status} ${call.url}: ${(await res.text()).slice(0, 200)}`);
    const pause = pauseMs({ hint, now: this.now() });
    if (pause) await this.sleep(pause);
    return res.text();
  }

  private async retryLimited(retry: RetryCall): Promise<string> {
    if (retry.attempt >= 6) throw new Error(`GitHub rate limited (${retry.status})`);
    await this.sleep(waitMs({ hint: retry.hint, now: this.now() }));
    return this.request({ url: retry.url, init: retry.init, attempt: retry.attempt + 1 });
  }
}
