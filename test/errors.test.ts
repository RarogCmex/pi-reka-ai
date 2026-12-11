/**
 * Negative-safety: what pi's *real* classifiers do with this gateway's recorded
 * bodies, before and after our (non-existent) rewrite.
 *
 * The result this file exists to protect is a negative one: **no error rewrite
 * is needed on Reka.** The envelope survives pi's flattening intact, so the
 * status token and the vendor code both reach pi, `context_length_exceeded`
 * already matches pi's overflow pattern, and nothing here is retryable that
 * should not be. If a later change makes a rewrite look attractive, these
 * assertions are the argument it has to beat.
 *
 * Fixtures are recorded gateway bodies, never typed by hand — `chat-400-overflow`
 * came from a deliberately oversized prompt (a rejection, so free), the 401 /
 * 404 / 400 fixtures from a fake key and impossible values (also free).
 */

import assert from "node:assert/strict";
import test, { describe } from "node:test";
import { readFileSync } from "node:fs";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { getOverflowPatterns, isContextOverflow, isRetryableAssistantError } from "@earendil-works/pi-ai";
import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import { classifyKeyProbe, errorCode, isAuthFailure, AUTH_HELP_TEXT } from "../errors.ts";
import { DEFAULT_BASE_URL, buildModels } from "../models.ts";

const FIXTURES = [
  ["chat-401-invalid-key", 401],
  ["chat-404-model-not-found", 404],
  ["chat-400-invalid-effort", 400],
  ["chat-400-empty-body", 400],
  ["chat-400-overflow", 400],
] as const;

function fixture(name: string): string {
  return readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8");
}

const model = buildModels(DEFAULT_BASE_URL).find((m) => m.id === "reka-edge-2603") as Model<
  "openai-completions"
>;

/** Drive pi-ai's real adapter against a recorded body; return the composed error text. */
async function compose(name: string, status: number): Promise<string> {
  const api = openAICompletionsApi();
  const stream = api.stream(
    model,
    { messages: [{ role: "user", content: "hi" }] } as any,
    {
      apiKey: "test-key-only",
      fetch: (async () =>
        new Response(fixture(name), {
          status,
          headers: { "content-type": "application/json" },
        })) as unknown as typeof fetch,
    } as any,
  );
  for await (const event of stream) {
    if (event.type === "error") return event.error.errorMessage ?? "";
    if (event.type === "done") break;
  }
  assert.fail(`${name}: the adapter did not fail`);
}

function assistant(errorMessage: string): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: "openai-completions",
    provider: "reka",
    model: "reka-edge-2603",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "error",
    errorMessage,
    timestamp: Date.now(),
  } as AssistantMessage;
}

describe("pi's composition of this gateway's bodies (measured 2026-12-11)", () => {
  test("the status and the vendor code survive the flattening", async () => {
    for (const [name, status] of FIXTURES) {
      const text = await compose(name, status);
      assert.ok(text.startsWith(`${status}: `), `${name}: composed "${text}" lost its status`);
      assert.ok(text.includes('"code"'), `${name}: composed message dropped the code`);
    }
  });

  test("the overflow body already triggers compaction, with no rewrite", async () => {
    const text = await compose("chat-400-overflow", 400);
    const message = assistant(text);
    assert.equal(isContextOverflow(message, 16_384), true, "auto-compaction would not fire");
    assert.equal(isRetryableAssistantError(message), false, "an overflow must not be retried");
    const matched = getOverflowPatterns().filter((p: RegExp) => p.test(text));
    assert.ok(matched.length >= 1, "no overflow pattern matched the recorded wording");
  });

  test("nothing on this gateway is retried that should not be", async () => {
    for (const [name, status] of FIXTURES) {
      const message = assistant(await compose(name, status));
      assert.equal(isRetryableAssistantError(message), false, `${name} became retryable`);
    }
  });

  test("an auth body is not an overflow, and an overflow is not auth", async () => {
    const auth = await compose("chat-401-invalid-key", 401);
    assert.equal(isContextOverflow(assistant(auth), 16_384), false);
    assert.equal(isAuthFailure(auth), true);

    const overflow = await compose("chat-400-overflow", 400);
    assert.equal(isAuthFailure(overflow), false);
    assert.equal(isAuthFailure(AUTH_HELP_TEXT), false, "the help text must not match its own guard");
  });

  test("a missing key is reported by its own code, not by the status alone", () => {
    // The gateway answers 401 for both a bad key and no key at all, so the code
    // is the discriminator a rewrite would have to use.
    assert.equal(errorCode(JSON.parse(fixture("chat-401-invalid-key"))), "invalid_api_key");
    assert.equal(errorCode(JSON.parse(fixture("chat-400-empty-body"))), "invalid_request");
  });
});

describe("the zero-inference key oracle", () => {
  test("a bad key is invalid, whatever the status says", () => {
    assert.equal(classifyKeyProbe(401, JSON.parse(fixture("chat-401-invalid-key"))), "invalid");
    assert.equal(classifyKeyProbe(401, { error: { code: "missing_api_key" } }), "invalid");
  });

  test("an unknown model with a good key proves the key", () => {
    assert.equal(classifyKeyProbe(404, JSON.parse(fixture("chat-404-model-not-found"))), "valid");
  });

  test("a body-validation 400 proves nothing about the key (pitfalls A22)", () => {
    assert.equal(classifyKeyProbe(400, JSON.parse(fixture("chat-400-empty-body"))), "unknown");
  });

  test("a malformed payload does not become a verdict", () => {
    assert.equal(classifyKeyProbe(200, undefined), "unknown");
    assert.equal(classifyKeyProbe(500, "nope"), "unknown");
  });
});
