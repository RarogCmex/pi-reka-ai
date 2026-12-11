/**
 * Reka AI provider for pi.
 *
 * Registers `reka` against https://api.reka.ai/v1: eleven chat models with
 * exact USD prices straight from the gateway's own listing, a real
 * `reasoning_effort` control (seven validated levels, off measured per model),
 * streaming usage accounting, an automatic prefix cache priced at the
 * listing's cache-read rate, and `/login` with a zero-inference key check.
 *
 * pi 1.9.0 boundaries, probed live 2026-12-11: pi's flattening keeps the whole
 * error body (`400: {"code":"context_length_exceeded"…}`), so overflow already
 * triggers compaction and no error rewrite exists — that absence is asserted in
 * `test/errors.test.ts` so a later "helpful" classifier layer has to argue with
 * a test. The only hook is the persistent auth-help entry, which pi's print
 * mode requires to be gated on `ctx.hasUI`.
 */

// NOTE on this import: pi's extension loader aliases the bare
// "@earendil-works/pi-ai" specifier to pi-ai's compat entrypoint, a strict
// superset of the core one that re-exports `openAICompletionsApi`. Subpaths
// other than /compat, /oauth and /providers/all are NOT aliased. tsconfig.json
// mirrors the loader's alias so `npm run typecheck` sees what pi sees. This is
// the only pi-runtime-only import in the package; everything else lives in
// modules plain Node can load, which is what makes them testable.
import { openAICompletionsApi } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { API_KEYS_URL, PROVIDER_ID } from "./models.ts";
import { AUTH_HELP_TEXT, isAuthFailure } from "./errors.ts";
import { buildRekaProvider } from "./provider.ts";

export default function (pi: ExtensionAPI) {
  // One hook, one job: when a turn ended on an auth failure, leave a persistent
  // entry so the fix survives scrolling. There is no `message_end` rewrite —
  // pi's classifiers already read this gateway's envelope correctly (see
  // errors.ts), so `turn_end` sees the gateway's own code and matches on it.
  //
  // `ctx.hasUI` is load-bearing, not cosmetic: an entry appended after the
  // errored assistant message makes `pi -p` print nothing at all.
  pi.on("turn_end", (event, ctx) => {
    if (!ctx.hasUI) return;
    if (event.outcome !== "error") return;
    const message = event.message as unknown as {
      role?: string;
      provider?: string;
      errorMessage?: string;
    };
    if (message.provider !== PROVIDER_ID) return;
    if (!isAuthFailure(message.errorMessage ?? "")) return;
    // Dedupe on a sentinel: `turn_end` can re-fire for the same turn.
    const customType = "reka-auth-help";
    if (event.entries.some((e) => (e as { customType?: string }).customType === customType)) {
      return;
    }
    return {
      entries: [
        ...event.entries,
        { type: "custom_message", customType, content: AUTH_HELP_TEXT, display: true },
      ],
    };
  });

  pi.registerProvider(buildRekaProvider(openAICompletionsApi()));
}

/** Re-exported so the URL and the provider id have exactly one definition. */
export { API_KEYS_URL, PROVIDER_ID };
