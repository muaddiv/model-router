#!/usr/bin/env node
// Usage: node src/replay.ts [cases.json]   (default eval/cases.synthetic.json)
import { readFileSync } from "node:fs";
import { parseCases, replay } from "./eval.ts";
import { loadFlags } from "./flags.ts";
import { defaultConfig } from "./router.ts";

try {
  const path = process.argv[2] ?? "eval/cases.synthetic.json";
  const flags = await loadFlags();
  if (!flags.evalReplay) throw new Error("the eval replay is behind the evalReplay feature flag, which is off");
  const r = replay(parseCases(JSON.parse(readFileSync(path, "utf8"))), { ...defaultConfig, flags });
  const pct = (n: number) => (r.ran ? `${((100 * n) / r.ran).toFixed(0)}%` : "n/a");
  const usd = (n: number) => `$${n.toFixed(3)}`;
  console.log(`cases ${r.total}, ran ${r.ran}, not run (ask-human/plan-first) ${r.notRun}`);
  console.log(`exact ${pct(r.exact)}, under-routed ${pct(r.under)}, over-routed ${pct(r.over)}`);
  if (flags.costEstimate) {
    console.log(`cost routed ${usd(r.costUsd.routed)}, all-sonnet ${usd(r.costUsd.allSonnet)}, oracle ${usd(r.costUsd.oracle)}`);
    console.log(`savings vs all-sonnet ${(100 * r.savingsVsAllSonnet).toFixed(0)}%`);
  }
  console.log("json:", JSON.stringify(r));
} catch (e) {
  console.error(`error: ${(e as Error).message}`);
  process.exit(2);
}
