/**
 * Packaging invariants: the manifest, what git would publish, and a leak guard.
 *
 * These are the checks that fail *before* a release rather than after an
 * install: a drifted `pi.extensions` array, an unexpected peer dependency, a
 * stale README table, or a real credential that found its way into a source
 * file. The leak guard is a regression test, not a scanner — it looks for the
 * shapes a leaked key takes here (a 64-hex token, a bearer header with a value)
 * and the one file that must never be committed.
 */

import assert from "node:assert/strict";
import test, { describe } from "node:test";
import { readFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";

const ROOT = new URL("..", import.meta.url).pathname;
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));

describe("manifest", () => {
  test("pi.extensions points at the entry file, and only that", () => {
    assert.deepEqual(pkg.pi?.extensions, ["./index.ts"]);
  });

  test("the host is an unpinned, optional peer — compat is proven by typecheck, not a range", () => {
    assert.equal(pkg.peerDependencies?.["@earendil-works/pi-coding-agent"], "*");
    assert.equal(pkg.peerDependenciesMeta?.["@earendil-works/pi-coding-agent"]?.optional, true);
  });

  test("no host-internal packages leaked into dependencies", () => {
    for (const name of ["pi-tui", "typebox", "pi-agent-core", "openai"]) {
      assert.equal(pkg.dependencies?.[name], undefined, `${name} must come from the host`);
      assert.equal(pkg.peerDependencies?.[name], undefined, `${name} is not a peer`);
    }
  });

  test("the suite is wired to the no-network preload", () => {
    assert.match(pkg.scripts.test, /--import \.\/test\/no-network\.ts/);
    // A quoted glob: `node --test test/` fails with "Cannot find module".
    assert.match(pkg.scripts.test, /'test\/\*\.test\.ts'/);
  });

  test("the files the entry point imports all exist", () => {
    for (const file of ["index.ts", "provider.ts", "models.ts", "catalog.ts", "discovery.ts", "errors.ts"]) {
      assert.ok(existsSync(join(ROOT, file)), `${file} is missing`);
    }
  });
});

describe("publish hygiene", () => {
  const tracked = execFileSync("git", ["ls-files"], { cwd: ROOT, encoding: "utf8" })
    .split("\n")
    .filter(Boolean);

  test("secret.env is ignored and not tracked", () => {
    assert.equal(tracked.includes("secret.env"), false);
    assert.match(readFileSync(join(ROOT, ".gitignore"), "utf8"), /secret\.env/);
  });

  test("no tracked file carries a 64-hex token (the shape of a Reka key)", () => {
    const suspects = tracked.filter((file) => {
      if (file.startsWith("research/probes/") || file.startsWith("test/fixtures/")) return false;
      if (!/\.(ts|md|json|yml|yaml)$/.test(file)) return false;
      const text = readFileSync(join(ROOT, file), "utf8");
      // 64 hex characters in a row: a real key, a fixture hash or a checksum.
      return /(?<![0-9a-f])[0-9a-f]{64}(?![0-9a-f])/i.test(text);
    });
    assert.deepEqual(suspects, [], `possible key material in: ${suspects.join(", ")}`);
  });

  test("no tracked file carries a bearer header with a value", () => {
    const suspects = tracked.filter((file) => {
      if (!/\.(ts|md)$/.test(file)) return false;
      const text = readFileSync(join(ROOT, file), "utf8");
      // `Bearer ${…}` (interpolation) is fine; a literal 20+ char value is not.
      return /Bearer\s+(?!\$\{)[A-Za-z0-9._-]{20,}/.test(text);
    });
    assert.deepEqual(suspects, [], `literal bearer tokens in: ${suspects.join(", ")}`);
  });

  test("the README carries the generated-table markers and a licence section", () => {
    const readme = readFileSync(join(ROOT, "README.md"), "utf8");
    assert.ok(readme.includes("<!-- models:start -->") && readme.includes("<!-- models:end -->"));
    assert.ok(existsSync(join(ROOT, "LICENSE")), "LICENSE is missing");
  });

  test("the model table in the README matches catalog.ts", () => {
    // `--check` exits non-zero when the table drifted; execFileSync throws then.
    execFileSync("node", ["scripts/gen-model-table.mjs", "--check"], { cwd: ROOT, encoding: "utf8" });
  });
});
