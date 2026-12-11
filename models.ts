/**
 * Catalog → pi `Model` conversion.
 *
 * One surface, one compat block, one conversion function. Reka bills in USD, so
 * unlike the CNY/INR siblings there is no FX layer here — the listing's
 * per-token strings are exact, and multiplying by 1e6 loses nothing.
 *
 * The compat flags below are each pinned from a measurement, not from
 * auto-detect: `api.reka.ai` matches no branch of pi's `detectCompat`, so the
 * detected defaults are the vanilla-OpenAI profile, which sends fields this
 * gateway has no use for (see README § compat).
 */

import type {
  AnthropicMessagesCompat,
  Api,
  Model,
  ModelCost,
  OpenAICompletionsCompat,
} from "@earendil-works/pi-ai";
import {
  CATALOG,
  EXCLUDED_IDS,
  EXCLUDED_PATTERN,
  type CatalogEntry,
  type GatewayApi,
  type ThinkingControl,
} from "./catalog.ts";

export type { GatewayApi } from "./catalog.ts";

export const PROVIDER_ID = "reka";
export const DEFAULT_BASE_URL = "https://api.reka.ai/v1";

/** Where keys are created. Printed by `/login` and by the auth help entry. */
export const API_KEYS_URL = "https://dashboard.reka.ai";

/**
 * Chat-completions compat for the Reka gateway.
 *
 *  - maxTokensField "max_tokens"      the listing's own
 *                                     `supported_sampling_parameters` names
 *                                     `max_tokens` and not
 *                                     `max_completion_tokens`; both are honoured
 *                                     live (cap 2 and 6 both bit), so the
 *                                     documented field wins.
 *  - supportsReasoningEffort true     `reasoning_effort` is range-checked:
 *                                     `bogus` → 400 invalid_value listing the
 *                                     seven valid values. This is a real knob,
 *                                     not an accepted-and-ignored one.
 *  - thinkingFormat "openai"          a top-level `reasoning_effort` string,
 *                                     which is exactly what the gateway reads.
 *  - supportsDeveloperRole false      `role:"developer"` returns 200, but nothing
 *                                     observable separates honoured from
 *                                     dropped; `system` is the shape vLLM
 *                                     documents. Pin the safe one.
 *  - supportsStore false              `store` is not a documented field and the
 *                                     gateway is stateless (no
 *                                     `previous_response_id` support anywhere).
 *  - supportsLongCacheRetention false the completions default is true, which
 *                                     would send `prompt_cache_retention` to a
 *                                     gateway that caches implicitly and has no
 *                                     retention knob.
 *  - supportsStrictMode false         tool schemas are not documented as strict;
 *                                     pi's constrained tools stay non-strict.
 *  - promptCacheKeyMode "disabled"    measured: the prefix cache is automatic
 *                                     and needs no routing key (call 2 of a
 *                                     1 741-token prefix reported
 *                                     cached_tokens 1664 with no such field).
 *                                     Disabling is assertable; silence is not.
 *  - supportsUsageInStreaming true    `stream_options.include_usage` works: a
 *                                     final chunk with `choices: []` carries
 *                                     usage (measured).
 */
export const CHAT_COMPAT: OpenAICompletionsCompat = {
  maxTokensField: "max_tokens",
  supportsReasoningEffort: true,
  thinkingFormat: "openai",
  supportsDeveloperRole: false,
  supportsStore: false,
  supportsLongCacheRetention: false,
  supportsStrictMode: false,
  promptCacheKeyMode: "disabled",
  supportsUsageInStreaming: true,
  supportsFinishReason: true,
  requiresToolResultName: false,
  requiresAssistantAfterToolResult: false,
  requiresThinkingAsText: false,
};

/** `/v1/responses` and `/v1/messages` exist; neither is registered (README § surfaces). */
export const RESPONSES_COMPAT: Partial<OpenAICompletionsCompat> = {};
export const MESSAGES_COMPAT: Partial<AnthropicMessagesCompat> = {};

const ZERO_COST: ModelCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

export type RekaModel = Model<GatewayApi>;

function toCost(entry: CatalogEntry): ModelCost {
  return {
    input: entry.usd.input,
    output: entry.usd.output,
    cacheRead: entry.usd.cacheRead,
    // Reka publishes no cache-write price; cached input is billed at cacheRead.
    cacheWrite: 0,
  };
}

/**
 * Thinking control → pi fields. The map is emitted only for a model whose
 * thinking was measured: a map next to `reasoning: false` is a claim that
 * contradicts itself (pi-provider-pitfalls C28).
 */
function thinkingFields(control: ThinkingControl): {
  reasoning: boolean;
  thinkingLevelMap?: Model<GatewayApi>["thinkingLevelMap"];
} {
  if (control.kind === "none") return { reasoning: false };
  return { reasoning: true, thinkingLevelMap: { ...control.levels } };
}

export function entryToModel(entry: CatalogEntry, baseUrl: string): RekaModel {
  const { reasoning, thinkingLevelMap } = thinkingFields(entry.thinking);
  return {
    id: entry.id,
    name: entry.name,
    api: "openai-completions",
    provider: PROVIDER_ID,
    baseUrl,
    reasoning,
    ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
    input: entry.input,
    cost: toCost(entry),
    contextWindow: entry.contextWindow,
    maxTokens: entry.maxTokens,
    // Placement is data, not styling: only entries the catalog demotes carry it.
    ...(entry.rank !== undefined ? { rank: entry.rank } : {}),
    ...(entry.label !== undefined ? { label: entry.label } : {}),
    compat: { ...CHAT_COMPAT },
  };
}

export function buildModels(baseUrl: string): RekaModel[] {
  return CATALOG.map((entry) => entryToModel(entry, baseUrl));
}

/**
 * Conservative shape for an id this build has never seen. Zero cost so pi
 * reports $0.00 rather than an invented number; a small window so compaction
 * fires early; **no** thinking claim, because nothing was measured.
 */
export const UNKNOWN_MODEL_DEFAULTS = {
  contextWindow: 65_536,
  maxTokens: 8_192,
} as const;

/**
 * Family guess for a newly listed id. Reka re-lists other vendors' open-weight
 * models, so the nearest verified family is the honest answer — and it only
 * ever widens a window, never invents a capability: input stays text, thinking
 * stays unclaimed, price stays zero.
 */
export function guessContext(id: string): number {
  if (/^reka-edge/i.test(id)) return 16_384;
  if (/^reka-flash/i.test(id)) return 65_536;
  if (/^(qwen|deepseek|glm|kimi|ergo|inkling|grok|minimax|llama|mistral)/i.test(id)) return 1_048_576;
  return UNKNOWN_MODEL_DEFAULTS.contextWindow;
}

export function guessMaxTokens(id: string): number {
  if (/^reka-edge/i.test(id)) return 16_384;
  if (/^reka-flash/i.test(id)) return 65_536;
  if (/^(qwen|deepseek|glm|kimi|ergo|inkling|grok|minimax|llama|mistral)/i.test(id)) return 131_072;
  return UNKNOWN_MODEL_DEFAULTS.maxTokens;
}

export function unknownModelToModel(id: string, baseUrl: string): RekaModel {
  return {
    id,
    name: id,
    api: "openai-completions",
    provider: PROVIDER_ID,
    baseUrl,
    reasoning: false,
    input: ["text"],
    cost: { ...ZERO_COST },
    contextWindow: guessContext(id),
    maxTokens: guessMaxTokens(id),
    compat: { ...CHAT_COMPAT },
  };
}

/**
 * `known = registered ∪ deliberately excluded`, alias-normalised (lowercase,
 * `_`→`-`). A refresh can neither re-add an id that was decided against nor
 * re-add a different spelling of a registered one.
 */
export function normalizeId(id: string): string {
  return id.trim().toLowerCase().replace(/_/g, "-");
}

export function isKnownId(id: string): boolean {
  const key = normalizeId(id);
  if (CATALOG.some((entry) => normalizeId(entry.id) === key)) return true;
  for (const excluded of EXCLUDED_IDS) if (normalizeId(excluded) === key) return true;
  return EXCLUDED_PATTERN.test(key);
}

/** Type-level helper for tests that want to pin the api id. */
export type RekaApi = Extract<Api, GatewayApi>;
