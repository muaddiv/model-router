#!/usr/bin/env node
// Usage: node src/cli.ts [work-item.json] [--config model-router.config.json]
// Reads the work item from stdin when no file is given. Exit 0 ok, 2 bad input.
import { existsSync, readFileSync } from "node:fs";
import { defaultConfig, route } from "./router.ts";
import { loadFlags } from "./flags.ts";
import { InputError, parseConfig, parseWorkItem } from "./validate.ts";

const DEFAULT_CONFIG_FILE = "model-router.config.json";

function readJson(path: string | number, what: string): unknown {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    throw new InputError(`cannot read ${what}: ${(e as Error).message}`);
  }
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new InputError(`${what} is not valid JSON: ${(e as Error).message}`);
  }
}

async function run(argv: string[]): Promise<void> {
  const args = argv.slice();
  const ci = args.indexOf("--config");
  let configPath: string | undefined;
  if (ci >= 0) {
    configPath = args[ci + 1];
    if (!configPath) throw new InputError("--config needs a path");
    args.splice(ci, 2);
  } else if (existsSync(DEFAULT_CONFIG_FILE)) configPath = DEFAULT_CONFIG_FILE;

  const cfg = configPath ? parseConfig(readJson(configPath, `config ${configPath}`)) : defaultConfig;
  const item = parseWorkItem(readJson(args[0] ?? 0, args[0] ? `work item ${args[0]}` : "stdin"));
  console.log(JSON.stringify(route(item, { ...cfg, flags: await loadFlags() }), null, 2));
}

try {
  await run(process.argv.slice(2));
} catch (e) {
  if (!(e instanceof InputError)) throw e;
  console.error(`error: ${e.message}`);
  process.exit(2);
}
