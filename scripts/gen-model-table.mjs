#!/usr/bin/env node
/**
 * Regenerate the README's model table from `catalog.ts`, or check that it is
 * current.
 *
 *   node scripts/gen-model-table.mjs           # rewrite the marker region
 *   node scripts/gen-model-table.mjs --check   # exit 1 if it drifted
 *
 * The table is generated because every hand-maintained copy of these numbers in
 * this repo's history went stale within days, and a stale price table reads
 * exactly like a current one. Sources live in `catalog.ts` only.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const readmePath = join(root, "README.md");

const { CATALOG } = await import(join(root, "catalog.ts"));

const START = "<!-- models:start -->";
const END = "<!-- models:end -->";

const thinking = (entry) => {
  if (entry.thinking.kind === "none") return "—";
  if (entry.thinking.kind === "always") return "forced (off hidden)";
  return entry.thinking.off === "none" ? "off / minimal…max" : `off → \`${entry.thinking.off}\``;
};

const usd = (value) => `$${value.toFixed(3)}`;

const rows = CATALOG.map((entry) => {
  const input = entry.input.includes("image") ? "text, image" : "text";
  const placement = entry.rank !== undefined ? `demoted: ${entry.label ?? ""}` : "default";
  return `| \`${entry.id}\` | ${entry.name} | ${thinking(entry)} | ${input} | ${entry.contextWindow.toLocaleString("en-US")} | ${entry.maxTokens.toLocaleString("en-US")} | ${usd(entry.usd.input)} | ${usd(entry.usd.output)} | ${usd(entry.usd.cacheRead)} | ${placement} |`;
}).join("\n");

const table = [
  START,
  "",
  "| id | name | thinking | input | context | max output | $/M in | $/M out | $/M cache-read | picker |",
  "| --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | --- |",
  rows,
  "",
  "`demoted` entries stay selectable but sort below their siblings and carry the",
  "label in `/model`; a fuzzy `--model reka/…` will not land on them first.",
  "",
  END,
].join("\n");

const readme = readFileSync(readmePath, "utf8");
const start = readme.indexOf(START);
const end = readme.indexOf(END);
if (start === -1 || end === -1) {
  console.error(`README is missing the ${START} / ${END} markers`);
  process.exit(1);
}

const updated = readme.slice(0, start) + table + readme.slice(end + END.length);

if (process.argv.includes("--check")) {
  if (updated !== readme) {
    console.error("README model table is stale — run: node scripts/gen-model-table.mjs");
    process.exit(1);
  }
  console.log(`README model table is current (${CATALOG.length} models)`);
} else {
  writeFileSync(readmePath, updated);
  console.log(`rewrote the README model table (${CATALOG.length} models)`);
}
