/**
 * The live overlay: parse, filter by "known", and never throw.
 *
 * The listing endpoint needs the key, so discovery resolves the credential the
 * way pi would (stored → env). A failure returns `[]`, which leaves the curated
 * baseline untouched — the picker must never go empty because a gateway hiccuped.
 */

import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { RefreshModelsContext } from "@earendil-works/pi-ai";
import { buildOverlay, fetchRekaModels, parseModelIds, resolveDiscoveryKey } from "../discovery.ts";
import { DEFAULT_BASE_URL } from "../models.ts";

/** The recorded shape of `GET /v1/models` on 2026-12-11, trimmed to what matters. */
const LISTING = {
  object: "list",
  data: [
    { id: "deepseek41-flash", object: "model", is_ready: true },
    { id: "qwen3.8-27b", object: "model", is_ready: true },
    { id: "some-future-model", object: "model", is_ready: true },
    { id: "not-serving-yet", object: "model", is_ready: false },
    { id: "reka-embed-3", object: "model", is_ready: true },
    { id: "", object: "model", is_ready: true },
    { object: "modelTab" },
    null,
  ],
};

function refreshContext(overrides: Partial<RefreshModelsContext> = {}): RefreshModelsContext {
  return {
    allowNetwork: true,
    signal: new AbortController().signal,
    ...overrides,
  } as RefreshModelsContext;
}

describe("parseModelIds", () => {
  test("keeps only unknown, ready, chat-shaped ids", () => {
    assert.deepEqual(parseModelIds(LISTING), ["some-future-model"]);
  });

  test("survives every malformed body the gateway could send", () => {
    for (const body of [null, undefined, 42, "text", {}, { data: null }, { data: [{}] }]) {
      assert.deepEqual(parseModelIds(body), []);
    }
  });

  test("deduplicates a repeated id", () => {
    assert.deepEqual(parseModelIds({ data: [{ id: "x-new" }, { id: "x-new " }] }), ["x-new"]);
  });
});

describe("buildOverlay", () => {
  test("an unknown id gets a zero price and no thinking claim", () => {
    const [model] = buildOverlay(["brand-new-1"], DEFAULT_BASE_URL);
    assert.ok(model);
    assert.equal(model.cost.input, 0);
    assert.equal(model.cost.output, 0);
    assert.equal(model.reasoning, false);
    assert.equal(model.api, "openai-completions");
  });
});

describe("resolveDiscoveryKey", () => {
  test("a stored credential wins over the environment", () => {
    const key = resolveDiscoveryKey({
      ...refreshContext(),
      credential: { type: "api_key", key: " stored " },
    } as RefreshModelsContext);
    assert.equal(key, "stored");
  });

  test("no key at all means no discovery, not a broken provider", () => {
    const saved = process.env.REKA_API_KEY;
    delete process.env.REKA_API_KEY;
    try {
      assert.equal(resolveDiscoveryKey(refreshContext()), undefined);
    } finally {
      if (saved !== undefined) process.env.REKA_API_KEY = saved;
    }
  });
});

describe("fetchRekaModels never throws and never prunes", () => {
  const saved = process.env.REKA_API_KEY;

  test("offline, without a key, or when the caller forbids network: empty list", async () => {
    delete process.env.REKA_API_KEY;
    assert.deepEqual(await fetchRekaModels(DEFAULT_BASE_URL, refreshContext()), []);
    process.env.REKA_API_KEY = "test-key-only";
    assert.deepEqual(await fetchRekaModels(DEFAULT_BASE_URL, refreshContext({ allowNetwork: false })), []);

    const aborted = new AbortController();
    aborted.abort();
    assert.deepEqual(await fetchRekaModels(DEFAULT_BASE_URL, refreshContext({ signal: aborted.signal })), []);
    if (saved !== undefined) process.env.REKA_API_KEY = saved;
    else delete process.env.REKA_API_KEY;
  });

  test("a gateway error degrades to the curated baseline", async () => {
    process.env.REKA_API_KEY = "test-key-only";
    const original = globalThis.fetch;
    globalThis.fetch = (async () => new Response("{}", { status: 500 })) as unknown as typeof fetch;
    try {
      assert.deepEqual(await fetchRekaModels(DEFAULT_BASE_URL, refreshContext()), []);
    } finally {
      globalThis.fetch = original;
      if (saved !== undefined) process.env.REKA_API_KEY = saved;
      else delete process.env.REKA_API_KEY;
    }
  });

  test("a hung gateway is bounded by the timeout", async () => {
    process.env.REKA_API_KEY = "test-key-only";
    const original = globalThis.fetch;
    globalThis.fetch = ((_url: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      })) as unknown as typeof fetch;
    try {
      const started = Date.now();
      assert.deepEqual(await fetchRekaModels(DEFAULT_BASE_URL, refreshContext(), 50), []);
      assert.ok(Date.now() - started < 2_000, "the fetch was not bounded");
    } finally {
      globalThis.fetch = original;
      if (saved !== undefined) process.env.REKA_API_KEY = saved;
      else delete process.env.REKA_API_KEY;
    }
  });
});
