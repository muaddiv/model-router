#!/usr/bin/env node
// Usage: echo '{"readinessScore":9,"filesTouched":1,"changedLines":12}' | node src/cli.ts
import { readFileSync } from "node:fs";
import { route, type WorkItem } from "./router.ts";

const raw = readFileSync(process.argv[2] ?? 0, "utf8");
console.log(JSON.stringify(route(JSON.parse(raw) as WorkItem), null, 2));
