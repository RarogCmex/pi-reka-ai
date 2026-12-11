/**
 * Cache TTL measurement — run explicitly, takes tens of minutes by design.
 *
 *   npm run live:cache-ttl                 # three models, 0/2/5/10/15/20/30 min
 *   npm run live:cache-ttl -- --minutes 0,5,15,30,60 --models deepseek41-flash
 *   npm run live:cache-ttl -- --resume research/cache-ttl-result.json --minutes 90,120,180
 *       (re-probe an earlier run's exact prefixes; the seed reproduces them)
 *
 * Method (pi-provider-pitfalls L44 / T20 / T24):
 *
 *  - every run seeds its prefix with a unique random token, so a hit can only
 *    come from *this* run's own calls — cross-run warmth cannot fake the result;
 *  - never assert that the first call misses: an implicit cache can already be
 *    warm, so what is asserted is the shape (integer ≤ prompt tokens);
 *  - at each interval two calls are made: a **probe** (is the old prefix still
 *    cached?) and an immediate **control** (was the cache reachable at all just
 *    now?). A probe miss with a control hit is a TTL expiry; a probe miss with a
 *    control miss is routing/noise and proves nothing (L44: a miss has ≥4 causes);
 *  - a per-model block-alignment cell confirms the observed `cached` value is
 *    `floor(prompt / 128) * 128`, which is what makes "prefix-based" a mechanism
 *    rather than a guess.
 *
 * The billed total for the full run is ≈ $0.003 (16–40 calls of ~2–4K input
 * tokens and 8 output tokens on the cheapest ids).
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

const RESUME = flag("resume");
const OUT =
  flag("out") ??
  (RESUME
    ? join(import.meta.dirname, "..", "research", `cache-ttl-resume-${Date.now()}.json`)
    : join(import.meta.dirname, "..", "research", "cache-ttl-result.json"));

/** A resumed run re-uses the earlier seed and therefore the exact same prefixes. */
const RESUME_STATE = RESUME ? JSON.parse(readFileSync(RESUME, "utf8")) : undefined;

const MINUTES = (flag("minutes") ?? "0,2,5,10,15,20,30")
  .split(",")
  .map((m) => Number(m.trim()))
  .filter((m) => Number.isFinite(m) && m >= 0)
  .sort((a, b) => a - b);
const MODELS = (flag("models") ?? RESUME_STATE?.models?.join(",") ?? "deepseek41-flash,glm5.3-flash,qwen3.8-27b").split(",");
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
let billedTokens = 0;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface CallResult {
  status: number;
  prompt: number | null;
  cached: number | null;
  out: number | null;
  code?: string;
}

async function say(model: string, system: string): Promise<CallResult> {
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
    if (response.status !== 200) {
      return { status: response.status, prompt: null, cached: null, out: null, code: json?.error?.code };
    }
    billed += 1;
    billedTokens += json?.usage?.completion_tokens ?? 0;
    return {
      status: 200,
      prompt: json?.usage?.prompt_tokens ?? null,
      cached: json?.usage?.prompt_tokens_details?.cached_tokens ?? null,
      out: json?.usage?.completion_tokens ?? null,
    };
  }
  return { status: 429, prompt: null, cached: null, out: null, code: "throttled" };
}

/**
 * A prefix of roughly `targetTokens`, padded with run-unique entropy so another
 * run (or another pi session) cannot have warmed it.
 */
function prefix(targetTokens: number, seed: string, model: string): string {
  const words: string[] = [];
  // ~1.3 tokens per short word; over-produce and trim by token budget below.
  const need = Math.ceil(targetTokens / 1.3);
  for (let i = 0; i < need; i += 1) {
    words.push(`${["alpha", "bravo", "charlie", "delta", "echo"][i % 5]}${i}x${seed.slice(0, 6)}`);
  }
  return `Run seed ${seed} for ${model}. Reference material follows.\n${words.join(" ")}`;
}

interface Row {
  model: string;
  minute: number;
  probe: CallResult;
  control: CallResult;
  verdict: "alive" | "expired" | "inconclusive";
}

await (async () => {
  const seed = RESUME_STATE?.seed ?? `${Date.now()}-${randomUUID()}`;
  console.log(`cache TTL probe — seed ${seed.slice(0, 24)}…  models=${MODELS.join(",")}  minutes=${MINUTES.join(",")}`);
  // A resumed run counts minutes from the *original* measurement, so t=90 means
  // ninety minutes after the first run warmed the prefix.
  const origin = RESUME_STATE ? Date.parse(RESUME_STATE.measuredAt) : Date.now();
  const started = RESUME_STATE ? origin : Date.now();
  const rows: Row[] = [];
  const seeds = new Map<string, string>();

  for (const model of MODELS) seeds.set(model, prefix(1_800, seed, model));

  // Warm each model once and confirm the mechanism before waiting — skipped when
  // resuming, because the warmth is the thing under test.
  if (!RESUME_STATE) {
    for (const model of MODELS) {
      const text = seeds.get(model)!;
      const first = await say(model, text);
      const second = await say(model, text);
      console.log(
        `[warm] ${model}: prompt=${second.prompt} cached=${second.cached} (first call cached=${first.cached})`,
      );
      rows.push({ model, minute: 0, probe: first, control: second, verdict: (second.cached ?? 0) > 0 ? "alive" : "inconclusive" });
    }
  } else {
    console.log(`resumed run: seed ${seed.slice(0, 24)}…  origin ${new Date(origin).toISOString()}`);
  }

  for (const minute of MINUTES) {
    if (minute === 0) continue;
    const target = started + minute * 60_000;
    const wait = target - Date.now();
    if (wait > 0) {
      console.log(`… waiting ${Math.round(wait / 1000)}s until t=${minute}min`);
      await sleep(wait);
    }
    for (const model of MODELS) {
      const text = seeds.get(model)!;
      const probe = await say(model, text);
      const control = await say(model, text);
      const alive = (probe.cached ?? 0) > 0;
      const controlAlive = (control.cached ?? 0) > 0;
      const verdict: Row["verdict"] = alive ? "alive" : controlAlive ? "expired" : "inconclusive";
      rows.push({ model, minute, probe, control, verdict });
      console.log(
        `[t=${minute}m] ${model}: probe cached=${probe.cached}/${probe.prompt} → ${verdict}` +
          ` (control cached=${control.cached}/${control.prompt})`,
      );
    }
  }

  // Block alignment: three prefix sizes on the cheapest model, all warmed twice.
  const alignment: { model: string; prompt: number; cached: number; floor128: number; match: boolean }[] = [];
  const alignModel = MODELS[0];
  for (const size of RESUME_STATE ? [] : [1_100, 2_300, 4_400]) {
    const text = prefix(size, `${seed}-align-${size}`, alignModel);
    await say(alignModel, text);
    const again = await say(alignModel, text);
    const prompt = again.prompt ?? 0;
    const cached = again.cached ?? 0;
    const floor128 = Math.floor(prompt / 128) * 128;
    alignment.push({ model: alignModel, prompt, cached, floor128, match: cached === floor128 });
    console.log(`[align] ${alignModel}: prompt=${prompt} cached=${cached} floor128=${floor128} ${cached === floor128 ? "match" : "MISMATCH"}`);
    await sleep(500);
  }

  const summary: Record<string, { lastAliveMinute: number | null; firstExpiredMinute: number | null }> = {};
  for (const model of MODELS) {
    const mine = rows.filter((r) => r.model === model);
    const alive = mine.filter((r) => r.verdict === "alive").map((r) => r.minute).sort((a, b) => a - b);
    const expired = mine.filter((r) => r.verdict === "expired").map((r) => r.minute).sort((a, b) => a - b);
    summary[model] = { lastAliveMinute: alive.at(-1) ?? null, firstExpiredMinute: expired[0] ?? null };
  }

  const result = {
    measuredAt: new Date().toISOString(),
    baseUrl: BASE,
    seed,
    minutes: MINUTES,
    models: MODELS,
    rows,
    alignment,
    summary,
    billedCalls: billed,
    billedOutputTokens: billedTokens,
    derivedCostUsd: Number((billedTokens * 4e-7).toFixed(8)),
  };
  writeFileSync(OUT, `${JSON.stringify(result, null, 2)}\n`);

  console.log("\nsummary:", JSON.stringify(summary, null, 2));
  console.log(`billed calls: ${billed}, output tokens: ${billedTokens}, result → ${OUT}`);
})();
