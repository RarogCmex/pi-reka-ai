/**
 * Catalog invariants.
 *
 * These test the *data*, not the functions that read it: a hand-edited row that
 * silently breaks a rule (a price above the published rate, a level map with a
 * hole, a `maxTokens` above the window) fails here rather than at a user's
 * request. Counts are derived from the arrays, never typed.
 */

import assert from "node:assert/strict";
import test, { describe } from "node:test";
import { CATALOG, CATALOG_BY_ID, EXCLUDED_IDS } from "../catalog.ts";

const VALID_EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

describe("catalog shape", () => {
  test("ids are unique, lowercase-ish and non-empty", () => {
    const seen = new Set<string>();
    for (const entry of CATALOG) {
      assert.match(entry.id, /^[a-z0-9][a-z0-9.\-_]*$/, `${entry.id} has an odd shape`);
      assert.equal(seen.has(entry.id), false, `${entry.id} is listed twice`);
      seen.add(entry.id);
    }
    assert.equal(CATALOG_BY_ID.size, CATALOG.length);
  });

  test("every entry has a window, a positive output cap, and cap ≤ window where the vendor says so", () => {
    for (const entry of CATALOG) {
      assert.ok(entry.contextWindow >= 8_192, `${entry.id}: window looks like a stub`);
      assert.ok(entry.maxTokens > 0, `${entry.id}: no output cap`);
      // The listing publishes max_output_length == context_length on two ids
      // (qwen3.8-27b, kimi-k3.1-pro); that is published verbatim, but nothing
      // may exceed the window.
      assert.ok(entry.maxTokens <= entry.contextWindow, `${entry.id}: cap above window`);
    }
  });

  test("prices are published in USD per 1M, cache-read never costs more than input", () => {
    for (const entry of CATALOG) {
      const { input, output, cacheRead } = entry.usd;
      assert.ok(input > 0 && output > 0, `${entry.id}: a chat model with no price`);
      assert.ok(cacheRead <= input, `${entry.id}: cache-read priced above input`);
      // The listing's per-token strings are exact at 1e-9 USD, so a converted
      // price can have at most six decimals.
      for (const value of [input, output, cacheRead]) {
        assert.equal(
          Math.round(value * 1e6) / 1e6,
          value,
          `${entry.id}: ${value} does not fit the listing's precision`,
        );
      }
    }
  });

  test("only reasoning models carry a level map, and every map is complete and valid", () => {
    for (const entry of CATALOG) {
      // A model with no reasoning carries no map at all — a map next to
      // "no thinking" is a claim that contradicts itself.
      if (entry.thinking.kind === "none") {
        assert.equal("levels" in entry.thinking, false, `${entry.id}: level map on a non-reasoner`);
        continue;
      }
      const levels = entry.thinking.levels;
      for (const level of ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const) {
        assert.ok(level in levels, `${entry.id}: level "${level}" is missing (would leak pi's name)`);
        const value = levels[level];
        if (value === null) {
          assert.equal(level, "off", `${entry.id}: only "off" may be null`);
          continue;
        }
        assert.ok(
          VALID_EFFORTS.includes(value as (typeof VALID_EFFORTS)[number]),
          `${entry.id}: "${level}" maps to "${value}", which the gateway rejects`,
        );
      }
    }
  });

  test("a forced thinker hides off; an effort model sends a real disable token", () => {
    for (const entry of CATALOG) {
      if (entry.thinking.kind === "effort") {
        assert.equal(typeof entry.thinking.off, "string");
        assert.ok(
          VALID_EFFORTS.includes(entry.thinking.off as (typeof VALID_EFFORTS)[number]),
          `${entry.id}: off token "${entry.thinking.off}" is not in the gateway's enum`,
        );
        assert.equal(entry.thinking.levels.off, entry.thinking.off);
      }
      if (entry.thinking.kind === "always") {
        assert.equal(entry.thinking.levels.off, null, `${entry.id}: off must be hidden, not faked`);
      }
    }
  });

  test("exactly one model has no reasoning at all, and it is the 16K edge model", () => {
    const noThinking = CATALOG.filter((e) => e.thinking.kind === "none").map((e) => e.id);
    assert.deepEqual(noThinking, ["reka-edge-2603"]);
  });

  test("modalities clamp to what pi can attach — no video, no audio", () => {
    for (const entry of CATALOG) {
      for (const modality of entry.input) {
        assert.ok(["text", "image"].includes(modality), `${entry.id}: ${modality} cannot be attached`);
      }
      assert.ok(entry.input.includes("text"), `${entry.id}: text input missing`);
    }
  });

  test("placement is data: only demoted entries carry a rank, and always with a label", () => {
    const demoted = CATALOG.filter((entry) => entry.rank !== undefined);
    assert.deepEqual(
      demoted.map((entry) => entry.id).sort(),
      ["reka-edge-2603", "reka-flash-3"],
      "the demoted set changed — say why in catalog.ts",
    );
    for (const entry of demoted) {
      // pi sorts by rank (lower first) and shows the label next to the id; a rank
      // without a label would demote a model silently.
      assert.ok(entry.rank !== undefined && entry.rank > 0, `${entry.id}: demoted with rank 0`);
      assert.ok((entry.label ?? "").length > 0, `${entry.id}: demoted without a label`);
    }
    for (const entry of CATALOG) {
      if (entry.label === undefined) assert.equal(entry.rank, undefined, `${entry.id}: label without rank`);
    }
  });

  test("the demotions are the models the vendor does not build for code", () => {
    const byId = new Map(CATALOG.map((entry) => [entry.id, entry]));
    // Reka Edge is a 7B vision/video model; Reka Flash 3 is the previous
    // generation 21B English-only reasoner. Both stay selectable — neither is a
    // default for a coding agent.
    assert.match(byId.get("reka-edge-2603")?.label ?? "", /vision/i);
    assert.match(byId.get("reka-flash-3")?.label ?? "", /legacy/i);
  });

  test("the exclusion set is disjoint from the registered catalog", () => {
    for (const id of EXCLUDED_IDS) {
      assert.equal(CATALOG_BY_ID.has(id), false, `${id} is both registered and excluded`);
    }
  });
});
