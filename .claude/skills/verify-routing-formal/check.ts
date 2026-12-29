import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_FLAGS, type Flags } from "../../../src/flags.ts";
import { decide } from "../../../src/intake.ts";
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
const GAPS: Gap[][] = [[], [{ what: "where?", kind: "discoverable" }], [{ what: "which?", kind: "needs_decision" }]];
const NEEDS_PLAN: (boolean | undefined)[] = [undefined, false, true];
const JUDGE_FIELDS: Config["judgeFields"][] = ["effort", "effort+risk", "full"];
const CUTOFFS: { judgeOpusFiles: number; judgeOpusLines: number }[] = [
  { judgeOpusFiles: 10, judgeOpusLines: 700 },
  { judgeOpusFiles: 3, judgeOpusLines: 50 },
  { judgeOpusFiles: 20, judgeOpusLines: 2000 },
];
const RISK_PATH = "src/auth/login.ts";
const SAFE_PATH = "src/ui/button.ts";

type Fail = { property: string; detail: string; input: unknown; output: unknown };

const fails: Fail[] = [];
let cases = 0;

const flagCombos = (): Flags[] => {
  const keys = ["askHuman", "planFirst", "haikuRouting", "riskTierBump"] as const;
  const out: Flags[] = [];
  for (let mask = 0; mask < 16; mask++) {
    const flags = { ...DEFAULT_FLAGS };
    keys.forEach((k, i) => {
      flags[k] = Boolean(mask & (1 << i));
    });
    out.push(flags);
  }
  return out;
};

const around = (cut: number): (number | undefined)[] => {
  const vals = new Set<number>([0, Math.max(0, cut - 1), cut, cut + 1]);
  return [undefined, ...vals];
};

const sizeCut = (j: Judgment, cfg: Config): boolean =>
  (j.filesTouched !== undefined && j.filesTouched >= cfg.judgeOpusFiles) ||
  (j.changedLines !== undefined && j.changedLines >= cfg.judgeOpusLines);

const isBig = (j: Judgment, cfg: Config): boolean => j.needsPlan === true && sizeCut(j, cfg);

const bumpedFromSonnet = (item: WorkItem, cfg: Config, d: Decision): boolean => {
  if (d.action !== "run" || d.tier !== "opus" || !cfg.flags.riskTierBump) return false;
  const risky = (item.paths ?? []).some((p) => cfg.riskPaths.some((r) => r.test(p)));
  if (!risky) return false;
  const off = route(item, { ...cfg, flags: { ...cfg.flags, riskTierBump: false } });
  return off.action === "run" && off.tier === "sonnet";
};

const judgedItem = (j: Judgment, paths?: string[]): WorkItem => ({
  readinessScore: 0,
  filesTouched: 1,
  changedLines: 30,
  paths,
  judgment: j,
});

const record = (property: string, ok: boolean, detail: string, input: unknown, output: unknown) => {
  cases++;
  if (!ok && fails.length < 8) fails.push({ property, detail, input, output });
};

const checkJudged = (item: WorkItem, cfg: Config, d: Decision) => {
  const j = item.judgment!;
  const input = { item, flags: cfg.flags, judgeOpusFiles: cfg.judgeOpusFiles, judgeOpusLines: cfg.judgeOpusLines, judgeFields: cfg.judgeFields };

  if (d.action === "run" && d.tier === "opus") {
    record(
      "judged-opus-gate",
      isBig(j, cfg) || bumpedFromSonnet(item, cfg, d),
      "judged run on opus without needsPlan and a size cutoff, and without a riskTierBump from sonnet",
      input,
      d,
    );
  } else {
    record("judged-opus-gate", true, "", input, d);
  }

  if (j.confidence === "low" && !isBig(j, cfg) && !cfg.flags.riskTierBump) {
    record(
      "low-confidence-never-opus",
      d.action !== "run" || d.tier !== "opus",
      "low confidence produced opus without the plan-and-size gate",
      input,
      d,
    );
  } else {
    record("low-confidence-never-opus", true, "", input, d);
  }

  if (!cfg.flags.askHuman && !cfg.flags.planFirst) {
    record("default-flags-never-stop", d.action === "run", "askHuman and planFirst off still stopped the ticket", input, d);
  } else {
    record("default-flags-never-stop", true, "", input, d);
  }

  if (d.action === "run" && !cfg.flags.haikuRouting) {
    record("default-never-haiku", d.tier !== "haiku", "haikuRouting off still emitted haiku", input, d);
  } else {
    record("default-never-haiku", true, "", input, d);
  }
};

const checkKeyword = (item: WorkItem, cfg: Config, d: Decision) => {
  const input = { item, flags: cfg.flags };
  if (!cfg.flags.askHuman && !cfg.flags.planFirst) {
    record("default-flags-never-stop", d.action === "run", "askHuman and planFirst off still stopped the ticket", input, d);
  } else {
    record("default-flags-never-stop", true, "", input, d);
  }
  if (d.action === "run" && !cfg.flags.haikuRouting) {
    record("default-never-haiku", d.tier !== "haiku", "haikuRouting off still emitted haiku", input, d);
  } else {
    record("default-never-haiku", true, "", input, d);
  }
};

const enumerateRoute = () => {
  const flagsList = flagCombos();
  for (const cutoff of CUTOFFS) {
    const parsed = parseConfig(cutoff);
    for (const flags of flagsList) {
      for (const judgeFields of JUDGE_FIELDS) {
        const cfg: Config = { ...parsed, flags, judgeFields };
        for (const type of TYPES) {
          for (const effort of EFFORTS) {
            for (const risk of RISKS) {
              for (const confidence of CONFS) {
                for (const gaps of GAPS) {
                  for (const filesTouched of around(cutoff.judgeOpusFiles)) {
                    for (const changedLines of around(cutoff.judgeOpusLines)) {
                      for (const needsPlan of NEEDS_PLAN) {
                        const judgment: Judgment = {
                          type,
                          effort,
                          risk,
                          confidence,
                          gaps,
                          ...(filesTouched === undefined ? {} : { filesTouched }),
                          ...(changedLines === undefined ? {} : { changedLines }),
                          ...(needsPlan === undefined ? {} : { needsPlan }),
                        };
                        for (const paths of [undefined, [SAFE_PATH], [RISK_PATH]]) {
                          const item = judgedItem(judgment, paths);
                          checkJudged(item, cfg, route(item, cfg));
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  }

  const readiness = [0, 4, 5, 7, 8, 10];
  const files = [1, 2, 5, 6];
  const lines = [0, 29, 30];
  const bools = [false, true];
  const tokens = [0, 100_000, 100_001];
  for (const flags of flagsList) {
    const cfg: Config = { ...defaultConfig, flags };
    for (const readinessScore of readiness) {
      for (const filesTouched of files) {
        for (const changedLines of lines) {
          for (const blocked of bools) {
            for (const hasPlan of bools) {
              for (const newModule of bools) {
                for (const schemaChange of bools) {
                  for (const estimatedInputTokens of tokens) {
                    for (const paths of [undefined, [RISK_PATH]]) {
                      const item: WorkItem = {
                        readinessScore,
                        filesTouched,
                        changedLines,
                        blocked,
                        hasPlan,
                        newModule,
                        schemaChange,
                        estimatedInputTokens,
                        paths,
                      };
                      checkKeyword(item, cfg, route(item, cfg));
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  }
};

const ISSUES = [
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

const enumerateDecide = async () => {
  const judging = { ...defaultConfig, flags: { ...DEFAULT_FLAGS, llmScoring: true } };
  const failures: { complete: () => Promise<string> }[] = [
    { complete: async () => "not json" },
    { complete: async () => verdict({ effort: "huge" }) },
    {
      complete: async () => {
        throw new Error("429");
      },
    },
  ];

  for (const issue of ISSUES) {
    const keyword = await decide(issue, defaultConfig);
    record(
      "llm-scoring-off-uses-keyword",
      keyword.workItem.judgment === undefined && !keyword.comment.includes("Judged by a model"),
      "llmScoring off still used a judgment",
      { issue, flags: defaultConfig.flags },
      keyword,
    );

    let called = false;
    const offWithDeps = await decide(issue, defaultConfig, {
      complete: async () => {
        called = true;
        return verdict();
      },
    });
    record(
      "llm-scoring-off-uses-keyword",
      called === false && offWithDeps.workItem.judgment === undefined && offWithDeps.decision.action === keyword.decision.action,
      "llmScoring off still called the judge",
      { issue },
      { called, intake: offWithDeps },
    );

    const missing = await decide(issue, judging);
    record(
      "judge-failure-falls-back",
      missing.comment.includes("Judge unavailable, used the keyword scorer.") &&
        missing.workItem.judgment === undefined &&
        JSON.stringify(missing.decision) === JSON.stringify(keyword.decision),
      "missing judge deps did not fall back to the keyword scorer",
      { issue, flags: judging.flags },
      missing,
    );

    for (const deps of failures) {
      const failed = await decide(issue, judging, deps);
      record(
        "judge-failure-falls-back",
        failed.comment.includes("Judge unavailable, used the keyword scorer.") &&
          failed.workItem.judgment === undefined &&
          JSON.stringify(failed.decision) === JSON.stringify(keyword.decision) &&
          JSON.stringify(failed.workItem) === JSON.stringify(keyword.workItem),
        "judge failure did not fall back to the keyword scorer",
        { issue, flags: judging.flags },
        failed,
      );
    }

    const ok = await decide(issue, judging, { complete: async () => verdict() });
    record(
      "judge-failure-falls-back",
      ok.workItem.judgment !== undefined && ok.comment.includes("Judged by a model"),
      "a valid judge reply did not take the judged path",
      { issue },
      ok,
    );

    for (const cfg of [defaultConfig, judging]) {
      const r = cfg === judging ? ok : keyword;
      record("default-flags-never-stop", r.decision.action === "run", "default flags stopped a decide() ticket", { issue, flags: cfg.flags }, r.decision);
      if (r.decision.action === "run") {
        record("default-never-haiku", r.decision.tier !== "haiku", "default flags emitted haiku from decide()", { issue }, r.decision);
      }
    }
  }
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
      const port = typeof addr === "object" && addr ? addr.port : 0;
      resolve({ port, close: () => server.close() });
    });
  });

const runIntake = (cwd: string, args: string[], env: Record<string, string>) =>
  new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn("node", [join(import.meta.dirname, "../../../src/intake-github.ts"), "--dry-run", ...args], {
      cwd,
      env: {
        ...process.env,
        GITHUB_REPOSITORY: "o/r",
        CONFIGCAT_SDK_KEY: "",
        MODEL_ROUTER_OFF: "",
        MODEL_ROUTER_FLAGS: "llmScoring",
        MODEL_ROUTER_LLM: "llm",
        LLM_API_KEY: "stub",
        LLM_MODEL: "stub",
        ...env,
      },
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

const enumerateIntakeConfig = async () => {
  const reply = verdict({ filesTouched: 4, changedLines: 40, needsPlan: true, evidence: ["Rename retry flag"] });
  const stub = await listen(reply);
  const issue = ISSUES[0]!;
  try {
    const writeEvent = (dir: string) => {
      const ev = join(dir, "event.json");
      writeFileSync(ev, JSON.stringify({ issue, repository: { full_name: "o/r" } }));
      return ev;
    };

    const noCfg = mkdtempSync(join(tmpdir(), "mr-fv-nocfg-"));
    const noCfgOut = await runIntake(noCfg, [writeEvent(noCfg)], {
      LLM_BASE_URL: `http://127.0.0.1:${stub.port}`,
      MODEL_ROUTER_CONFIG: "",
    });
    record(
      "intake-config-opus-cutoff",
      noCfgOut.status === 0 && /Route to `sonnet`/.test(noCfgOut.stdout),
      "intake with no config file did not keep the default judged Opus cutoff",
      { filesTouched: 4, needsPlan: true, config: "none" },
      noCfgOut,
    );

    const cwdCfg = mkdtempSync(join(tmpdir(), "mr-fv-cwd-"));
    writeFileSync(join(cwdCfg, "model-router.config.json"), JSON.stringify({ judgeOpusFiles: 3 }));
    const cwdOut = await runIntake(cwdCfg, [writeEvent(cwdCfg)], {
      LLM_BASE_URL: `http://127.0.0.1:${stub.port}`,
      MODEL_ROUTER_CONFIG: "",
    });
    record(
      "intake-config-opus-cutoff",
      cwdOut.status === 0 && /Route to `opus`/.test(cwdOut.stdout),
      "intake ignored ./model-router.config.json judgeOpusFiles",
      { filesTouched: 4, needsPlan: true, config: "./model-router.config.json judgeOpusFiles=3" },
      cwdOut,
    );

    const envDir = mkdtempSync(join(tmpdir(), "mr-fv-env-"));
    const envFile = join(envDir, "from-env.json");
    writeFileSync(envFile, JSON.stringify({ judgeOpusFiles: 3 }));
    writeFileSync(join(envDir, "model-router.config.json"), JSON.stringify({ judgeOpusFiles: 20 }));
    const envOut = await runIntake(envDir, [writeEvent(envDir)], {
      LLM_BASE_URL: `http://127.0.0.1:${stub.port}`,
      MODEL_ROUTER_CONFIG: envFile,
    });
    record(
      "intake-config-opus-cutoff",
      envOut.status === 0 && /Route to `opus`/.test(envOut.stdout),
      "MODEL_ROUTER_CONFIG did not override ./model-router.config.json",
      { MODEL_ROUTER_CONFIG: envFile, cwdCutoff: 20, envCutoff: 3 },
      envOut,
    );

    const flagDir = mkdtempSync(join(tmpdir(), "mr-fv-flag-"));
    const flagFile = join(flagDir, "from-flag.json");
    const envLose = join(flagDir, "from-env.json");
    writeFileSync(flagFile, JSON.stringify({ judgeOpusFiles: 3 }));
    writeFileSync(envLose, JSON.stringify({ judgeOpusFiles: 20 }));
    writeFileSync(join(flagDir, "model-router.config.json"), JSON.stringify({ judgeOpusFiles: 20 }));
    const flagOut = await runIntake(flagDir, ["--config", flagFile, writeEvent(flagDir)], {
      LLM_BASE_URL: `http://127.0.0.1:${stub.port}`,
      MODEL_ROUTER_CONFIG: envLose,
    });
    record(
      "intake-config-opus-cutoff",
      flagOut.status === 0 && /Route to `opus`/.test(flagOut.stdout),
      "--config did not override MODEL_ROUTER_CONFIG and ./model-router.config.json",
      { flagCutoff: 3, envCutoff: 20, cwdCutoff: 20 },
      flagOut,
    );

    const parsed = parseConfig({ judgeOpusFiles: 3, judgeOpusLines: 50 });
    record(
      "intake-config-opus-cutoff",
      parsed.judgeOpusFiles === 3 && parsed.judgeOpusLines === 50,
      "parseConfig did not keep judge Opus cutoffs",
      { judgeOpusFiles: 3, judgeOpusLines: 50 },
      parsed,
    );
  } finally {
    stub.close();
  }
};

const started = Date.now();
enumerateRoute();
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
