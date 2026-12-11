/**
 * Wire-format tests — the highest-value layer here.
 *
 * They drive pi-ai's *real* `openai-completions` adapter (the same instance
 * `index.ts` registers) with a `fetch` that records the URL and throws, and read
 * the outgoing body through `onPayload`. Nothing reaches the network, nothing is
 * billed, and a compat-flag lie fails here instead of at a user's request.
 *
 * Every thinking assertion passes the level through `streamSimple({reasoning})`
 * **and** asserts positive presence for at least one level: a capture that never
 * received the level would otherwise pass in the void (pi-provider-pitfalls L50).
 */

import assert from "node:assert/strict";
import test, { describe } from "node:test";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { normalizeContext } from "@earendil-works/pi-ai";
import type { Model, ThinkingLevel, Tool, TranscriptContext } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { CATALOG, CATALOG_BY_ID } from "../catalog.ts";
import { buildModels, DEFAULT_BASE_URL } from "../models.ts";

const api = openAICompletionsApi();

const weatherTool: Tool = {
  name: "get_weather",
  description: "Look up the weather for a city.",
  parameters: Type.Object({ city: Type.String({ description: "City name" }) }),
};

const MODELS = new Map(buildModels(DEFAULT_BASE_URL).map((m) => [m.id, m]));

function model(id: string): Model<"openai-completions"> {
  const found = MODELS.get(id);
  assert.ok(found, `${id} missing from the catalog`);
  return found as Model<"openai-completions">;
}

function context(tools?: Tool[]): TranscriptContext {
  return normalizeContext({
    systemPrompt: "You are pi, a coding agent.",
    ...(tools ? { tools } : {}),
    messages: [{ role: "user", content: "Say hi.", timestamp: Date.now() }],
  });
}

let requestedUrl: string | undefined;

async function capture(
  target: Model<"openai-completions">,
  options: { reasoning?: ThinkingLevel; maxTokens?: number; tools?: Tool[] } = {},
): Promise<Record<string, any>> {
  let payload: Record<string, any> | undefined;
  const blocked = new Error("network blocked by test");
  const stream = api.streamSimple(target, context(options.tools), {
    apiKey: "test-key-only",
    // pi signals "off" with `undefined`, never with the string "off"
    // (`ThinkingLevel` has no "off" member — pi-provider-pitfalls P50).
    reasoning: options.reasoning,
    maxTokens: options.maxTokens ?? 2048,
    onPayload: (body) => {
      payload = body as Record<string, any>;
    },
    fetch: ((url: unknown) => {
      requestedUrl = String(url);
      throw blocked;
    }) as unknown as typeof fetch,
  });

  for await (const event of stream) {
    if (event.type === "error" || event.type === "done") break;
  }

  assert.ok(payload, "the adapter never built a request payload");
  // JSON round-trip: pi assigns literal `undefined` to some fields, so a
  // `key in body` check would lie about what is on the wire.
  return JSON.parse(JSON.stringify(payload));
}

const FORBIDDEN = [
  "store",
  "prompt_cache_retention",
  "prompt_cache_key",
  "priority",
  "reasoning",
  "enable_thinking",
  "thinking_budget",
];

describe("request shape shared by every model", () => {
  test("posts to the /v1 chat completions endpoint", async () => {
    await capture(model("deepseek41-flash"));
    assert.equal(requestedUrl, "https://api.reka.ai/v1/chat/completions");
  });

  test("uses max_tokens (the listing's own field), never max_completion_tokens", async () => {
    const body = await capture(model("deepseek41-flash"), { maxTokens: 4096 });
    assert.equal(body.max_tokens, 4096);
    assert.equal("max_completion_tokens" in body, false);
  });

  test("sends no field the gateway has no use for", async () => {
    for (const id of MODELS.keys()) {
      const body = await capture(model(id), { tools: [weatherTool] });
      for (const field of FORBIDDEN) {
        assert.equal(field in body, false, `${id}: ${field} should not be on the wire`);
      }
    }
  });

  test("streams and asks for usage so token accounting works", async () => {
    const body = await capture(model("deepseek41-flash"));
    assert.equal(body.stream, true);
    assert.deepEqual(body.stream_options, { include_usage: true });
  });

  test("uses the system role, not developer", async () => {
    for (const id of MODELS.keys()) {
      const body = await capture(model(id));
      assert.equal(body.messages[0].role, "system", `${id}: pi sent a developer role`);
      assert.equal(
        body.messages.some((m: any) => m.role === "developer"),
        false,
        `${id}: developer role leaked`,
      );
    }
  });

  test("sends plain function tools without the strict flag", async () => {
    const body = await capture(model("glm5.3-flash"), { tools: [weatherTool] });
    assert.equal(body.tools.length, 1);
    const fn = body.tools[0].function;
    assert.equal(fn.name, "get_weather");
    assert.deepEqual(fn.parameters.properties.city, { type: "string", description: "City name" });
    assert.equal("strict" in fn, false);
  });
});

describe("reasoning_effort on the wire", () => {
  // pi's six named levels; "off" is expressed as `undefined`.
  const LEVELS: (ThinkingLevel | undefined)[] = [
    undefined,
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
  ];

  const LEVEL_TO_EFFORT: Record<string, string> = {
    minimal: "minimal",
    low: "low",
    medium: "medium",
    high: "high",
    xhigh: "xhigh",
    max: "max",
  };

  test("an effort model sends a real disable token when thinking is off", async () => {
    for (const id of ["deepseek41-flash", "qwen3.8-27b", "kimi-k3.1-pro", "inkling-2-small"]) {
      const body = await capture(model(id));
      assert.equal(body.reasoning_effort, "none", `${id}: off token missing`);
    }
  });

  test("glm5.3-flash's off token is minimal, because none still reasons there", async () => {
    const body = await capture(model("glm5.3-flash"));
    assert.equal(body.reasoning_effort, "minimal");
  });

  test("a forced thinker sends no effort when asked for off, and never a fake disable", async () => {
    for (const id of ["ergo", "reka-flash-3"]) {
      const body = await capture(model(id));
      assert.equal("reasoning_effort" in body, false, `${id}: a disable token was invented`);
    }
  });

  test("a non-reasoner never carries reasoning_effort at any level", async () => {
    for (const level of LEVELS) {
      const body = await capture(model("reka-edge-2603"), { reasoning: level });
      assert.equal("reasoning_effort" in body, false, `level ${level} leaked a reasoning field`);
    }
  });

  test("every level maps to the gateway's own vocabulary across the whole catalog", async () => {
    const valid = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);
    for (const id of MODELS.keys()) {
      for (const level of LEVELS) {
        const body = await capture(model(id), { reasoning: level });
        if (!("reasoning_effort" in body)) continue;
        assert.ok(
          valid.has(body.reasoning_effort),
          `${id}/${level ?? "off"}: "${body.reasoning_effort}" is not in the gateway's enum`,
        );
      }
    }
  });

  test("positive control: each non-off level reaches the wire as its own token", async () => {
    // Without this, a capture helper that forgot to pass `reasoning` would make
    // every negative assertion above pass in the void (L50).
    for (const level of ["minimal", "low", "medium", "high", "xhigh", "max"] as const) {
      const body = await capture(model("deepseek41-flash"), { reasoning: level });
      assert.equal(body.reasoning_effort, LEVEL_TO_EFFORT[level], `${level} did not survive`);
    }
  });

  test("catalog coverage: the wire test really visited every model", () => {
    assert.equal(MODELS.size, CATALOG.length);
    assert.equal(CATALOG_BY_ID.size, CATALOG.length);
  });
});
