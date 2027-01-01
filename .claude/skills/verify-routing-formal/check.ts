import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_FLAGS, type Flags } from "../../../src/flags.ts";
import { decide, type Issue } from "../../../src/intake.ts";
import {
  defaultConfig,
  route,
  type Confidence,
  type Config,
  type Decision,
  type Effort,
  type Gap,
  type Judgment,
  type Risk,
  type WorkItem,
  type WorkType,
} from "../../../src/router.ts";
import { parseConfig } from "../../../src/validate.ts";

const TYPES: WorkType[] = ["bug", "feature", "refactor", "chore", "spike"];
const EFFORTS: Effort[] = ["xs", "s", "m", "l", "xl"];
const RISKS: Risk[] = ["low", "elevated", "high"];
const CONFS: Confidence[] = ["high", "medium", "low"];
const WHERE: Gap = { what: "where?", kind: "discoverable" };
const GAPS: Gap[][] = [[], [WHERE, { what: "which?", kind: "needs_decision" }], [WHERE, WHERE, WHERE]];
const NEEDS_PLAN: (boolean | undefined)[] = [undefined, false, true];
const JUDGE_FIELDS: Config["judgeFields"][] = ["effort", "effort+risk", "full"];
const CUTOFFS = [
  { judgeOpusFiles: 4, judgeOpusLines: 150 },
  { judgeOpusFiles: 3, judgeOpusLines: 50 },
  { judgeOpusFiles: 20, judgeOpusLines: 2000 },
];
const RISK_PATH = "src/auth/login.ts";
const SAFE_PATH = "src/ui/button.ts";
const PATH_SETS: (string[] | undefined)[] = [undefined, [SAFE_PATH], [RISK_PATH]];
const FLAG_KEYS = ["askHuman", "planFirst", "haikuRouting", "riskTierBump"] as const;

type Fail = { property: string; detail: string; input: unknown; output: unknown };
type Check = Fail & { ok: boolean };

const fails: Fail[] = [];
let cases = 0;

const record = (c: Check) => {
  cases++;
  if (!c.ok && fails.length < 8) fails.push({ property: c.property, detail: c.detail, input: c.input, output: c.output });
};

function* product(axes: readonly (readonly unknown[])[]): Generator<unknown[]> {
  const idx = axes.map(() => 0);
  for (;;) {
    yield idx.map((i, a) => axes[a]![i]);
    let a = axes.length - 1;
    while (a >= 0 && idx[a]! + 1 >= axes[a]!.length) {
      idx[a] = 0;
      a -= 1;
    }
    if (a < 0) return;
    idx[a]! += 1;
  }
}

const flagCombos = (): Flags[] => {
  const out: Flags[] = [];
  for (let mask = 0; mask < 16; mask++) out.push(flagsFromMask(mask));
  return out;
};

const flagsFromMask = (mask: number): Flags => {
  const flags = { ...DEFAULT_FLAGS };
  FLAG_KEYS.forEach((k, i) => {
    flags[k] = Boolean(mask & (1 << i));
  });
  return flags;
};

const around = (cut: number): (number | undefined)[] => [undefined, ...new Set([0, Math.max(0, cut - 1), cut, cut + 1])];

const meets = (n: number | undefined, cut: number): boolean => n !== undefined && n >= cut;

/** Written out again here, not imported, so a change to the router's own count shows up as a counterexample. */
const threeAgree = (j: Judgment, cfg: Config): boolean => {
  let n = 0;
  if (j.needsPlan === true) n++;
  if (["l", "xl"].includes(j.effort)) n++;
  if (meets(j.filesTouched, cfg.judgeOpusFiles)) n++;
  if (meets(j.changedLines, cfg.judgeOpusLines)) n++;
  if (j.gaps.length >= 3) n++;
  if (cfg.judgeFields === "full" && j.type !== "bug") n++;
  return n >= 3;
};

const ranOn = (d: Decision, tier: "haiku" | "sonnet" | "opus"): boolean => d.action === "run" && d.tier === tier;

const judgedItem = (j: Judgment, paths?: string[]): WorkItem => ({
  readinessScore: 0,
  filesTouched: 1,
  changedLines: 30,
  paths,
  judgment: j,
});

const judgedInput = (item: WorkItem, cfg: Config) => ({
  item,
  flags: cfg.flags,
  judgeOpusFiles: cfg.judgeOpusFiles,
  judgeOpusLines: cfg.judgeOpusLines,
  judgeFields: cfg.judgeFields,
});

const checkOpusGate = (item: WorkItem, cfg: Config, d: Decision) => {
  const input = judgedInput(item, cfg);
  const ok = d.action !== "run" || ranOn(d, "opus") === threeAgree(item.judgment!, cfg);
  record({
    property: "judged-opus-gate",
    ok,
    detail: "judged run is on opus without three agreeing signals, or not on opus with them",
    input,
    output: d,
  });
};

const checkLowConfidence = (item: WorkItem, cfg: Config, d: Decision) => {
  const input = judgedInput(item, cfg);
  const j = item.judgment!;
  const gated = j.confidence === "low" && !threeAgree(j, cfg);
  const ok = !gated || !ranOn(d, "opus");
  record({
    property: "low-confidence-never-opus",
    ok,
    detail: "low confidence produced opus without three agreeing signals",
    input,
    output: d,
  });
};

const checkNeverStop = (propertyInput: unknown, cfg: Config, d: Decision) => {
  const open = !cfg.flags.askHuman && !cfg.flags.planFirst;
  record({
    property: "default-flags-never-stop",
    ok: !open || d.action === "run",
    detail: "askHuman and planFirst off still stopped the ticket",
    input: propertyInput,
    output: d,
  });
};

const checkNeverHaiku = (propertyInput: unknown, cfg: Config, d: Decision) => {
  const applies = d.action === "run" && !cfg.flags.haikuRouting;
  record({
    property: "default-never-haiku",
    ok: !applies || d.tier !== "haiku",
    detail: "haikuRouting off still emitted haiku",
    input: propertyInput,
    output: d,
  });
};

const checkJudged = (item: WorkItem, cfg: Config) => {
  const d = route(item, cfg);
  const input = judgedInput(item, cfg);
  checkOpusGate(item, cfg, d);
  checkLowConfidence(item, cfg, d);
  checkNeverStop(input, cfg, d);
  checkNeverHaiku(input, cfg, d);
};

const keywordBig = (item: WorkItem): boolean =>
  item.filesTouched > 5 || item.newModule === true || item.crossCutting === true || item.schemaChange === true;

const checkKeywordOpus = (item: WorkItem, cfg: Config, d: Decision) => {
  record({
    property: "keyword-opus-gate",
    ok: !ranOn(d, "opus") || keywordBig(item),
    detail: "keyword run on opus without files > 5, newModule, crossCutting, or schemaChange",
    input: { item, flags: cfg.flags },
    output: d,
  });
};

const checkKeyword = (item: WorkItem, cfg: Config) => {
  const d = route(item, cfg);
  const input = { item, flags: cfg.flags };
  checkNeverStop(input, cfg, d);
  checkNeverHaiku(input, cfg, d);
  checkKeywordOpus(item, cfg, d);
};

const judgmentFrom = (row: unknown[]): Judgment => {
  const [type, effort, risk, confidence, gaps, filesTouched, changedLines, needsPlan] = row as [
    WorkType,
    Effort,
    Risk,
    Confidence,
    Gap[],
    number | undefined,
    number | undefined,
    boolean | undefined,
  ];
  return {
    type,
    effort,
    risk,
    confidence,
    gaps,
    ...(filesTouched === undefined ? {} : { filesTouched }),
    ...(changedLines === undefined ? {} : { changedLines }),
    ...(needsPlan === undefined ? {} : { needsPlan }),
  };
};

const enumerateJudged = () => {
  const flagsList = flagCombos();
  for (const cutoff of CUTOFFS) {
    const parsed = parseConfig(cutoff);
    const axes = [
      flagsList,
      JUDGE_FIELDS,
      TYPES,
      EFFORTS,
      RISKS,
      CONFS,
      GAPS,
      around(cutoff.judgeOpusFiles),
      around(cutoff.judgeOpusLines),
      NEEDS_PLAN,
      PATH_SETS,
    ];
    for (const row of product(axes)) runJudgedRow(parsed, row);
  }
};

const runJudgedRow = (parsed: Config, row: unknown[]) => {
  const flags = row[0] as Flags;
  const judgeFields = row[1] as Config["judgeFields"];
  const paths = row[10] as string[] | undefined;
  const cfg: Config = { ...parsed, flags, judgeFields };
  checkJudged(judgedItem(judgmentFrom(row.slice(2, 10)), paths), cfg);
};

const enumerateKeyword = () => {
  const axes = [
    flagCombos(),
    [0, 4, 5, 7, 8, 10],
    [1, 2, 5, 6],
    [0, 29, 30],
    [false, true],
    [false, true],
    [false, true],
    [false, true],
    [0, 100_000, 100_001],
    [undefined, [RISK_PATH]],
  ];
  for (const row of product(axes)) runKeywordRow(row);
};

const runKeywordRow = (row: unknown[]) => {
  const flags = row[0] as Flags;
  const item: WorkItem = {
    readinessScore: row[1] as number,
    filesTouched: row[2] as number,
    changedLines: row[3] as number,
    blocked: row[4] as boolean,
    hasPlan: row[5] as boolean,
    newModule: row[6] as boolean,
    schemaChange: row[7] as boolean,
    estimatedInputTokens: row[8] as number,
    paths: row[9] as string[] | undefined,
  };
  checkKeyword(item, { ...defaultConfig, flags });
};

const ISSUES: Issue[] = [
  { number: 1, title: "Rename retry flag", body: "Rename retryCount to maxRetries in src/http/client.ts" },
  { number: 2, title: "Make it better", body: null },
  { number: 3, title: "Harden login", body: "Change src/auth/login.ts" },
];

const verdict = (o: Record<string, unknown> = {}) =>
  JSON.stringify({
    type: "bug",
    effort: "m",
    risk: "low",
    confidence: "high",
    gaps: [],
    evidence: ["Rename retry flag"],
    reasoning: "One rename.",
    filesTouched: 4,
    changedLines: 40,
    needsPlan: true,
    ...o,
  });

const judgingCfg = { ...defaultConfig, flags: { ...DEFAULT_FLAGS } };
const judgeOffCfg = { ...defaultConfig, flags: { ...DEFAULT_FLAGS, llmScoring: false } };

const FAILURES = [
  { complete: async () => "not json" },
  { complete: async () => verdict({ effort: "huge" }) },
  {
    complete: async () => {
      throw new Error("429");
    },
  },
];

const fellBack = (failed: Awaited<ReturnType<typeof decide>>, keyword: Awaited<ReturnType<typeof decide>>): boolean =>
  failed.comment.includes("Judge unavailable, used the keyword scorer.") &&
  failed.workItem.judgment === undefined &&
  JSON.stringify(failed.decision) === JSON.stringify(keyword.decision);

const checkDecideIssue = async (issue: Issue) => {
  const keyword = await decide(issue, judgeOffCfg);
  record({
    property: "llm-scoring-off-uses-keyword",
    ok: keyword.workItem.judgment === undefined && !keyword.comment.includes("Judged by a model"),
    detail: "llmScoring off still used a judgment",
    input: { issue, flags: judgeOffCfg.flags },
    output: keyword,
  });
  await checkJudgeSkipped(issue, keyword);
  await checkJudgeFallback(issue, keyword);
};

const checkJudgeSkipped = async (issue: Issue, keyword: Awaited<ReturnType<typeof decide>>) => {
  let called = false;
  const offWithDeps = await decide(issue, judgeOffCfg, {
    complete: async () => {
      called = true;
      return verdict();
    },
  });
  record({
    property: "llm-scoring-off-uses-keyword",
    ok: called === false && offWithDeps.workItem.judgment === undefined && offWithDeps.decision.action === keyword.decision.action,
    detail: "llmScoring off still called the judge",
    input: { issue },
    output: { called, intake: offWithDeps },
  });
};

const checkJudgeFallback = async (issue: Issue, keyword: Awaited<ReturnType<typeof decide>>) => {
  const missing = await decide(issue, judgingCfg);
  record({
    property: "judge-failure-falls-back",
    ok: fellBack(missing, keyword),
    detail: "missing judge deps did not fall back to the keyword scorer",
    input: { issue, flags: judgingCfg.flags },
    output: missing,
  });
  for (const deps of FAILURES) await checkOneFailure(issue, keyword, deps);
  const ok = await decide(issue, judgingCfg, { complete: async () => verdict() });
  record({
    property: "judge-failure-falls-back",
    ok: ok.workItem.judgment !== undefined && ok.comment.includes("Judged by a model"),
    detail: "a valid judge reply did not take the judged path",
    input: { issue },
    output: ok,
  });
  checkNeverStop({ issue, flags: defaultConfig.flags }, defaultConfig, keyword.decision);
  checkNeverStop({ issue, flags: judgingCfg.flags }, judgingCfg, ok.decision);
  checkNeverHaiku({ issue }, defaultConfig, keyword.decision);
  checkNeverHaiku({ issue }, judgingCfg, ok.decision);
};

const checkOneFailure = async (issue: Issue, keyword: Awaited<ReturnType<typeof decide>>, deps: { complete: () => Promise<string> }) => {
  const failed = await decide(issue, judgingCfg, deps);
  record({
    property: "judge-failure-falls-back",
    ok: fellBack(failed, keyword) && JSON.stringify(failed.workItem) === JSON.stringify(keyword.workItem),
    detail: "judge failure did not fall back to the keyword scorer",
    input: { issue, flags: judgingCfg.flags },
    output: failed,
  });
};

const enumerateDecide = async () => {
  for (const issue of ISSUES) await checkDecideIssue(issue);
};

const listen = (reply: string) =>
  new Promise<{ port: number; close: () => void }>((resolve) => {
    const server = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: { content: reply } }] }));
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ port: typeof addr === "object" && addr ? addr.port : 0, close: () => server.close() });
    });
  });

const runIntake = (cwd: string, args: string[], env: Record<string, string>) =>
  new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn("node", [join(import.meta.dirname, "../../../src/intake-github.ts"), "--dry-run", ...args], {
      cwd,
      env: intakeEnv(env),
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => {
      stdout += c;
    });
    child.stderr.on("data", (c) => {
      stderr += c;
    });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });

const intakeEnv = (env: Record<string, string>) => ({
  ...process.env,
  GITHUB_REPOSITORY: "o/r",
  CONFIGCAT_SDK_KEY: "",
  MODEL_ROUTER_OFF: "",
  MODEL_ROUTER_FLAGS: "",
  MODEL_ROUTER_LLM: "llm",
  LLM_API_KEY: "stub",
  LLM_MODEL: "stub",
  ...env,
});

const writeEvent = (dir: string) => {
  const ev = join(dir, "event.json");
  writeFileSync(ev, JSON.stringify({ issue: ISSUES[0], repository: { full_name: "o/r" } }));
  return ev;
};

const expectRoute = (out: { status: number | null; stdout: string }, tier: "sonnet" | "opus"): boolean =>
  out.status === 0 && out.stdout.includes(`Route to \`${tier}\``);

const checkIntakeCase = async (port: number, setup: () => { cwd: string; args: string[]; env: Record<string, string>; input: unknown; tier: "sonnet" | "opus"; detail: string }) => {
  const c = setup();
  const out = await runIntake(c.cwd, c.args, { LLM_BASE_URL: `http://127.0.0.1:${port}`, ...c.env });
  record({ property: "intake-config-opus-cutoff", ok: expectRoute(out, c.tier), detail: c.detail, input: c.input, output: out });
};

const enumerateIntakeConfig = async () => {
  const stub = await listen(verdict({ effort: "l", filesTouched: 4, changedLines: 40, needsPlan: true, evidence: ["Rename retry flag"] }));
  try {
    await checkIntakeCase(stub.port, noConfigCase);
    await checkIntakeCase(stub.port, cwdConfigCase);
    await checkIntakeCase(stub.port, envConfigCase);
    await checkIntakeCase(stub.port, flagConfigCase);
    const parsed = parseConfig({ judgeOpusFiles: 3, judgeOpusLines: 50 });
    record({
      property: "intake-config-opus-cutoff",
      ok: parsed.judgeOpusFiles === 3 && parsed.judgeOpusLines === 50,
      detail: "parseConfig did not keep judge Opus cutoffs",
      input: { judgeOpusFiles: 3, judgeOpusLines: 50 },
      output: parsed,
    });
  } finally {
    stub.close();
  }
};

const noConfigCase = () => {
  const cwd = mkdtempSync(join(tmpdir(), "mr-fv-nocfg-"));
  return {
    cwd,
    args: [writeEvent(cwd)],
    env: { MODEL_ROUTER_CONFIG: "" },
    input: { effort: "l", filesTouched: 4, needsPlan: true, config: "none" },
    tier: "opus" as const,
    detail: "intake with no config file did not keep the default judged Opus cutoff",
  };
};

const cwdConfigCase = () => {
  const cwd = mkdtempSync(join(tmpdir(), "mr-fv-cwd-"));
  writeFileSync(join(cwd, "model-router.config.json"), JSON.stringify({ judgeOpusFiles: 10 }));
  return {
    cwd,
    args: [writeEvent(cwd)],
    env: { MODEL_ROUTER_CONFIG: "" },
    input: { effort: "l", filesTouched: 4, needsPlan: true, config: "./model-router.config.json judgeOpusFiles=10" },
    tier: "sonnet" as const,
    detail: "intake ignored ./model-router.config.json judgeOpusFiles",
  };
};

const envConfigCase = () => {
  const cwd = mkdtempSync(join(tmpdir(), "mr-fv-env-"));
  const envFile = join(cwd, "from-env.json");
  writeFileSync(envFile, JSON.stringify({ judgeOpusFiles: 3 }));
  writeFileSync(join(cwd, "model-router.config.json"), JSON.stringify({ judgeOpusFiles: 20 }));
  return {
    cwd,
    args: [writeEvent(cwd)],
    env: { MODEL_ROUTER_CONFIG: envFile },
    input: { MODEL_ROUTER_CONFIG: envFile, cwdCutoff: 20, envCutoff: 3 },
    tier: "opus" as const,
    detail: "MODEL_ROUTER_CONFIG did not override ./model-router.config.json",
  };
};

const flagConfigCase = () => {
  const cwd = mkdtempSync(join(tmpdir(), "mr-fv-flag-"));
  const flagFile = join(cwd, "from-flag.json");
  const envLose = join(cwd, "from-env.json");
  writeFileSync(flagFile, JSON.stringify({ judgeOpusFiles: 3 }));
  writeFileSync(envLose, JSON.stringify({ judgeOpusFiles: 20 }));
  writeFileSync(join(cwd, "model-router.config.json"), JSON.stringify({ judgeOpusFiles: 20 }));
  return {
    cwd,
    args: ["--config", flagFile, writeEvent(cwd)],
    env: { MODEL_ROUTER_CONFIG: envLose },
    input: { flagCutoff: 3, envCutoff: 20, cwdCutoff: 20 },
    tier: "opus" as const,
    detail: "--config did not override MODEL_ROUTER_CONFIG and ./model-router.config.json",
  };
};

const started = Date.now();
enumerateJudged();
enumerateKeyword();
await enumerateDecide();
await enumerateIntakeConfig();
const ms = Date.now() - started;

const properties = [
  "judged-opus-gate",
  "low-confidence-never-opus",
  "default-flags-never-stop",
  "judge-failure-falls-back",
  "llm-scoring-off-uses-keyword",
  "default-never-haiku",
  "keyword-opus-gate",
  "intake-config-opus-cutoff",
];

if (fails.length) {
  console.error(`FAIL ${fails.length} counterexample(s) in ${cases} checks, ${ms}ms`);
  for (const f of fails) {
    console.error(`property ${f.property}: ${f.detail}`);
    console.error(JSON.stringify({ input: f.input, output: f.output }, null, 2));
  }
  process.exit(1);
}

for (const p of properties) console.log(`PASS ${p}`);
console.log(`PASS ${cases} checks in ${ms}ms`);
