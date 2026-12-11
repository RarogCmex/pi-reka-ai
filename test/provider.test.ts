/**
 * Provider wiring: base-URL resolution, the zero-inference login check, auth
 * precedence, and the shape `createProvider` returns (an opaque object — assert
 * on `getModels()`/`stream`, never on `api` or `fetchModels`, which are closed
 * over).
 */

import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { AuthContext, ProviderAuthInteraction, ProviderStreams } from "@earendil-works/pi-ai";
import { CATALOG } from "../catalog.ts";
import { API_KEYS_URL, DEFAULT_BASE_URL, PROVIDER_ID } from "../models.ts";
import {
  API_KEY_AUTH_NAME,
  API_KEY_ENV_VAR,
  BASE_URL_ENV_VAR,
  buildRekaProvider,
  rekaApiKeyAuth,
  resolveBaseUrl,
  validateRekaKey,
} from "../provider.ts";

const unused: ProviderStreams = {
  stream: () => {
    throw new Error("not used");
  },
  streamSimple: () => {
    throw new Error("not used");
  },
};

function authContext(env: Record<string, string>): AuthContext {
  return { env: async (name: string) => env[name], fileExists: async () => false };
}

/** `resolve()` receives an abort signal; the helper calls `throwIfAborted()` on it. */
function resolveInput(env: Record<string, string>, credential: unknown) {
  return {
    ctx: authContext(env),
    credential,
    signal: new AbortController().signal,
  } as any;
}

function interaction(entered: string): ProviderAuthInteraction & {
  notifications: { message: string; links?: readonly { url: string; label?: string }[] }[];
} {
  const notifications: { message: string; links?: readonly { url: string; label?: string }[] }[] = [];
  return {
    signal: new AbortController().signal,
    notifications,
    notify: (event) => {
      if (event.type === "info") notifications.push({ message: event.message, links: event.links });
    },
    prompt: async () => entered,
  };
}

function stubFetch(response: { status: number; body?: unknown } | Error): typeof fetch {
  return (async () => {
    if (response instanceof Error) throw response;
    return new Response(JSON.stringify(response.body ?? {}), {
      status: response.status,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
}

describe("resolveBaseUrl", () => {
  test("defaults to the Reka v1 endpoint", () => {
    assert.equal(resolveBaseUrl(() => undefined), DEFAULT_BASE_URL);
    assert.equal(DEFAULT_BASE_URL, "https://api.reka.ai/v1");
  });

  test("honours an override, trimmed and without a trailing slash", () => {
    assert.equal(
      resolveBaseUrl((name) => (name === BASE_URL_ENV_VAR ? "  https://proxy.example/v1/  " : undefined)),
      "https://proxy.example/v1",
    );
  });

  test("an empty override falls back to the default", () => {
    assert.equal(resolveBaseUrl((name) => (name === BASE_URL_ENV_VAR ? "   " : undefined)), DEFAULT_BASE_URL);
  });
});

describe("validateRekaKey (zero inference)", () => {
  test("an unknown model with a good key is a valid key", async () => {
    const result = await validateRekaKey(
      "key",
      DEFAULT_BASE_URL,
      stubFetch({ status: 404, body: { error: { code: "model_not_found", message: "Unknown chat model" } } }),
    );
    assert.equal(result.verdict, "valid");
  });

  test("a 401 is an invalid key, not a wrong endpoint", async () => {
    const result = await validateRekaKey(
      "key",
      DEFAULT_BASE_URL,
      stubFetch({ status: 401, body: { error: { code: "invalid_api_key", message: "Unauthorized" } } }),
    );
    assert.equal(result.verdict, "invalid");
  });

  test("a body-validation 400 is not a verdict", async () => {
    const result = await validateRekaKey(
      "key",
      DEFAULT_BASE_URL,
      stubFetch({ status: 400, body: { error: { code: "invalid_request", message: "body.model: required" } } }),
    );
    assert.equal(result.verdict, "unknown");
  });

  test("an unreachable gateway must not block a login", async () => {
    const result = await validateRekaKey("key", DEFAULT_BASE_URL, stubFetch(new Error("connect ECONNREFUSED")));
    assert.equal(result.verdict, "unknown");
  });

  test("the probe is bounded client-side, so an accepted call cannot run away", async () => {
    let sent: any;
    const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
      sent = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ error: { code: "model_not_found" } }), { status: 404 });
    }) as unknown as typeof fetch;
    await validateRekaKey("key", DEFAULT_BASE_URL, fetchImpl);
    assert.equal(sent.max_tokens, 1);
    assert.match(sent.model, /probe/i);
  });
});

describe("login flow", () => {
  test("trims the pasted key and rejects an empty one", async () => {
    const auth = rekaApiKeyAuth();
    assert.ok(auth.login);
    // A trailing newline authenticates exactly as badly as a revoked key.
    const trimmed = await auth.login!(interaction("  key-with-newline\n"));
    assert.deepEqual(trimmed, { type: "api_key", key: "key-with-newline" });

    await assert.rejects(() => auth.login!(interaction("   \n")), /No API key entered/);
  });

  test("shows the key page first, then warns when the gateway cannot verify", async () => {
    const auth = rekaApiKeyAuth();
    const shown = interaction("k");
    await auth.login!(shown);
    // First line is the key page; the offline suite cannot reach the gateway, so
    // the second is the "saving anyway" warning — a login must never be blocked
    // by an unreachable endpoint.
    assert.equal(shown.notifications[0]?.links?.[0]?.url, API_KEYS_URL);
    assert.match(shown.notifications.at(-1)?.message ?? "", /Could not verify|⚠/);
  });
});

describe("buildRekaProvider", () => {
  const provider = buildRekaProvider(unused);

  test("registers every catalog model under the reka id", () => {
    assert.equal(provider.id, PROVIDER_ID);
    assert.equal(provider.name, "Reka AI");
    assert.equal(provider.getModels().length, CATALOG.length);
    for (const model of provider.getModels()) {
      assert.equal(model.provider, "reka");
      assert.equal(model.api, "openai-completions");
      assert.equal(model.baseUrl, DEFAULT_BASE_URL);
    }
  });

  test("exposes the streaming seams pi calls", () => {
    assert.equal(typeof provider.stream, "function");
    assert.equal(typeof provider.streamSimple, "function");
  });

  test("auth is declared, so /login offers the provider before any key exists", () => {
    assert.equal(provider.auth.apiKey?.name, API_KEY_AUTH_NAME);
  });
});

describe("auth precedence", () => {
  test("a stored credential wins, and an env key still works", async () => {
    const auth = rekaApiKeyAuth();
    const fromEnv = await auth.resolve!(resolveInput({ [API_KEY_ENV_VAR]: "  env-key  " }, undefined));
    assert.equal(fromEnv?.auth.apiKey, "env-key");

    const fromStore = await auth.resolve!(
      resolveInput({ [API_KEY_ENV_VAR]: "env-key" }, { type: "api_key", key: " stored-key " }),
    );
    assert.equal(fromStore?.auth.apiKey, "stored-key");
  });

  test("a blank stored credential must not shadow the env key into an empty string", async () => {
    const auth = rekaApiKeyAuth();
    const resolved = await auth.resolve!(
      resolveInput({ [API_KEY_ENV_VAR]: "env-key" }, { type: "api_key", key: "   " }),
    );
    assert.notEqual(resolved?.auth.apiKey, "");
    assert.equal(resolved?.auth.apiKey ?? "env-key", "env-key");
  });
});
