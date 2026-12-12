/**
 * Overflow path — the one branch `live/compaction.ts` does not touch.
 *
 * That harness crosses the *threshold* and compacts between tool calls. This one
 * makes the gateway itself reject a request with `context_length_exceeded` and
 * watches pi recover: `message_end` → overflow classifier → compact-and-retry →
 * the turn continues. It is the path a user hits when a single tool result is
 * bigger than the window.
 *
 *   npm run live:overflow
 *
 * How the window is made small enough to hit cheaply: `reka-edge-2603` really has
 * a 16 384-token window, and the plugin's catalog says so honestly. For this
 * probe the *pi-side* window is overridden to 100 000, so pi does not compact on
 * the threshold and happily sends the oversized request; the gateway then rejects
 * it for real. That is the opposite manipulation from `live/compaction.ts`
 * (there the pi-side window was lowered, here it is raised) and the point is the
 * same: never fill a real million-token window to see a boundary.
 *
 * Why the oversized request is a *prompt* and not a tool result: the only model in
 * this catalog with a small window is `reka-edge-2603`, a 7B vision model that
 * emits `<tool_call>`-shaped text instead of structured calls — a real limitation,
 * measured, and one more reason it is demoted in the picker. Driving the overflow
 * through tools would measure that model's tool syntax rather than pi's recovery
 * path, so the oversized payload is a plain user turn: one short prompt first
 * (so there is something to summarize), then a ~20 K-token turn that the gateway
 * rejects at its real 16 384-token window.
 */

import { spawn } from "node:child_process";
import { readFileSync, mkdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN = join(HERE, "..", "index.ts");
const MODEL = "reka-edge-2603"; // the catalog's 16K-window model, honestly labelled

function resolveKey(): string {
  const env = process.env.REKA_API_KEY?.trim();
  if (env) return env;
  const secret = join(HERE, "..", "secret.env");
  if (existsSync(secret)) {
    for (const line of readFileSync(secret, "utf8").split("\n")) {
      const m = /^\s*(?:KEY|REKA_API_KEY)\s*=\s*(.+?)\s*$/.exec(line);
      if (m) return m[1];
    }
  }
  const auth = join(homedir(), ".pi", "agent", "auth.json");
  if (existsSync(auth)) {
    const parsed = JSON.parse(readFileSync(auth, "utf8"));
    if (parsed?.reka?.apiKey) return parsed.reka.apiKey;
  }
  throw new Error("no Reka key");
}

const AGENT_DIR = join(tmpdir(), "reka-overflow-agent");
const WORK = join(tmpdir(), "reka-overflow-work");
rmSync(AGENT_DIR, { recursive: true, force: true });
rmSync(WORK, { recursive: true, force: true });
mkdirSync(AGENT_DIR, { recursive: true });
mkdirSync(WORK, { recursive: true });

// pi-side window raised so the threshold never fires; the real 16K window does
// the rejecting. keepRecentTokens small enough that the summary has something to
// summarize after the rejection.
writeFileSync(
  join(AGENT_DIR, "settings.json"),
  `${JSON.stringify({ compaction: { reserveTokens: 50_000, keepRecentTokens: 400 } }, null, 2)}\n`,
);
writeFileSync(
  join(AGENT_DIR, "models.json"),
  `${JSON.stringify(
    { providers: { reka: { modelOverrides: { [MODEL]: { contextWindow: 100_000, maxTokens: 4_096 } } } } },
    null,
    2,
  )}\n`,
);

const pi = spawn(
  "pi",
  ["--mode", "rpc", "--no-session", "--no-tools", "--model", `reka/${MODEL}`, "--thinking", "off",
   "-e", PLUGIN, "--agent-dir", AGENT_DIR, "--", WORK],
  { cwd: WORK, env: { ...process.env, REKA_API_KEY: resolveKey() } },
);

interface Rec {
  success?: boolean;
  type?: string;
  reason?: string;
  message?: { role?: string; content?: { type: string; text?: string }[]; errorMessage?: string; usage?: Record<string, any> };
  result?: { summary?: string };
}

const answers: string[] = [];
const errors: string[] = [];
const compactions: Rec[] = [];
const usage = { calls: 0, input: 0, output: 0, cacheRead: 0, cost: 0 };
let settled = 0;
let buffer = "";
let waiter: (() => void) | null = null;

pi.stdout.on("data", (chunk: Buffer) => {
  buffer += chunk.toString("utf8");
  let idx: number;
  while ((idx = buffer.indexOf("\n")) !== -1) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    let rec: Rec;
    try {
      rec = JSON.parse(line) as Rec;
    } catch {
      continue;
    }
    if (rec.type === "response") {
      if (rec.success === false) console.log("command failed:", JSON.stringify(rec).slice(0, 300));
      continue;
    }
    if (rec.type?.startsWith("compaction")) compactions.push(rec);
    if (rec.type === "message_end" && rec.message?.role === "assistant") {
      if (rec.message.errorMessage) errors.push(rec.message.errorMessage);
      const text = (rec.message.content ?? []).filter((c) => c.type === "text").map((c) => c.text ?? "").join(" ").trim();
      if (text) answers.push(text);
      const u = rec.message.usage;
      if (u) {
        usage.calls += 1;
        usage.input += u.input ?? 0;
        usage.output += u.output ?? 0;
        usage.cacheRead += u.cacheRead ?? 0;
        usage.cost += u.cost?.total ?? 0;
      }
    }
    if (rec.type === "agent_settled") {
      settled += 1;
      waiter?.();
    }
  }
});
pi.stderr.on("data", (d: Buffer) => process.stderr.write(`[pi] ${d}`));

const send = (record: unknown) => pi.stdin.write(`${JSON.stringify(record)}\n`);
const waitSettled = (target: number): Promise<void> =>
  new Promise((resolve) => {
    if (settled >= target) return resolve();
    waiter = () => {
      if (settled >= target) {
        waiter = null;
        resolve();
      }
    };
  });

const watchdog = setTimeout(() => {
  console.log("TIMEOUT");
  pi.kill("SIGKILL");
  process.exit(2);
}, 420_000);

// The model must do the reading itself: `read` truncates at 50 KB, so two reads
// put ~25 K tokens of tool result into a 16 K window.
// Several moderate turns rather than one giant one: each fits the real window on
// its own, the *sum* does not. That is what a real session looks like, and it is
// the case pi's overflow recovery is built for — a single message bigger than the
// window cannot be recovered by summarizing away anything else (compaction.md § S3
// in the pitfalls catalog).
send({ id: "p0", type: "prompt", message: "Reply with the single word: ready" });
await waitSettled(1);

const chunk = (n: number) =>
  Array.from({ length: 220 }, (_, i) => `block ${n} line ${i}: ${"x".repeat(200)}`).join("\n");

for (let n = 1; n <= 4; n += 1) {
  send({ id: `p${n}`, type: "prompt", message: `Acknowledge block ${n} in one word.\n\n${chunk(n)}` });
  await waitSettled(n + 1);
}

send({
  id: "final",
  type: "prompt",
  message: "Final question, answer in one line: how many log blocks did I send you, and what word did you reply after block 1?",
});
await waitSettled(6);

clearTimeout(watchdog);
pi.kill("SIGKILL");
await new Promise((r) => setTimeout(r, 300));

const ends = compactions.filter((c) => c.type === "compaction_end");
const overflowEnds = ends.filter((c) => c.reason === "overflow");
const overflowErrors = errors.filter((e) => /context_length_exceeded|maximum context length/i.test(e));

console.log(`compaction_end records: ${ends.length} (reasons: ${ends.map((c) => c.reason).join(", ") || "none"})`);
for (const c of ends) console.log(`  ${c.reason}: summary ${String(c.result?.summary ?? "").length} chars`);
console.log(`overflow errors seen: ${overflowErrors.length}`);
for (const e of overflowErrors) console.log(`  ${e.replace(/\s+/g, " ").slice(0, 180)}`);
console.log("answers:");
for (const a of answers) console.log(`  • ${a.replace(/\s+/g, " ").slice(0, 200)}`);
console.log(`usage: ${usage.calls} calls, ${usage.input} in / ${usage.output} out / ${usage.cacheRead} cache-read, $${usage.cost.toFixed(6)}`);

// Answer *quality* is not asserted: reka-edge-2603 is a 7B vision model and the
// text it returns here is not worth grading. What is asserted is the mechanism —
// the gateway rejected, pi compacted with reason "overflow", and the session kept
// answering turns afterwards.
const ok =
  overflowEnds.length > 0 &&
  overflowErrors.length > 0 &&
  answers.filter((a) => a.trim().length > 0).length >= 6;

console.log(ok ? "\n[PASS] gateway overflow → pi compacted and retried → the turn finished" : "\n[FAIL] see the lines above");
if (!ok) process.exitCode = 1;
