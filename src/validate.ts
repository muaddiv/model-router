import type { Config, Tier, WorkItem } from "./router.ts";
import { defaultConfig } from "./router.ts";

export class InputError extends Error {}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

type FieldType = "number" | "boolean" | "string[]";
// `judgment` is set by the intake judge, not by CLI input.
const WORK_ITEM_FIELDS: Record<Exclude<keyof WorkItem, "judgment">, { type: FieldType; required?: boolean }> = {
  readinessScore: { type: "number", required: true },
  filesTouched: { type: "number", required: true },
  changedLines: { type: "number", required: true },
  hasPlan: { type: "boolean" },
  blocked: { type: "boolean" },
  newModule: { type: "boolean" },
  crossCutting: { type: "boolean" },
  schemaChange: { type: "boolean" },
  paths: { type: "string[]" },
  estimatedInputTokens: { type: "number" },
};

const isNonNegative = (v: unknown): boolean => Number.isFinite(v) && (v as number) >= 0;
const isPositive = (v: unknown): boolean => Number.isFinite(v) && (v as number) > 0;
const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((p) => typeof p === "string");

/** What each field type requires; returns the complaint, or undefined when the value is fine. */
const CHECKS: Record<FieldType, (v: unknown) => string | undefined> = {
  number: (v) => (isNonNegative(v) ? undefined : "must be a number >= 0"),
  boolean: (v) => (typeof v === "boolean" ? undefined : "must be true or false"),
  "string[]": (v) => (isStringArray(v) ? undefined : "must be an array of strings"),
};

function fieldErrors(input: Record<string, unknown>): string[] {
  return Object.entries(WORK_ITEM_FIELDS).flatMap(([key, spec]) => {
    const v = input[key];
    if (v === undefined) return spec.required ? [`${key} is required`] : [];
    const why = CHECKS[spec.type](v);
    return why ? [`${key} ${why}`] : [];
  });
}

const unknownKeys = (input: Record<string, unknown>, known: string[], label: string): string[] =>
  Object.keys(input).filter((k) => !known.includes(k)).map((k) => `${label} ${k}`);

const scoreRangeErrors = (input: Record<string, unknown>): string[] =>
  typeof input.readinessScore === "number" && input.readinessScore > 10 ? ["readinessScore must be <= 10"] : [];

/** Parse untrusted JSON into a WorkItem, reporting every problem at once. */
export function parseWorkItem(input: unknown): WorkItem {
  if (!isObj(input)) throw new InputError("work item must be a JSON object");
  const errors = [
    ...fieldErrors(input),
    ...scoreRangeErrors(input),
    ...unknownKeys(input, Object.keys(WORK_ITEM_FIELDS), "unknown field"),
  ];
  if (errors.length) throw new InputError(errors.join("; "));
  return input as unknown as WorkItem;
}

const TIERS: Tier[] = ["haiku", "sonnet", "opus"];

function compile(src: string): RegExp | string {
  try {
    return new RegExp(src);
  } catch {
    return `riskPaths: invalid regex ${src}`;
  }
}

function parseRiskPaths(v: unknown): { regexes: RegExp[]; errors: string[] } {
  if (v === undefined) return { regexes: [], errors: [] };
  if (!isStringArray(v)) return { regexes: [], errors: ["riskPaths must be an array of regex strings"] };
  const compiled = v.map(compile);
  return {
    regexes: compiled.filter((c): c is RegExp => typeof c !== "string"),
    errors: compiled.filter((c): c is string => typeof c === "string"),
  };
}

function budgetError(tier: string, n: unknown): string | undefined {
  if (!TIERS.includes(tier as Tier)) return `tokenBudget: unknown tier ${tier}`;
  if (!isPositive(n)) return `tokenBudget.${tier} must be a number > 0`;
  return undefined;
}

function parseBudget(v: unknown, base: Config["tokenBudget"]): { budget: Config["tokenBudget"]; errors: string[] } {
  const budget = { ...base };
  if (v === undefined) return { budget, errors: [] };
  if (!isObj(v)) return { budget, errors: ["tokenBudget must be an object"] };
  const errors: string[] = [];
  for (const [tier, n] of Object.entries(v)) {
    const e = budgetError(tier, n);
    if (e) errors.push(e);
    else budget[tier as Tier] = n as number;
  }
  return { budget, errors };
}

function parsePositive(v: unknown, name: string, fallback: number): { value: number; errors: string[] } {
  if (v === undefined) return { value: fallback, errors: [] };
  if (!isPositive(v)) return { value: fallback, errors: [`${name} must be a number > 0`] };
  return { value: v as number, errors: [] };
}

const CONFIG_KEYS = ["riskPaths", "tokenBudget", "judgeOpusFiles", "judgeOpusLines"];

/** Merge a repo config file over the defaults. Extra riskPaths (regex sources) are added to the built-in ones. */
export function parseConfig(input: unknown, base: Config = defaultConfig): Config {
  if (!isObj(input)) throw new InputError("config must be a JSON object");
  const risk = parseRiskPaths(input.riskPaths);
  const tokens = parseBudget(input.tokenBudget, base.tokenBudget);
  const files = parsePositive(input.judgeOpusFiles, "judgeOpusFiles", base.judgeOpusFiles);
  const lines = parsePositive(input.judgeOpusLines, "judgeOpusLines", base.judgeOpusLines);
  const errors = [...unknownKeys(input, CONFIG_KEYS, "unknown config key"), ...risk.errors, ...tokens.errors, ...files.errors, ...lines.errors];
  if (errors.length) throw new InputError(errors.join("; "));
  return {
    riskPaths: [...base.riskPaths, ...risk.regexes],
    tokenBudget: tokens.budget,
    flags: base.flags,
    judgeFields: base.judgeFields,
    judgeOpusFiles: files.value,
    judgeOpusLines: lines.value,
  };
}
