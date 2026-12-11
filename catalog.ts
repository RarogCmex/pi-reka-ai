/**
 * Curated Reka AI catalog for https://api.reka.ai/v1.
 *
 * Provenance (all read 2026-12-11):
 *   ids / windows / caps / prices / modalities
 *     GET /v1/models  (live, one call, key required — a keyless call answers
 *     401 missing_api_key, so the listing is not a public catalog)
 *   thinking vocabulary
 *     POST /v1/chat/completions with reasoning_effort=bogus → 400 invalid_value
 *     "Supported values are: 'none', 'minimal', 'low', 'medium', 'high',
 *     'xhigh', and 'max'." — validated, not merely accepted.
 *   per-model off switch
 *     one `"Say OK."` call per model × {none, minimal} at max_tokens 128,
 *     reading completion_tokens_details.reasoning_tokens (2026-12-11):
 *       off=0 for qwen3.6/qwen3.8/deepseek41-*(both)/kimi/inkling/glm5.3
 *       glm5.3-flash: none → 58/101/69 reasoning tokens over three runs,
 *                     minimal → 0/0  ⇒ this model's off token is "minimal"
 *       ergo:         none → 32/46/56      ⇒ no off switch, driven by "no
 *                     reasoning_effort" and still reasoning
 *       reka-flash-3: reasoning_content non-empty at every level ⇒ forced
 *       reka-edge-2603: no reasoning_content, no reasoning_tokens field at all
 *
 * What is NOT measured, and is therefore published as the vendor states it:
 *   - context windows and output caps. The cap oracle is DEAD on this gateway:
 *     max_tokens=99999999 returned HTTP 200 and a normal completion on all 11
 *     ids (2026-12-11, 11 calls, all accepted → billed). With no rejection
 *     there is no disclosed ceiling, and measuring a window by filling it costs
 *     real money (pi-provider-pitfalls L18). The window is *enforced*, however —
 *     a 105 711-token prompt answered 400 "This model's maximum context length
 *     is 16384 tokens" — so compaction still fires (see errors.ts).
 *   - image consumption per model. qwen3.8-27b named the colour of a generated
 *     64×64 blue PNG ("Blue", prompt_tokens 120) while text-only reka-flash-3
 *     rejected the same body with `400 reka-flash-3 is not a multimodal model`
 *     — a control pair, so "images work" is measured for qwen3.8. The other
 *     image-capable ids are listed by the vendor and marked † below.
 *
 * Prices are USD per 1M tokens, derived exactly from the listing's per-token
 * strings (×1e6, no rounding loss). The listing is the billing source — no
 * pricing page was consulted, and no second fiat column exists to disagree.
 */

import type { ThinkingLevelMap } from "@earendil-works/pi-ai";

/** Every chat model on this gateway speaks the OpenAI chat-completions shape. */
export type GatewayApi = "openai-completions";

/** USD per 1M tokens, as published by `GET /v1/models`. */
export interface UsdPrice {
  input: number;
  output: number;
  /** `pricing.input_cache_read`; 0 where the listing publishes 0. */
  cacheRead: number;
}

/**
 * How a Reka model spends reasoning tokens.
 *
 * All three kinds speak the same wire vocabulary (`reasoning_effort` with the
 * seven values none…max). What differs is whether the *off* token actually
 * stops reasoning, and the answer was measured per model — see the header.
 */
export type ThinkingControl =
  /** No reasoning at all: no `reasoning_content`, no reasoning_tokens. */
  | { kind: "none" }
  /** `off` maps to a real disable token; every level is honoured. */
  | { kind: "effort"; off: string; levels: ThinkingLevelMap }
  /** Cannot be turned off: `off` is hidden so pi clamps up instead of lying. */
  | { kind: "always"; levels: ThinkingLevelMap };

/**
 * The level map every reasoning model shares. All seven levels are present
 * explicitly — an omitted entry would let pi's internal name (`medium`,
 * `xhigh`) reach the wire (pi-provider-pitfalls T3), and `xhigh`/`max` are
 * only offered when explicitly mapped.
 */
function effortLevels(off: string | null): ThinkingLevelMap {
  return {
    off,
    minimal: "minimal",
    low: "low",
    medium: "medium",
    high: "high",
    xhigh: "xhigh",
    max: "max",
  };
}

/** `off` → "none": measured zero reasoning tokens on 2026-12-11. */
const EFFORT_OFF_NONE: ThinkingControl = { kind: "effort", off: "none", levels: effortLevels("none") };

/**
 * glm5.3-flash inverts the scale's bottom: `none` still reasons (24–101 tokens
 * across five runs) while `minimal` is a *near*-off — 0 reasoning tokens in 7 of
 * 8 measured runs, 11 in the eighth. So its off token is "minimal", and
 * `minimal` maps there too. The gap between the two regimes (≤11 vs ≥24) is what
 * makes this a measurement rather than a guess; the harness accepts ≤16 as "off"
 * and prints the actual number.
 */
const EFFORT_OFF_MINIMAL: ThinkingControl = {
  kind: "effort",
  off: "minimal",
  levels: effortLevels("minimal"),
};

/** No off token exists; `minimal` is the lowest honest level. */
const EFFORT_ALWAYS: ThinkingControl = { kind: "always", levels: effortLevels(null) };

export interface CatalogEntry {
  /** Exact Reka id — case-sensitive; a wrong id 404s with `model_not_found`. */
  id: string;
  name: string;
  contextWindow: number;
  /** `max_output_length` from the listing; not measurable for free (see header). */
  maxTokens: number;
  /**
   * What pi can attach. The listing also advertises `video` on several ids;
   * pi has no video part, so it is clamped out rather than advertised.
   */
  input: ("text" | "image")[];
  thinking: ThinkingControl;
  usd: UsdPrice;
  /**
   * Placement in the picker. pi sorts similar matches by `rank` (lower first)
   * and shows `label` next to the id, so a model that is the wrong tool for a
   * coding agent can stay selectable without being the default a fuzzy match
   * lands on. Only demoted entries carry these.
   */
  rank?: number;
  label?: string;
  /** Free-text caveat surfaced in the README; pi's Model has no notes field. */
  note?: string;
}

export const CATALOG: readonly CatalogEntry[] = [
  {
    id: "qwen3.6-27b",
    name: "Qwen3.6 27B",
    contextWindow: 262_144,
    maxTokens: 32_768,
    input: ["text"],
    thinking: EFFORT_OFF_NONE,
    usd: { input: 0.203, output: 2.24, cacheRead: 0.102 },
    note: "text-only passthrough; the priciest input per token in the catalog",
  },
  {
    id: "qwen3.8-27b",
    name: "Qwen3.8 27B",
    contextWindow: 262_144,
    // The listing publishes max_output_length == context_length here. That is
    // not a shared-budget hazard on this gateway: max_tokens is not range-
    // checked at all (99999999 was accepted), so prompt + max_tokens is never
    // validated. Published verbatim rather than invented down.
    maxTokens: 262_144,
    input: ["text", "image"],
    thinking: EFFORT_OFF_NONE,
    usd: { input: 0.15, output: 0.7, cacheRead: 0.04 },
    note: "images measured 2026-12-11 (named the colour of a generated PNG)",
  },
  {
    id: "reka-edge-2603",
    name: "Reka Edge 2603",
    contextWindow: 16_384,
    maxTokens: 16_384,
    input: ["text", "image"],
    thinking: { kind: "none" },
    usd: { input: 0.1, output: 0.1, cacheRead: 0 },
    // A 7B vision-language model built for image understanding, video analysis
    // and object detection (huggingface.co/RekaAI/reka-edge-2603, read
    // 2026-12-11). Not a coding model: demoted, not hidden — it is genuinely the
    // right tool for a screenshot or a video frame.
    rank: 1,
    label: "vision / video, 7B — not for code",
    note: "no reasoning at all; 16K window and a vision-first 7B — never a default for code",
  },
  {
    id: "deepseek41-flash-20261017",
    name: "DeepSeek V4.1 Flash 1017",
    contextWindow: 1_048_576,
    maxTokens: 393_216,
    input: ["text", "image"],
    thinking: EFFORT_OFF_NONE,
    usd: { input: 0.1, output: 0.6, cacheRead: 0.003 },
    note: "dated snapshot of the same model as deepseek41-flash",
  },
  {
    id: "deepseek41-flash",
    name: "DeepSeek V4.1 Flash",
    contextWindow: 1_048_576,
    maxTokens: 393_216,
    input: ["text", "image"],
    thinking: EFFORT_OFF_NONE,
    usd: { input: 0.036, output: 0.4, cacheRead: 0.006 },
    note: "cheapest input in the catalog; the harness's workhorse",
  },
  {
    id: "reka-flash-3",
    name: "Reka Flash 3",
    contextWindow: 65_536,
    maxTokens: 65_536,
    input: ["text"],
    thinking: EFFORT_ALWAYS,
    usd: { input: 0.1, output: 0.2, cacheRead: 0 },
    // A 21B English-only reasoner from Reka's previous generation
    // (huggingface.co/RekaAI/reka-flash-3, read 2026-12-11); its own model card
    // says it is not for knowledge-intensive work. Kept selectable, demoted.
    rank: 1,
    label: "legacy 21B, English-only",
    note: "always reasons (reasoning_content at every level); off is hidden",
  },
  {
    id: "glm5.3",
    name: "GLM 5.3",
    contextWindow: 1_048_576,
    maxTokens: 262_144,
    input: ["text"],
    thinking: EFFORT_OFF_NONE,
    usd: { input: 0.6, output: 1.1, cacheRead: 0.2 },
  },
  {
    id: "ergo",
    name: "Amazon Ergo",
    contextWindow: 1_048_576,
    maxTokens: 131_072,
    input: ["text"],
    thinking: EFFORT_ALWAYS,
    usd: { input: 1.0, output: 3.0, cacheRead: 0.03 },
    // Amazon's frontier open-weights model for software engineering and agentic
    // workflows: 1.1T params MoE / 55B active, 1M window, 74.2% DeepSWE, 46.2%
    // Terminal-Bench 4.0 (huggingface.co/Amazon-FMR/Ergo, read 2026-12-11).
    // Bedrock prices it at $1 / $3 / $0.03 per 1M — identical to this listing.
    note: "always reasons; SWE/agentic specialists' model at premium price — off is hidden",
  },
  {
    id: "kimi-k3.1-pro",
    name: "Kimi K3.1 Pro",
    contextWindow: 1_048_576,
    maxTokens: 1_048_576,
    input: ["text", "image"],
    thinking: EFFORT_OFF_NONE,
    usd: { input: 1.4, output: 7.0, cacheRead: 0.14 },
    note: "priciest model; listed output cap equals the window",
  },
  {
    id: "glm5.3-flash",
    name: "GLM 5.3 Flash",
    contextWindow: 1_048_576,
    maxTokens: 131_072,
    input: ["text", "image"],
    thinking: EFFORT_OFF_MINIMAL,
    usd: { input: 0.1, output: 0.3, cacheRead: 0.015 },
    note: "near-off: `minimal` is 0 reasoning tokens in 7 of 8 runs (11 in the eighth); `none` still reasons 24–101",
  },
  {
    id: "inkling-2-small",
    name: "Inkling 2 Small",
    contextWindow: 1_048_576,
    maxTokens: 131_072,
    input: ["text", "image"],
    thinking: EFFORT_OFF_NONE,
    usd: { input: 0.3, output: 1.0, cacheRead: 0.03 },
  },
];

export const CATALOG_BY_ID: ReadonlyMap<string, CatalogEntry> = new Map(
  CATALOG.map((entry) => [entry.id, entry]),
);

/**
 * Ids the gateway lists but this plugin deliberately does not register.
 * Currently empty: the listing carries 11 chat ids and all 11 are registered
 * (no embeddings, no rerankers, no "auto" router). The set exists because
 * "known" must mean "decided" — a future exclusion has to stop a refresh from
 * re-adding the id (pi-provider-pitfalls C28).
 */
export const EXCLUDED_IDS: ReadonlySet<string> = new Set<string>([]);

/** Nothing in the listing is a non-chat modality today; kept as the backstop. */
export const EXCLUDED_PATTERN =
  /(embed|rerank|bge|vector|whisper|stt|tts|asr|speech|audio|ocr|translat|transliter|diariz|moderation|guard)/i;
