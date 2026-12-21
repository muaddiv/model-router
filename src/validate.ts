import type { Config, Tier, WorkItem } from "./router.ts";
import { defaultConfig } from "./router.ts";

export class InputError extends Error {}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

type FieldType = "number" | "boolean" | "string[]";
const WORK_ITEM_FIELDS: Record<keyof WorkItem, { type: FieldType; required?: boolean }> = {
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

function fieldError(key: string, type: FieldType, v: unknown): string | undefined {
  if (type === "number") return typeof v === "number" && Number.isFinite(v) && v >= 0 ? undefined : `${key} must be a number >= 0`;
  if (type === "boolean") return typeof v === "boolean" ? undefined : `${key} must be true or false`;
  return Array.isArray(v) && v.every((p) => typeof p === "string") ? undefined : `${key} must be an array of strings`;
}

/** Parse untrusted JSON into a WorkItem, reporting every problem at once. */
export function parseWorkItem(input: unknown): WorkItem {
  if (!isObj(input)) throw new InputError("work item must be a JSON object");
  const errors: string[] = [];
  for (const [key, spec] of Object.entries(WORK_ITEM_FIELDS)) {
    const v = input[key];
    if (v === undefined) {
      if (spec.required) errors.push(`${key} is required`);
    } else {
      const e = fieldError(key, spec.type, v);
      if (e) errors.push(e);
    }
  }
  if (typeof input.readinessScore === "number" && input.readinessScore > 10) errors.push("readinessScore must be <= 10");
  for (const key of Object.keys(input)) if (!(key in WORK_ITEM_FIELDS)) errors.push(`unknown field ${key}`);
  if (errors.length) throw new InputError(errors.join("; "));
  return input as unknown as WorkItem;
}

const TIERS: Tier[] = ["haiku", "sonnet", "opus"];

/** Merge a repo config file over the defaults. Extra riskPaths (regex sources) are added to the built-in ones. */
export function parseConfig(input: unknown, base: Config = defaultConfig): Config {
  if (!isObj(input)) throw new InputError("config must be a JSON object");
  const errors: string[] = [];
  const cfg: Config = { riskPaths: [...base.riskPaths], tokenBudget: { ...base.tokenBudget } };

  for (const key of Object.keys(input)) if (key !== "riskPaths" && key !== "tokenBudget") errors.push(`unknown config key ${key}`);

  const rp = input.riskPaths;
  if (rp !== undefined) {
    if (!Array.isArray(rp) || !rp.every((p) => typeof p === "string")) errors.push("riskPaths must be an array of regex strings");
    else
      for (const src of rp) {
        try {
          cfg.riskPaths.push(new RegExp(src));
        } catch {
          errors.push(`riskPaths: invalid regex ${src}`);
        }
      }
  }

  const tb = input.tokenBudget;
  if (tb !== undefined) {
    if (!isObj(tb)) errors.push("tokenBudget must be an object");
    else
      for (const [tier, n] of Object.entries(tb)) {
        if (!TIERS.includes(tier as Tier)) errors.push(`tokenBudget: unknown tier ${tier}`);
        else if (typeof n !== "number" || !Number.isFinite(n) || n <= 0) errors.push(`tokenBudget.${tier} must be a number > 0`);
        else cfg.tokenBudget[tier as Tier] = n;
      }
  }
  if (errors.length) throw new InputError(errors.join("; "));
  return cfg;
}
