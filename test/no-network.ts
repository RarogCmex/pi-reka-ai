/**
 * Offline-suite guard and loader alias.
 *
 * Loaded as a preload (`node --test --import ./test/no-network.ts`) so the whole
 * `node --test` run:
 *
 *  1. resolves the bare "@earendil-works/pi-ai" specifier to pi-ai's `compat`
 *     entrypoint, exactly as pi's extension loader does. Plain Node resolves it
 *     to `dist/index`, which does not export `openAICompletionsApi`, so without
 *     this mirror `index.ts` — the one pi-runtime-coupled file — could not be
 *     imported by the entry test;
 *  2. replaces `globalThis.fetch` with a throwing stub, so a test that reaches
 *     the real gateway fails in milliseconds with a stack instead of sitting in
 *     a DNS blackhole (or spending money). Wire-format tests pass their own
 *     `fetch` into the adapter and never touch the global.
 */

import { registerHooks } from "node:module";

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "@earendil-works/pi-ai") {
      return next("@earendil-works/pi-ai/compat", context);
    }
    return next(specifier, context);
  },
});

globalThis.fetch = (async (input: unknown) => {
  const url = typeof input === "string" ? input : ((input as { url?: string })?.url ?? String(input));
  throw new Error(
    `offline suite dialed out: ${url} — stub fetch in the test (wire-format tests pass ` +
      `their own), or move the check to live/check.ts`,
  );
}) as typeof fetch;
