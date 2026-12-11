/**
 * Error layer — and the measurement that says it is *not* a classifier layer.
 *
 * Step 0 of `pi-provider-plugin/references/streaming-and-errors.md` (drive
 * pi-ai's real adapter against recorded bodies, print the composed string) was
 * run on 2026-12-11 against the bodies in `research/probes/`:
 *
 *   overflow   → `400: {"message":"This model's maximum context length is 16384
 *                tokens. …","code":"context_length_exceeded"}` …
 *                isContextOverflow=true, isRetryable=false
 *   auth       → `401: {"message":"Unauthorized","code":"invalid_api_key"}`
 *                isContextOverflow=false, isRetryable=false
 *   model 404  → `401`-shaped body with `code:"model_not_found"` (the status is
 *                404 on the wire) → isRetryable=false
 *
 * So this gateway's envelope survives pi's flattening intact: the status, the
 * vendor code and the overflow marker all reach pi, every classifier already
 * answers correctly, and **no rewrite is needed**. Adding one would be risk
 * without behaviour change (pi-provider-pitfalls S33), so the only error work
 * left is for the human:
 *
 *  - `isAuthFailure` decides when to append the persistent help entry that
 *    names the key page and the env var;
 *  - `classifyKeyProbe` is the zero-inference key oracle used by `/login`,
 *    because Reka answers `401` for a bad key *and* for no key at all, and a
 *    saved bad key fails much later with something that looks like an outage.
 */

import { API_KEYS_URL } from "./models.ts";

/** The vendor codes this gateway uses for "your credential is the problem". */
const AUTH_CODES = ["invalid_api_key", "missing_api_key", "authentication_error"];

/**
 * True when a composed pi error message says the credential was rejected.
 * Matches the vendor code tokens, not prose: pi keeps the whole body, and the
 * codes are stable while messages are not.
 */
export function isAuthFailure(errorMessage: string): boolean {
  const text = errorMessage.toLowerCase();
  return AUTH_CODES.some((code) => text.includes(code));
}

/**
 * The persistent, human-facing sentence. Names the fix, not the symptom — and
 * deliberately does not quote the vendor's code tokens, so the text can never
 * re-trigger `isAuthFailure` if it ever reaches a classifier (the same
 * self-match that hides behind pi-provider-pitfalls P51).
 */
export const AUTH_HELP_TEXT =
  "Reka: the API key was rejected (HTTP 401 from /v1/chat/completions). " +
  `Create or copy a key at ${API_KEYS_URL}, then run \`/login reka\` or set \`REKA_API_KEY\`. ` +
  "A key that worked before and 401s now is usually a rotation, not an outage — " +
  "the listing endpoint answers the same 401, so asking it again tells you nothing new.";

export type KeyVerdict = "valid" | "invalid" | "unknown";

/**
 * Classify the answer to a zero-inference probe.
 *
 * The probe is `POST /chat/completions` with an id that cannot exist and
 * `max_tokens: 1` as a client-side bound (pi-provider-pitfalls A22: the
 * "empty body → 400 means the key is fine" recipe assumes auth runs before
 * body validation, and that assumption is what fails on other gateways).
 * Measured on Reka 2026-12-11:
 *
 *   bogus id + good key   → 404 `model_not_found`      (key accepted, free)
 *   bogus id + bogus key  → 401 `invalid_api_key`      (key rejected, free)
 *   no key at all         → 401 `missing_api_key`      (so 401 is unambiguous
 *                                                       about the credential,
 *                                                       not about the model)
 */
export function classifyKeyProbe(status: number, body: unknown): KeyVerdict {
  const code = errorCode(body);
  if (status === 401 || code === "invalid_api_key" || code === "missing_api_key") return "invalid";
  if (code === "model_not_found") return "valid";
  // A 400 that names the body proves the endpoint answers, not that the key is
  // good — the whole point of A22. Anything unrecognised stays "unknown" so a
  // caller can decide whether to save the key anyway.
  return "unknown";
}

/** Pull the vendor's `error.code` out of any of the envelopes seen so far. */
export function errorCode(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const error = (body as { error?: unknown }).error;
  if (typeof error !== "object" || error === null) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

/** Pull the vendor's message text, for the `/login` warning path only. */
export function errorMessage(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const error = (body as { error?: unknown }).error;
  if (typeof error !== "object" || error === null) return undefined;
  const message = (error as { message?: unknown }).message;
  return typeof message === "string" ? message : undefined;
}
