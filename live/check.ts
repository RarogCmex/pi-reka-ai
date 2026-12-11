/**
 * Live verification harness — run explicitly, never as part of `npm test`.
 *
 *   npm run live           free checks only (every call is rejected before
 *                          inference: 4xx, or a listing GET)
 *   npm run live:billed    adds the accepted calls; each is itemized in the
 *                          ledger with the model, the cap asked for and the
 *                          tokens it spent
 *
 * Cost classes, stated per check (pi-provider-plugin § Cost discipline):
 *   [free]    rejected before inference — a 4xx discloses the number it needs
 *   [billed]  accepted on a priced id; `max_tokens` ≤ 300 and a tiny prompt
 *
 * The key comes from REKA_API_KEY, else `secret.env` (KEY=…), else
 * ~/.pi/agent/auth.json. Nothing here writes state.
 */

import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getOverflowPatterns, isContextOverflow, isRetryableAssistantError } from "@earendil-works/pi-ai";
import { CATALOG } from "../catalog.ts";
import { DEFAULT_BASE_URL } from "../models.ts";

const BILLED = process.argv.includes("--billed");
const BASE = (process.env.REKA_BASE_URL ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
const PACE_MS = 400;

interface Row {
  check: string;
  model: string;
  surface: string;
  status: number;
  /** The cap the call asked for — not a field read out of a stream. */
  cap: number | null;
  /** Tokens the call actually spent, from the parsed body. */
  tokens: number | null;
  cls: "free" | "billed";
}

const ledger: Row[] = [];
const skipped: { check: string; model: string; code: string }[] = [];
let failures = 0;

function pass(name: string, detail = ""): void {
  console.log(`[PASS] ${name}${detail ? `\n       ${detail}` : ""}`);
}

function skip(name: string, detail: string): void {
  console.log(`[SKIP] ${name}\n       ${detail}`);
}

function fail(name: string, detail: string): void {
  failures += 1;
  console.log(`[FAIL] ${name}\n       ${detail}`);
}

function resolveKey(): string {
  const env = process.env.REKA_API_KEY?.trim();
  if (env) return env;
  const secret = join(import.meta.dirname, "..", "secret.env");
  if (existsSync(secret)) {
    for (const line of readFileSync(secret, "utf8").split("\n")) {
      const match = /^\s*(?:KEY|REKA_API_KEY)\s*=\s*(.+?)\s*$/.exec(line);
      if (match) return match[1];
    }
  }
  const authFile = join(homedir(), ".pi", "agent", "auth.json");
  if (existsSync(authFile)) {
    const parsed = JSON.parse(readFileSync(authFile, "utf8")) as Record<string, any>;
    const key = parsed?.reka?.apiKey ?? parsed?.reka?.key;
    if (typeof key === "string" && key) return key;
  }
  throw new Error("no key: set REKA_API_KEY, write KEY=… into secret.env, or /login reka");
}

const KEY = resolveKey();
const FAKE_KEY = "reka-harness-fake-key-not-real";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function call(
  path: string,
  body: unknown,
  opts: { check: string; cls: Row["cls"]; model?: string; cap?: number | null; key?: string; auth?: "bearer" | "x-api-key"; headers?: Record<string, string> } ,
): Promise<{ status: number; json: any }> {
  await sleep(PACE_MS);
  const headers: Record<string, string> = { "content-type": "application/json", ...(opts.headers ?? {}) };
  if (opts.auth === "x-api-key") {
    headers["x-api-key"] = opts.key ?? KEY;
    headers["anthropic-version"] = "2023-06-01";
  } else {
    headers.authorization = `Bearer ${opts.key ?? KEY}`;
  }
  const doFetch = () =>
    fetch(`${BASE}${path}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });

  let response = await doFetch();
  let json = await response.json().catch(() => undefined);
  // A 429 here is never this account's limit: the body says which kind it is
  // (`model_at_capacity` = the model is out of serving slots). Pace, retry, and
  // if the model stays full, skip the check instead of recording a finding
  // (pitfalls C26: a cluster/model limit is not your limit and not a verdict).
  for (let attempt = 1; response.status === 429 && attempt <= 2; attempt += 1) {
    const code = json?.error?.code;
    console.log(`       … 429 ${code ?? ""} on ${opts.check}, retry ${attempt}/2 in ${attempt * 8}s`);
    await sleep(attempt * 8_000);
    response = await doFetch();
    json = await response.json().catch(() => undefined);
  }
  if (response.status === 429) {
    skipped.push({ check: opts.check, model: opts.model ?? "—", code: json?.error?.code ?? "429" });
  }

  if (response.ok) {
    ledger.push({
      check: opts.check,
      model: opts.model ?? String((body as { model?: string })?.model ?? "—"),
      surface: path,
      status: response.status,
      cap: opts.cap ?? null,
      tokens: json?.usage?.completion_tokens ?? json?.usage?.output_tokens ?? null,
      cls: opts.cls,
    });
  }
  return { status: response.status, json };
}

function checkLedger(): void {
  // A ledger check that cannot disagree with its data is decoration (L42). In a
  // free-only run the correct ledger is *empty* — a 2xx there would mean a probe
  // designed as a rejection was accepted and billed.
  if (!BILLED) {
    if (ledger.length === 0) pass("ledger: no accepted call in a free-only run — nothing was billed");
    else fail("ledger", `${ledger.length} accepted call(s) in a free-only run — a rejection probe was billed`);
    return;
  }
  try {
    assert.ok(ledger.length > 0, "the ledger is empty although billed checks ran — usage was never captured");
    for (const row of ledger) {
      assert.ok(row.model !== "—", `${row.check}: a row has no model`);
      assert.ok(row.cap !== null || row.surface === "/models", `${row.check}: cap was not recorded`);
      assert.ok(row.tokens !== null, `${row.check}: token count missing (usage never arrived)`);
    }
    const billed = ledger.filter((r) => r.cls === "billed");
    const spend = billed.reduce((sum, row) => sum + (row.tokens ?? 0), 0);
    pass(
      `ledger: ${ledger.length} accepted calls (${billed.length} billed, ${spend} output tokens, derived cost ≈ $${derivedCost().toFixed(5)})`,
    );
    for (const row of ledger) {
      console.log(
        `       ${row.cls.padEnd(6)} ${row.surface.padEnd(20)} ${row.model.padEnd(26)} cap=${String(row.cap).padEnd(7)} out=${row.tokens}`,
      );
    }
  } catch (error) {
    fail("ledger", (error as Error).message);
  }
}

/**
 * Derived, not reported: the responses carry no cost field, so the figure is
 * listing price × usage. Zero-priced models contribute nothing.
 */
function derivedCost(): number {
  let total = 0;
  for (const row of ledger) {
    if (row.cls !== "billed") continue;
    const entry = CATALOG.find((e) => e.id === row.model);
    if (!entry) continue;
    total += ((row.tokens ?? 0) / 1e6) * entry.usd.output;
  }
  return total;
}

async function checkListing(): Promise<void> {
  const response = await fetch(`${BASE}/models`, { headers: { authorization: `Bearer ${KEY}` } });
  const body = await response.json().catch(() => undefined);
  if (response.status !== 200) return fail("listing", `GET /models answered ${response.status}`);
  const ids: string[] = (body?.data ?? []).map((m: any) => m.id).filter(Boolean);
  const missing = CATALOG.filter((entry) => !ids.includes(entry.id)).map((e) => e.id);
  if (missing.length) return fail("listing", `catalog ids absent from the gateway: ${missing.join(", ")}`);
  const unknown = ids.filter((id) => !CATALOG.some((e) => e.id === id));
  pass(
    `listing: ${ids.length} ids, all ${CATALOG.length} catalog entries present` +
      (unknown.length ? ` — ${unknown.length} new id(s) the overlay will pick up: ${unknown.join(", ")}` : ""),
  );
}

async function checkKeyOracle(): Promise<void> {
  const good = await call(
    "/chat/completions",
    { model: "reka-harness-impossible-id", messages: [{ role: "user", content: "hi" }], max_tokens: 1 },
    { check: "key-oracle-good", cls: "free" },
  );
  const goodCode = good.json?.error?.code;
  if (goodCode === "model_not_found") pass(`key oracle: a good key answers 404 model_not_found (free)`);
  else fail("key oracle (good key)", `expected model_not_found, got ${good.status} ${JSON.stringify(good.json)}`);

  const bad = await call(
    "/chat/completions",
    { model: "reka-harness-impossible-id", messages: [{ role: "user", content: "hi" }], max_tokens: 1 },
    { check: "key-oracle-bad", cls: "free", key: FAKE_KEY },
  );
  if (bad.status === 401 && bad.json?.error?.code === "invalid_api_key") {
    pass("key oracle: a fake key answers 401 invalid_api_key (free, the control)");
  } else {
    fail("key oracle (fake key)", `expected 401 invalid_api_key, got ${bad.status} ${JSON.stringify(bad.json)}`);
  }

  // Documented, not assumed: on this gateway auth runs *before* body validation,
  // so an empty body does separate the two key states — and it is still not the
  // oracle the plugin uses, because the impossible-id probe names the reason
  // (`model_not_found` vs `invalid_api_key`) instead of inferring it from a 400.
  const empty = await call("/chat/completions", {}, { check: "empty-body", cls: "free" });
  const emptyFake = await call("/chat/completions", {}, { check: "empty-body-fake", cls: "free", key: FAKE_KEY });
  if (empty.status === 400 && empty.json?.error?.code === "invalid_request" && emptyFake.status === 401) {
    pass("empty body: 400 invalid_request for a good key, 401 for a fake one (auth precedes body validation)");
  } else {
    fail(
      "empty body",
      `good=${empty.status} ${empty.json?.error?.code} fake=${emptyFake.status} — the ordering changed; the "empty body proves nothing" note may apply now`,
    );
  }
}

async function checkThinkingEnum(): Promise<void> {
  const bogus = await call(
    "/chat/completions",
    { model: "deepseek41-flash", messages: [{ role: "user", content: "hi" }], max_tokens: 1, reasoning_effort: "bogus" },
    { check: "effort-enum", cls: "free" },
  );
  if (bogus.status === 400 && bogus.json?.error?.code === "invalid_value") {
    pass(
      `reasoning_effort is range-checked: ${String(bogus.json.error.message).slice(0, 90)}…`,
    );
  } else {
    fail("effort enum", `expected 400 invalid_value, got ${bogus.status} ${JSON.stringify(bogus.json)}`);
  }
}

async function checkOverflow(): Promise<void> {
  // 10× the smallest window; the request is rejected pre-inference, so free.
  const filler = "The quick brown fox jumps over the lazy dog. ".repeat(15) + "\n";
  const prompt = filler.repeat(700);
  const overflow = await call(
    "/chat/completions",
    { model: "reka-edge-2603", messages: [{ role: "user", content: prompt }], max_tokens: 1 },
    { check: "overflow", cls: "free", model: "reka-edge-2603", cap: 1 },
  );
  if (overflow.status !== 400 || overflow.json?.error?.code !== "context_length_exceeded") {
    return fail(
      "overflow",
      `expected 400 context_length_exceeded, got ${overflow.status} ${JSON.stringify(overflow.json).slice(0, 200)}`,
    );
  }
  const message = {
    role: "assistant" as const,
    stopReason: "error" as const,
    errorMessage: `400: ${JSON.stringify(overflow.json.error)}`,
    provider: "reka",
  };
  const overflowed = isContextOverflow(message as any, 16_384);
  const retryable = isRetryableAssistantError(message as any);
  if (overflowed && !retryable) {
    const matched = getOverflowPatterns().filter((p: RegExp) => p.test(message.errorMessage));
    pass(
      `overflow: wording matches pi's own patterns (${matched.length}) → auto-compaction fires, no rewrite`,
      String(overflow.json.error.message),
    );
  } else {
    fail("overflow classification", `isContextOverflow=${overflowed} isRetryable=${retryable}`);
  }
}

async function checkSurfaces(): Promise<void> {
  // /responses exists and refuses to stream — the reason it is not registered.
  const streamed = await call(
    "/responses",
    { model: "glm5.3-flash", input: "hi", max_output_tokens: 1, stream: true },
    { check: "responses-stream", cls: "free" },
  );
  if (streamed.status === 400 && /[Ss]treaming is not supported/.test(JSON.stringify(streamed.json))) {
    pass("surfaces: /responses refuses to stream → pi cannot use it (state 2, documented)");
  } else {
    fail(
      "surfaces (/responses streaming)",
      `expected the documented refusal, got ${streamed.status} ${JSON.stringify(streamed.json).slice(0, 200)}. ` +
        `If streaming now works, the surface decision is stale — re-evaluate before changing the plugin.`,
    );
  }

  // /messages authenticates with pi's own header convention (x-api-key).
  const messages = await call(
    "/messages",
    { model: "reka-harness-impossible-id", messages: [{ role: "user", content: "hi" }], max_tokens: 1 },
    { check: "messages-xapikey", cls: "free", auth: "x-api-key" },
  );
  if (messages.status === 400 && /valid:/.test(JSON.stringify(messages.json))) {
    pass("surfaces: /messages accepts x-api-key and names its own model list (state 2, documented)");
  } else {
    fail("surfaces (/messages auth)", `expected a model-list 400, got ${messages.status}`);
  }
}

/** Billed checks: accepted calls, each bounded by `max_tokens`. */
async function checkThinkingReadout(): Promise<void> {
  const rows: string[] = [];
  for (const entry of CATALOG) {
    if (entry.thinking.kind === "none") continue;
    const { status, json } = await call(
      "/chat/completions",
      {
        model: entry.id,
        messages: [{ role: "user", content: "Say OK." }],
        max_tokens: 128,
        reasoning_effort: entry.thinking.kind === "effort" ? entry.thinking.off : "minimal",
      },
      { check: "thinking-off", cls: "billed", model: entry.id, cap: 128 },
    );
    if (status !== 200) {
      fail(`thinking off (${entry.id})`, `status ${status} ${JSON.stringify(json).slice(0, 160)}`);
      continue;
    }
    const reasoning =
      json?.usage?.completion_tokens_details?.reasoning_tokens ??
      json?.usage?.output_tokens_details?.reasoning_tokens ??
      null;
    // Not every model reports the reasoning counter, but every reasoning model
    // puts its trace in `reasoning_content`; a forced thinker is proven by
    // either signal, never by the counter alone.
    const trace = String(json?.choices?.[0]?.message?.reasoning_content ?? "");
    const echoed = json?.model;
    if (echoed && echoed !== entry.id) {
      fail(`thinking off (${entry.id})`, `the gateway answered as "${echoed}" — record the reroute`);
      continue;
    }
    if (entry.thinking.kind === "effort") {
      // Claim: this model's off token stops reasoning. glm5.3-flash's off is a
      // *near*-off (measured 0 in 7 of 8 runs, 11 in the eighth), while `none`
      // on that model produces 24–101 — so the two regimes are separated by a
      // measured gap, and NEAR_OFF is where the boundary sits.
      const NEAR_OFF = 16;
      const value = reasoning ?? 0;
      if (value <= NEAR_OFF) rows.push(`${entry.id}=off(${reasoning})`);
      else fail(`thinking off (${entry.id})`, `expected ≤ ${NEAR_OFF} reasoning tokens, got ${reasoning}`);
    } else {
      const thinking = (reasoning ?? 0) > 0 || trace.trim().length > 0;
      if (thinking) rows.push(`${entry.id}=always(${reasoning ?? `rc:${trace.trim().length}`})`);
      else fail(`thinking off (${entry.id})`, `expected reasoning on a forced thinker, got ${reasoning} and no reasoning_content`);
    }
  }
  if (rows.length) pass(`thinking switch readout: ${rows.join(", ")}`);
}

async function checkTools(): Promise<void> {
  const { status, json } = await call(
    "/chat/completions",
    {
      model: "glm5.3-flash",
      messages: [{ role: "user", content: "What is the weather in Paris? Use the tool." }],
      max_tokens: 200,
      reasoning_effort: "minimal",
      tools: [
        {
          type: "function",
          function: {
            name: "get_weather",
            description: "Get the current weather for a city",
            parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
          },
        },
      ],
    },
    { check: "tools", cls: "billed", model: "glm5.3-flash", cap: 200 },
  );
  const call0 = json?.choices?.[0];
  if (status === 200 && call0?.finish_reason === "tool_calls" && call0?.message?.tool_calls?.[0]?.function?.name === "get_weather") {
    pass(`tool round-trip: finish_reason=tool_calls, args ${call0.message.tool_calls[0].function.arguments}`);
  } else {
    fail("tool round-trip", `status ${status}, body ${JSON.stringify(json).slice(0, 240)}`);
  }
}

async function checkVision(): Promise<void> {
  // A control image with a colour the prompt never names, generated here so the
  // fixture cannot rot (L40).
  const { deflateSync } = await import("node:zlib");
  const width = 64;
  const rows: Buffer[] = [];
  for (let y = 0; y < width; y += 1) rows.push(Buffer.from([0, ...Array.from({ length: width }, () => [0, 0, 255]).flat()]));
  const raw = Buffer.concat(rows);
  const crc = (buf: Buffer) => {
    let c = ~0;
    for (const byte of buf) {
      c ^= byte;
      for (let k = 0; k < 8; k += 1) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
    return ~c >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc(body));
    return Buffer.concat([length, body, sum]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(width, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
  const dataUrl = `data:image/png;base64,${png.toString("base64")}`;
  const content = [
    { type: "text", text: "This image is one solid colour. Name the colour in one word." },
    { type: "image_url", image_url: { url: dataUrl } },
  ];

  const seen = await call(
    "/chat/completions",
    { model: "qwen3.8-27b", messages: [{ role: "user", content }], max_tokens: 120, reasoning_effort: "low" },
    { check: "vision", cls: "billed", model: "qwen3.8-27b", cap: 120 },
  );
  const answer = String(seen.json?.choices?.[0]?.message?.content ?? "").toLowerCase();
  if (seen.status === 200 && /blue/.test(answer)) {
    pass(`vision: qwen3.8-27b named the colour (${answer.trim().slice(0, 40)}), prompt_tokens ${seen.json?.usage?.prompt_tokens}`);
  } else {
    fail("vision", `expected "blue", got ${seen.status} ${JSON.stringify(seen.json).slice(0, 240)}`);
  }

  // The control: a text-only model must refuse, not silently drop the image.
  const control = await call(
    "/chat/completions",
    { model: "reka-flash-3", messages: [{ role: "user", content }], max_tokens: 120 },
    { check: "vision-control", cls: "billed", model: "reka-flash-3", cap: 120 },
  );
  if (control.status === 400 && /not a multimodal model/.test(JSON.stringify(control.json))) {
    pass("vision control: a text-only model refuses the image (no silent drop)");
  } else {
    fail(
      "vision control",
      `expected 400 "not a multimodal model", got ${control.status} ${JSON.stringify(control.json).slice(0, 200)}`,
    );
  }
}

async function checkCache(): Promise<void> {
  const prefix =
    "Reference notes for a hypothetical system. " +
    Array.from({ length: 700 }, (_, i) => `token${i % 97}${i}`).join(" ");
  const body = (): unknown => ({
    model: "deepseek41-flash",
    messages: [
      { role: "system", content: prefix },
      { role: "user", content: "Say OK." },
    ],
    max_tokens: 8,
    reasoning_effort: "none",
  });
  const first = await call("/chat/completions", body(), {
    check: "cache-cold",
    cls: "billed",
    model: "deepseek41-flash",
    cap: 8,
  });
  const second = await call("/chat/completions", body(), {
    check: "cache-warm",
    cls: "billed",
    model: "deepseek41-flash",
    cap: 8,
  });
  const cached = second.json?.usage?.prompt_tokens_details?.cached_tokens;
  const prompt = second.json?.usage?.prompt_tokens;
  // Never assert the first call misses: an implicit cache can already be warm.
  if (typeof cached === "number" && cached > 0) {
    pass(`cache: ${cached}/${prompt} prompt tokens reported as cache hits (first call: ${first.json?.usage?.prompt_tokens_details?.cached_tokens ?? "?"})`);
  } else {
    fail("cache", `second call reported cached_tokens=${cached} of ${prompt} — the prefix cache is not reporting`);
  }
}

async function main(): Promise<void> {
  console.log(`Reka live checks against ${BASE}`);
  console.log(`mode: ${BILLED ? "free + billed (--billed)" : "free only"}   key: …${KEY.slice(-4)}`);
  await checkListing();
  await checkKeyOracle();
  await checkThinkingEnum();
  await checkOverflow();
  await checkSurfaces();
  if (BILLED) {
    await checkThinkingReadout();
    await checkTools();
    await checkVision();
    await checkCache();
  } else {
    console.log("[SKIP] thinking readout, tools, vision, cache — they accept calls; run `npm run live:billed`");
  }
  checkLedger();
  if (skipped.length) {
    skip(
      `${skipped.length} check(s) skipped — the model was at capacity, not the account`,
      skipped.map((row) => `${row.check} (${row.model}, ${row.code})`).join(", "),
    );
  }
  console.log(
    failures === 0
      ? `\nall checks passed${skipped.length ? ` (${skipped.length} skipped)` : ""}`
      : `\n${failures} check(s) failed`,
  );
  if (failures > 0) process.exitCode = 1;
}

await main();
