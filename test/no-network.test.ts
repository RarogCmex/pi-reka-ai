/**
 * The guard itself must be provable, or "the suite is offline" is a claim.
 */

import assert from "node:assert/strict";
import test from "node:test";

test("the no-network preload is active and names the URL", async () => {
  await assert.rejects(
    () => fetch("https://api.reka.ai/v1/models"),
    /offline suite dialed out: https:\/\/api\.reka\.ai\/v1\/models/,
  );
});
