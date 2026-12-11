/**
 * Provider assembly.
 *
 * Split out of `index.ts` so it loads under plain Node (and `node --test`):
 * everything here resolves through pi-ai's core entrypoint. The one symbol that
 * does not — `openAICompletionsApi`, which pi's loader serves from the compat
 * entrypoint — is injected by `index.ts`.
 *
 * One surface is registered: `/chat/completions`, for all eleven ids. The two
 * other shapes the gateway serves were probed and are documented as
 * *exists-but-not-added* in the README: `/v1/responses` refuses to stream
 * (`400 … Streaming is not supported for 'glm5.3-flash' on /v1/responses yet`),
 * which pi cannot use because pi always streams, and `/v1/messages` works but
 * buys nothing chat does not already give for the same models.
 */

import {
  createProvider,
  envApiKeyAuth,
  type ApiKeyAuth,
  type Provider,
  type ProviderStreams,
} from "@earendil-works/pi-ai";
import { classifyKeyProbe, errorMessage } from "./errors.ts";
import { fetchRekaModels } from "./discovery.ts";
import {
  API_KEYS_URL,
  buildModels,
  DEFAULT_BASE_URL,
  PROVIDER_ID,
  type GatewayApi,
} from "./models.ts";

export const API_KEY_AUTH_NAME = "Reka AI API key";
export const API_KEY_ENV_VAR = "REKA_API_KEY";
export const BASE_URL_ENV_VAR = "REKA_BASE_URL";

type EnvReader = (name: string) => string | undefined;

const processEnv: EnvReader = (name) =>
  typeof process !== "undefined" ? process.env?.[name] : undefined;

/** Endpoint override for a proxy, a mirror, or a regional endpoint. */
export function resolveBaseUrl(env: EnvReader = processEnv): string {
  const trimmed = env(BASE_URL_ENV_VAR)?.trim().replace(/\/+$/, "");
  return trimmed ? trimmed : DEFAULT_BASE_URL;
}

/**
 * Zero-inference key validation: post an id that cannot exist with
 * `max_tokens: 1` as the client-side bound, and read the *code* rather than the
 * status (a 401 is the credential, a `model_not_found` is the model — measured
 * 2026-12-11, both free). Returns "unknown" on any network failure so `/login`
 * can still save a key when the gateway is unreachable; it must never block a
 * user behind a flaky endpoint.
 */
export async function validateRekaKey(
  key: string,
  baseUrl: string = resolveBaseUrl(),
  fetchImpl: typeof fetch = fetch,
): Promise<{ verdict: ReturnType<typeof classifyKeyProbe>; message?: string }> {
  try {
    const response = await fetchImpl(`${baseUrl.replace(/\/+$/, "")}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: "reka-key-probe-does-not-exist",
        messages: [{ role: "user", content: "hi" }],
        max_tokens: 1,
      }),
    });
    const body = await response.json().catch(() => undefined);
    return { verdict: classifyKeyProbe(response.status, body), message: errorMessage(body) };
  } catch {
    return { verdict: "unknown" };
  }
}

export function rekaApiKeyAuth(): ApiKeyAuth {
  const base = envApiKeyAuth(API_KEY_AUTH_NAME, [API_KEY_ENV_VAR]);
  return {
    ...base,

    async login(interaction) {
      interaction.signal.throwIfAborted();
      interaction.notify({
        type: "info",
        message: "Create a Reka API key in the dashboard:",
        links: [{ url: API_KEYS_URL, label: "Reka dashboard" }],
      });
      const entered = await interaction.prompt({
        type: "secret",
        message: API_KEY_AUTH_NAME,
        placeholder: "reka-…",
      });
      interaction.signal.throwIfAborted();
      // A pasted key carrying a trailing newline authenticates exactly as badly
      // as a revoked one — trim on both paths (`resolve` below does the same).
      const key = entered.trim();
      if (!key) throw new Error("No API key entered.");
      // No format check: Reka issues 64-hex keys today, and a provider that
      // changes its format must not lock the user out of their own plugin.
      const { verdict, message } = await validateRekaKey(key);
      if (verdict === "invalid") {
        throw new Error(
          `Reka rejected that key${message ? ` (${message})` : ""}. ` +
            `Copy a fresh one from ${API_KEYS_URL}.`,
        );
      }
      if (verdict === "unknown") {
        interaction.notify({
          type: "info",
          message: "⚠ Could not verify the key (the gateway did not answer); saving it anyway.",
        });
      }
      return { type: "api_key", key };
    },

    async resolve(input) {
      const resolved = await base.resolve(input);
      const key = resolved?.auth.apiKey?.trim();
      if (!resolved || !key) return undefined;
      return { ...resolved, auth: { ...resolved.auth, apiKey: key } };
    },
  };
}

export function buildRekaProvider(
  api: ProviderStreams,
  baseUrl: string = resolveBaseUrl(),
): Provider<GatewayApi> {
  return createProvider<GatewayApi>({
    id: PROVIDER_ID,
    name: "Reka AI",
    baseUrl,
    auth: { apiKey: rekaApiKeyAuth() },
    models: buildModels(baseUrl),
    fetchModels: (context) => fetchRekaModels(baseUrl, context),
    api: { "openai-completions": api },
  });
}
