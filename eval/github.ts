// Read-only GitHub client for the dataset builder. Uses fetch (never a shell), so issue text cannot
// reach argv. Auth: GITHUB_TOKEN / GH_TOKEN first, then `gh auth token` when that subcommand exists.
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type FetchFn = typeof fetch;
export type SleepFn = (ms: number) => Promise<void>;
export type LogFn = (msg: string) => void;

export interface GitHubOptions {
  token?: string;
  fetchImpl?: FetchFn;
  sleep?: SleepFn;
  now?: () => number;
  userAgent?: string;
  log?: LogFn;
  requireToken?: boolean;
}

const defaultSleep: SleepFn = (ms) => new Promise((r) => setTimeout(r, ms));
const defaultLog: LogFn = (msg) => console.error(msg);

export const NO_TOKEN_MESSAGE =
  "GitHub GraphQL requires a token. Set GITHUB_TOKEN (or GH_TOKEN) in the environment. Older gh versions such as 2.5.2 do not support `gh auth token`.";

const MAX_WAIT_MS = 60_000;
const MAX_ATTEMPTS = 6;
const FETCH_TIMEOUT_MS = 30_000;

export interface GhAuthResult {
  stdout: string;
  code: number;
}

export type GhAuthExec = (file: string, args: string[]) => Promise<GhAuthResult>;

const ghAuthExec: GhAuthExec = async (file, args) => {
  try {
    const { stdout } = await execFileAsync(file, args, { encoding: "utf8", timeout: 10_000 });
    return { stdout: String(stdout), code: 0 };
  } catch (e) {
    const err = e as { stdout?: string; code?: number | string };
    const code = typeof err.code === "number" ? err.code : 1;
    return { stdout: String(err.stdout ?? ""), code };
  }
};

/** GitHub tokens have no whitespace and a conservative charset. Usage text from old gh fails this. */
export function looksLikeGitHubToken(value: string): boolean {
  if (!value || /\s/.test(value)) return false;
  if (value.length < 8 || value.length > 1024) return false;
  return /^[A-Za-z0-9._=-]+$/.test(value);
}

const envToken = (env: NodeJS.ProcessEnv): string | undefined => {
  const fromEnv = env.GITHUB_TOKEN || env.GH_TOKEN;
  return fromEnv?.trim() ? fromEnv.trim() : undefined;
};

async function tokenFromGh(exec: GhAuthExec): Promise<string | undefined> {
  try {
    const { stdout, code } = await exec("gh", ["auth", "token"]);
    if (code !== 0) return undefined;
    const t = stdout.trim();
    return looksLikeGitHubToken(t) ? t : undefined;
  } catch {
    return undefined;
  }
}

/** Env token first, then `gh auth token`. Undefined when neither yields a real token. */
export async function resolveGitHubToken(
  env: NodeJS.ProcessEnv = process.env,
  exec: GhAuthExec = ghAuthExec,
): Promise<string | undefined> {
  const fromEnv = envToken(env);
  if (fromEnv) {
    if (!looksLikeGitHubToken(fromEnv)) throw new Error(`GITHUB_TOKEN / GH_TOKEN is set but does not look like a token. ${NO_TOKEN_MESSAGE}`);
    return fromEnv;
  }
  return tokenFromGh(exec);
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

const limitedStatus = (status: HttpStatus): boolean => status.code === 403 || status.code === 429;

interface Clock {
  hint: RateHint;
  now: number;
}

const capWait = (ms: number): number => Math.min(MAX_WAIT_MS, Math.max(0, ms));

function waitMs(clock: Clock): number {
  if (Number.isFinite(clock.hint.retryAfter) && clock.hint.retryAfter > 0) return capWait(clock.hint.retryAfter * 1000);
  if (Number.isFinite(clock.hint.reset) && clock.hint.reset > 0) return capWait(Math.max(1000, clock.hint.reset * 1000 - clock.now + 250));
  return capWait(60_000);
}

function pauseMs(clock: Clock): number {
  if (!Number.isFinite(clock.hint.remaining) || clock.hint.remaining > 1) return 0;
  if (!Number.isFinite(clock.hint.reset) || clock.hint.reset <= 0) return 0;
  return capWait(clock.hint.reset * 1000 - clock.now + 250);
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

function rateLimited(res: Response, hint: RateHint, body: string): boolean {
  if (res.status === 429) return true;
  if (res.status !== 403) return false;
  if (hint.remaining === 0) return true;
  if (Number.isFinite(hint.retryAfter) && hint.retryAfter > 0) return true;
  return /rate limit/i.test(body);
}

export class GitHub {
  readonly token?: string;
  private readonly fetchImpl: FetchFn;
  private readonly sleep: SleepFn;
  private readonly now: () => number;
  private readonly userAgent: string;
  private readonly log: LogFn;
  private readonly requireToken: boolean;

  constructor(opts: GitHubOptions = {}) {
    this.token = opts.token;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.sleep = opts.sleep ?? defaultSleep;
    this.now = opts.now ?? Date.now;
    this.userAgent = opts.userAgent ?? "model-router-eval";
    this.log = opts.log ?? defaultLog;
    this.requireToken = opts.requireToken ?? false;
  }

  async graphql<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    this.assertToken();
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
    this.assertToken();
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

  private assertToken(): void {
    if (this.requireToken && !this.token) throw new Error(NO_TOKEN_MESSAGE);
    if (this.token && !looksLikeGitHubToken(this.token)) throw new Error(`GitHub token is not a valid header value. ${NO_TOKEN_MESSAGE}`);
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
    const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
    const res = await this.fetchImpl(call.url, { ...call.init, headers, signal });
    const hint = rateHint(res);
    if (res.status === 401) throw new Error(`GitHub 401 ${call.url}: ${NO_TOKEN_MESSAGE}`);
    if (limitedStatus({ code: res.status })) return this.handleLimited(call, res, hint);
    if (!res.ok) throw new Error(`GitHub ${res.status} ${call.url}: ${(await res.text()).slice(0, 200)}`);
    await this.maybePause(hint);
    return res.text();
  }

  private async handleLimited(call: HttpCall, res: Response, hint: RateHint): Promise<string> {
    const text = await res.text();
    if (rateLimited(res, hint, text)) return this.retryLimited({ ...call, status: res.status, hint });
    throw new Error(`GitHub ${res.status} ${call.url}: ${text.slice(0, 200)}`);
  }

  private async maybePause(hint: RateHint): Promise<void> {
    const pause = pauseMs({ hint, now: this.now() });
    if (!pause) return;
    this.log(`GitHub rate limit remaining ${hint.remaining}; waiting ${pause}ms before the next request`);
    await this.sleep(pause);
  }

  private async retryLimited(retry: RetryCall): Promise<string> {
    if (retry.attempt + 1 >= MAX_ATTEMPTS) throw new Error(`GitHub rate limited (${retry.status}) after ${MAX_ATTEMPTS} attempts`);
    const ms = waitMs({ hint: retry.hint, now: this.now() });
    this.log(`GitHub ${retry.status} rate limited; waiting ${ms}ms (attempt ${retry.attempt + 1}/${MAX_ATTEMPTS})`);
    await this.sleep(ms);
    return this.request({ url: retry.url, init: retry.init, attempt: retry.attempt + 1 });
  }
}
