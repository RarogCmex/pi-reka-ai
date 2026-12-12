/**
 * Cache TTL bisection — one independent prefix per (model, minute) cell.
 *
 * Why this exists: the first design probed one shared prefix and, after a miss,
 * fired a control call on that same prefix — which **re-warmed it**. At t=90 every
 * probe missed (control hit), and at t=120 two models were "alive" again: that
 * was not the TTL returning, it was the control refilling the cache. A cell whose
 * miss is followed by a write to the same key measures the gap since the last
 * write, not the lifetime.
 *
 * This harness removes the confound:
 *
 *  - every cell (model × minute) gets its **own** prefix, seeded uniquely and
 *    pre-warmed once at t=0, so no cell can refill another;
 *  - a probe runs exactly once per cell, at its minute — never twice;
 *  - a control is **lazy and disposable**: only after a miss, and on a *fresh*
 *    prefix that is warmed twice right then. It answers "is the cache working at
 *    this moment?" without touching the cell under test.
 *
 *   npm run live:cache-ttl-grid                       # 45,60,70,80 min × 3 models
 *   npm run live:cache-ttl-grid -- --minutes 55,65,75 --models deepseek41-flash
 *
 * Billed: one pre-warm per cell plus one probe (plus two calls per miss).
 */

import { readFileSync, existsSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

const BASE = (process.env.REKA_BASE_URL ?? "https://api.reka.ai/v1").replace(/\/+$/, "");
const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? undefined : args[i + 1];
};

const MINUTES = (flag("minutes") ?? "45,60,70,80")
  .split(",")
  .map((m) => Number(m.trim()))
  .filter((m) => Number.isFinite(m) && m > 0)
  .sort((a, b) => a - b);
const MODELS = (flag("models") ?? "deepseek41-flash,glm5.3-flash,qwen3.8-27b").split(",");
const OUT = flag("out") ?? join(import.meta.dirname, "..", "research", `cache-ttl-grid-${Date.now()}.json`);

function resolveKey(): string {
  const env = process.env.REKA_API_KEY?.trim();
  if (env) return env;
  const secret = join(import.meta.dirname, "..", "secret.env");
  if (existsSync(secret)) {
    for (const line of readFileSync(secret, "utf8").split("\n")) {
      const m = /^\s*(?:KEY|REKA_API_KEY)\s*=\s*(.+?)\s*$/.exec(line);
      if (m) return m[1];
    }
  }
  const auth = join(homedir(), ".pi", "agent", "auth.json");
  if (existsSync(auth)) {
    const parsed = JSON.parse(readFileSync(auth, "utf8"));
    if (parsed?.reka?.apiKey) return parsed.reka.apiKey;
  }
  throw new Error("no Reka key");
}

const KEY = resolveKey();
let billed = 0;
let billedIn = 0;
let billedOut = 0;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function prefixBytes(seed: string, model: string): string {
  const words: string[] = [];
  for (let i = 0; i < 1_400; i += 1) {
    words.push(`${["alpha", "bravo", "charlie", "delta", "echo"][i % 5]}${i}z${seed.slice(0, 8)}`);
  }
  return `Cell ${seed} for ${model}. Reference material follows.\n${words.join(" ")}`;
}

interface Probe {
  status: number;
  prompt: number | null;
  cached: number | null;
}

async function ask(model: string, system: string): Promise<Probe> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const response = await fetch(`${BASE}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${KEY}` },
      body: JSON.stringify({
        model,
        messages: [
          { role: "system", content: system },
          { role: "user", content: "Say OK." },
        ],
        max_tokens: 8,
        reasoning_effort: "none",
      }),
    });
    const json = await response.json().catch(() => undefined);
    if (response.status === 429) {
      await sleep(8_000 * (attempt + 1));
      continue;
    }
    if (response.status !== 200) return { status: response.status, prompt: null, cached: null };
    billed += 1;
    billedIn += json?.usage?.prompt_tokens ?? 0;
    billedOut += json?.usage?.completion_tokens ?? 0;
    return {
      status: 200,
      prompt: json?.usage?.prompt_tokens ?? null,
      cached: json?.usage?.prompt_tokens_details?.cached_tokens ?? null,
    };
  }
  return { status: 429, prompt: null, cached: null };
}

const runSeed = `${Date.now()}-${randomUUID()}`;

/** A cell: one model, one minute, one prefix that nothing else touches. */
interface Cell {
  model: string;
  minute: number;
  seed: string;
  warmPrompt: number | null;
}

interface Verdict {
  model: string;
  minute: number;
  probe: Probe;
  control: Probe | null;
  verdict: "alive" | "expired" | "inconclusive";
}

await (async () => {
  const started = Date.now();
  console.log(`grid bisection — run ${runSeed.slice(0, 20)}…  minutes=${MINUTES.join(",")}`);
  const cells: Cell[] = [];
  for (const model of MODELS) {
    for (const minute of MINUTES) {
      const seed = `${runSeed}-${model}-${minute}`;
      cells.push({ model, minute, seed, warmPrompt: null });
    }
  }

  // Pre-warm every cell once, twice in a row so the (asynchronous) population
  // has actually happened before the clock starts mattering.
  for (const cell of cells) {
    const text = prefixBytes(cell.seed, cell.model);
    await ask(cell.model, text);
    const second = await ask(cell.model, text);
    cell.warmPrompt = second.prompt;
    console.log(`[warm] ${cell.model} t=${cell.minute}m prompt=${second.prompt} cached=${second.cached}`);
    await sleep(400);
  }

  const verdicts: Verdict[] = [];
  for (const minute of MINUTES) {
    const target = started + minute * 60_000;
    const wait = target - Date.now();
    if (wait > 0) {
      console.log(`… waiting ${Math.round(wait / 1000)}s until t=${minute}min`);
      await sleep(wait);
    }
    for (const cell of cells.filter((c) => c.minute === minute)) {
      const probe = await ask(cell.model, prefixBytes(cell.seed, cell.model));
      let control: Probe | null = null;
      let verdict: Verdict["verdict"];
      if ((probe.cached ?? 0) > 0) {
        verdict = "alive";
      } else {
        // Lazy, disposable control: a brand-new prefix, warmed twice right now.
        const ctlSeed = `${runSeed}-ctl-${randomUUID()}`;
        const ctlText = prefixBytes(ctlSeed, cell.model);
        await ask(cell.model, ctlText);
        control = await ask(cell.model, ctlText);
        verdict = (control.cached ?? 0) > 0 ? "expired" : "inconclusive";
      }
      verdicts.push({ model: cell.model, minute, probe, control, verdict });
      console.log(
        `[t=${minute}m] ${cell.model}: probe cached=${probe.cached}/${probe.prompt} → ${verdict}` +
          (control ? ` (fresh control cached=${control.cached}/${control.prompt})` : ""),
      );
    }
  }

  const summary: Record<string, { alive: number[]; expired: number[] }> = {};
  for (const model of MODELS) {
    const mine = verdicts.filter((v) => v.model === model);
    summary[model] = {
      alive: mine.filter((v) => v.verdict === "alive").map((v) => v.minute),
      expired: mine.filter((v) => v.verdict === "expired").map((v) => v.minute),
    };
  }

  writeFileSync(
    OUT,
    `${JSON.stringify(
      {
        measuredAt: new Date().toISOString(),
        baseUrl: BASE,
        runSeed,
        minutes: MINUTES,
        models: MODELS,
        cells,
        verdicts,
        summary,
        billedCalls: billed,
        billedInputTokens: billedIn,
        billedOutputTokens: billedOut,
      },
      null,
      2,
    )}\n`,
  );

  console.log("\nsummary:", JSON.stringify(summary, null, 2));
  console.log(`billed: ${billed} calls, ${billedIn} input / ${billedOut} output tokens → ${OUT}`);
})();
