/**
 * Live model discovery — the dynamic half of the catalog.
 *
 * `GET /v1/models` requires the key (a keyless call answers
 * `401 {"error":{"code":"missing_api_key"}}`, measured 2026-12-11), so the
 * resolved credential is passed in rather than assumed. The overlay is
 * **additive and unknowns-only**: known ids keep their curated prices and
 * windows, and any failure returns `[]`, which leaves the baseline intact
 * instead of emptying the picker.
 */

import type { RefreshModelsContext } from "@earendil-works/pi-ai";
import { isKnownId, unknownModelToModel, type RekaModel } from "./models.ts";

/** `GET /v1/models` body: {"object":"list","data":[{"id":"…", …}]}. */
interface ModelsResponse {
  object?: string;
  data?: { id?: unknown; is_ready?: unknown }[];
}

/** Pull registrable ids out of a `/v1/models` body. Pure, so it tests offline. */
export function parseModelIds(payload: unknown): string[] {
  if (typeof payload !== "object" || payload === null) return [];
  const data = (payload as ModelsResponse).data;
  if (!Array.isArray(data)) return [];
  const ids: string[] = [];
  for (const entry of data) {
    if (typeof entry !== "object" || entry === null) continue;
    const id = (entry as { id?: unknown }).id;
    if (typeof id !== "string" || !id.trim()) continue;
    // `is_ready: false` is the gateway saying "listed, not serving yet"; it is
    // not a chat model today, so it stays out of the picker.
    if ((entry as { is_ready?: unknown }).is_ready === false) continue;
    if (isKnownId(id)) continue;
    ids.push(id.trim());
  }
  return [...new Set(ids)];
}

/** Overlay entries for ids this build has never seen. */
export function buildOverlay(ids: readonly string[], baseUrl: string): RekaModel[] {
  return ids.map((id) => unknownModelToModel(id, baseUrl));
}

/** Resolve the key the way pi would: stored credential first, env second. */
export function resolveDiscoveryKey(context: RefreshModelsContext): string | undefined {
  const credential = (context as { credential?: { type?: string; key?: string } }).credential;
  const stored = credential?.type === "api_key" ? credential.key : undefined;
  const env = typeof process !== "undefined" ? process.env?.REKA_API_KEY : undefined;
  const key = (stored ?? env)?.trim();
  return key ? key : undefined;
}

/**
 * `fetchModels` implementation. Never throws and never prunes: an offline,
 * unauthorised or throttled start degrades to "static catalog".
 */
export async function fetchRekaModels(
  baseUrl: string,
  context: RefreshModelsContext,
  timeoutMs = 8_000,
): Promise<RekaModel[]> {
  if (!context.allowNetwork || context.signal.aborted) return [];
  const key = resolveDiscoveryKey(context);
  if (!key) return [];

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = () => controller.abort();
  context.signal.addEventListener("abort", onAbort, { once: true });

  try {
    const response = await fetch(`${baseUrl.replace(/\/+$/, "")}/models`, {
      headers: { authorization: `Bearer ${key}` },
      signal: controller.signal,
    });
    if (!response.ok) return [];
    return buildOverlay(parseModelIds(await response.json()), baseUrl);
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
    context.signal.removeEventListener("abort", onAbort);
  }
}
