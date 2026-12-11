/**
 * Catalog → pi Model conversion: currency (already USD), thinking maps, compat
 * pinning, and the shape an unknown id gets from the live overlay.
 */

import assert from "node:assert/strict";
import test, { describe } from "node:test";
import { CATALOG, CATALOG_BY_ID } from "../catalog.ts";
import {
  buildModels,
  CHAT_COMPAT,
  DEFAULT_BASE_URL,
  isKnownId,
  normalizeId,
  UNKNOWN_MODEL_DEFAULTS,
  unknownModelToModel,
} from "../models.ts";

describe("entryToModel", () => {
  test("converts USD-per-1M prices without an FX layer, cacheWrite stays 0", () => {
    const model = buildModels(DEFAULT_BASE_URL).find((m) => m.id === "deepseek41-flash");
    assert.ok(model);
    assert.deepEqual(model.cost, { input: 0.036, output: 0.4, cacheRead: 0.006, cacheWrite: 0 });
  });

  test("every model carries the pinned chat compat block, by value", () => {
    for (const model of buildModels(DEFAULT_BASE_URL)) {
      assert.equal(model.api, "openai-completions");
      assert.equal(model.provider, "reka");
      assert.deepEqual(model.compat, CHAT_COMPAT);
      // By value, not by reference: a per-model mutation must not leak.
      assert.notEqual(model.compat, CHAT_COMPAT);
    }
  });

  test("a reasoning model gets a complete map; a non-reasoner gets none", () => {
    const models = new Map(buildModels(DEFAULT_BASE_URL).map((m) => [m.id, m]));
    const deepseek = models.get("deepseek41-flash");
    assert.equal(deepseek?.reasoning, true);
    assert.equal(deepseek?.thinkingLevelMap?.off, "none");
    const edge = models.get("reka-edge-2603");
    assert.equal(edge?.reasoning, false);
    assert.equal(edge?.thinkingLevelMap, undefined);
  });

  test("the measured per-model off quirk survives conversion", () => {
    const models = new Map(buildModels(DEFAULT_BASE_URL).map((m) => [m.id, m]));
    assert.equal(models.get("glm5.3-flash")?.thinkingLevelMap?.off, "minimal");
    assert.equal(models.get("ergo")?.thinkingLevelMap?.off, null);
    assert.equal(models.get("reka-flash-3")?.thinkingLevelMap?.off, null);
  });

  test("no model declares promptCache — pi's cache warmer would send billed requests", () => {
    for (const model of buildModels(DEFAULT_BASE_URL)) {
      assert.equal(model.promptCache, undefined, `${model.id} would enable cache warming`);
    }
  });

  test("rank and label reach the Model, and nothing else gains them", () => {
    const models = new Map(buildModels(DEFAULT_BASE_URL).map((m) => [m.id, m]));
    assert.equal(models.get("reka-edge-2603")?.rank, 1);
    assert.match(models.get("reka-edge-2603")?.label ?? "", /vision/i);
    assert.equal(models.get("reka-flash-3")?.rank, 1);
    assert.equal(models.get("deepseek41-flash")?.rank, undefined);
    assert.equal(models.get("deepseek41-flash")?.label, undefined);
  });

  test("the model count matches the catalog", () => {
    assert.equal(buildModels(DEFAULT_BASE_URL).length, CATALOG.length);
  });
});

describe("unknown ids from the live overlay", () => {
  test("price stays zero rather than invented, and no thinking is claimed", () => {
    const model = unknownModelToModel("some-new-vendor-3", DEFAULT_BASE_URL);
    assert.deepEqual(model.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    assert.equal(model.reasoning, false);
    assert.equal(model.thinkingLevelMap, undefined);
    assert.deepEqual(model.input, ["text"]);
  });

  test("family guesses only widen the window, never a capability", () => {
    const qwen = unknownModelToModel("qwen9-72b", DEFAULT_BASE_URL);
    assert.equal(qwen.contextWindow, 1_048_576);
    assert.equal(qwen.reasoning, false);
    const edge = unknownModelToModel("reka-edge-2701", DEFAULT_BASE_URL);
    assert.equal(edge.contextWindow, 16_384);
    const stranger = unknownModelToModel("zzz-unknown", DEFAULT_BASE_URL);
    assert.equal(stranger.contextWindow, UNKNOWN_MODEL_DEFAULTS.contextWindow);
  });
});

describe("the known = registered ∪ excluded predicate", () => {
  test("registered ids are known, with either separator spelling", () => {
    for (const entry of CATALOG) assert.equal(isKnownId(entry.id), true);
    assert.equal(normalizeId("GLM5.3_Flash"), "glm5.3-flash");
  });

  test("non-chat modality names are known so a refresh cannot re-add them", () => {
    assert.equal(isKnownId("reka-embed-3"), true);
    assert.equal(isKnownId("some-rerank-model"), true);
  });

  test("a genuinely new chat id is not known", () => {
    assert.equal(isKnownId("qwen9-72b"), false);
    assert.equal(CATALOG_BY_ID.has("qwen9-72b"), false);
  });
});
