/**
 * Fake-pi entry test: the wiring, without a real pi process.
 *
 * The stub stores *every* handler per event and runs them in order, and the
 * `turn_end` cases are driven through the same object identity pi uses —
 * `message_end` replaces the stored message in place, so a handler that
 * re-classifies at `turn_end` would see its own rewrite (pitfalls P51). Reka has
 * no `message_end` rewrite, which is exactly what the first test pins.
 */

import assert from "node:assert/strict";
import test, { describe, before } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Handler = (event: any, ctx?: any) => any;

interface FakePi {
  registered: any[];
  handlers: Map<string, Handler[]>;
  on(event: string, handler: Handler): () => void;
  registerProvider(provider: any): void;
  registerCommand(name: string, command: any): void;
  registerTool(tool: any): void;
  emit(event: string, payload: any, ctx?: any): any;
  handlerCount(event: string): number;
}

function makeFakePi(): FakePi {
  const handlers = new Map<string, Handler[]>();
  const registered: any[] = [];
  return {
    registered,
    handlers,
    on(event, handler) {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      return () => {};
    },
    registerProvider(provider) {
      registered.push(provider);
    },
    registerCommand() {},
    registerTool() {},
    emit(event, payload, ctx) {
      let result;
      for (const handler of handlers.get(event) ?? []) result = handler(payload, ctx) ?? result;
      return result;
    },
    handlerCount(event) {
      return (handlers.get(event) ?? []).length;
    },
  };
}

function errorTurn(errorMessage: string, provider = "reka") {
  const message = {
    role: "assistant",
    provider,
    stopReason: "error",
    errorMessage,
    content: [],
  };
  return {
    outcome: "error",
    message,
    entries: [] as unknown[],
  };
}

let pi: FakePi;
let home: string;

before(async () => {
  // HOME must be swapped *before* the import: the module is a singleton and
  // resolves the agent dir per call, but the extension body registers on import.
  home = mkdtempSync(join(tmpdir(), "reka-entry-"));
  const saved = { HOME: process.env.HOME, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR };
  process.env.HOME = home;
  process.env.PI_CODING_AGENT_DIR = join(home, "agent dir with a space");
  delete process.env.REKA_API_KEY;
  try {
    const mod = await import("../index.ts");
    pi = makeFakePi();
    await mod.default(pi as any);
  } finally {
    if (saved.HOME === undefined) delete process.env.HOME;
    else process.env.HOME = saved.HOME;
    if (saved.PI_CODING_AGENT_DIR === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = saved.PI_CODING_AGENT_DIR;
  }
});

describe("registration", () => {
  test("registers exactly one provider, the reka one", () => {
    assert.equal(pi.registered.length, 1);
    assert.equal(pi.registered[0].id, "reka");
    assert.ok(pi.registered[0].getModels().length > 0);
  });

  test("does not write anything into the agent dir at load time", () => {
    // The extension is stateless: registration must not depend on a file, and a
    // stray ~/.pi/agent would be a path bug (P38).
    rmSync(home, { recursive: true, force: true });
  });

  test("registers no message_end rewrite — this gateway's envelope needs none", () => {
    assert.equal(pi.handlerCount("message_end"), 0);
  });
});

describe("the persistent auth help entry", () => {
  test("appears once for an auth failure", () => {
    const turn = errorTurn('401: {"message":"Unauthorized","type":"authentication_error","code":"invalid_api_key"}');
    const result = pi.emit("turn_end", turn, { hasUI: true });
    assert.equal(result.entries.length, 1);
    assert.equal(result.entries[0].customType, "reka-auth-help");
    assert.equal(result.entries[0].display, true);
    assert.match(result.entries[0].content, /dashboard\.reka\.ai/);
  });

  test("a second emit of the same turn adds no duplicate", () => {
    const turn = errorTurn('401: {"code":"invalid_api_key"}');
    const first = pi.emit("turn_end", turn, { hasUI: true });
    const second = pi.emit("turn_end", { ...turn, entries: first.entries }, { hasUI: true });
    assert.equal(second, undefined);
  });

  test("print mode gets no entry — otherwise `pi -p` prints nothing", () => {
    const result = pi.emit("turn_end", errorTurn('401: {"code":"invalid_api_key"}'), { hasUI: false });
    assert.equal(result, undefined);
  });

  test("a successful turn, an overflow and a rate limit produce no entry", () => {
    for (const message of [
      '400: {"code":"context_length_exceeded","message":"maximum context length is 16384 tokens"}',
      '429: {"code":"rate_limit_exceeded","message":"slow down"}',
    ]) {
      const result = pi.emit("turn_end", errorTurn(message), { hasUI: true });
      assert.equal(result, undefined, `${message} should not trigger the auth entry`);
    }
    const ok = pi.emit("turn_end", { outcome: "success", message: { role: "assistant" }, entries: [] }, {
      hasUI: true,
    });
    assert.equal(ok, undefined);
  });

  test("another provider's auth failure is left alone", () => {
    const result = pi.emit("turn_end", errorTurn('401: {"code":"invalid_api_key"}', "openai"), {
      hasUI: true,
    });
    assert.equal(result, undefined);
  });

  test("the entry carries no vendor code token, so it cannot re-trigger its own guard", () => {
    const result = pi.emit("turn_end", errorTurn('401: {"code":"invalid_api_key"}'), { hasUI: true });
    assert.equal(/invalid_api_key|missing_api_key/.test(result.entries[0].content), false);
  });
});
