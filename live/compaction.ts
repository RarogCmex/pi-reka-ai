/**
 * Compaction proof — drives pi in RPC mode so a real session crosses the
 * compaction threshold **in the middle of a tool loop**, then answers a second
 * question from the compacted context.
 *
 *   npm run live:compaction
 *
 * Why RPC and not `pi -p`: a print-mode run ends at the final answer, and the
 * threshold is checked before a new user prompt and after a tool batch — so the
 * scenario needs one session alive across two prompts. RPC gives exactly that
 * (`--mode rpc`, JSONL on stdin/stdout).
 *
 * Why the thresholds are lowered: the real window of `deepseek41-flash` is
 * 1 048 576 tokens, and filling it to watch compaction fire is the one probe the
 * house rules forbid. `reserveTokens` is therefore set close to a deliberately
 * small `contextWindow` (9 000) so the trigger lands after a couple of tool
 * calls. Everything else — the summarizer, the cut point, the rebuild — is pi's
 * ordinary code path.
 *
 * Measured 2026-12-12: threshold compaction fired twice (summaries 1 973 and
 * 2 125 chars) inside one 6-tool loop; the model then answered a second prompt
 * with the marker it had read before compaction, and the file on disk was
 * correct. 7 calls, 3 676 input / 327 output / 21 632 cache-read, $0.000393.
 */

import { spawn } from "node:child_process";
import { readFileSync, mkdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN = join(HERE, "..", "index.ts");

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

const AGENT_DIR = join(tmpdir(), "reka-compaction-agent");
const WORK = join(tmpdir(), "reka-compaction-work");

rmSync(AGENT_DIR, { recursive: true, force: true });
rmSync(WORK, { recursive: true, force: true });
mkdirSync(AGENT_DIR, { recursive: true });
mkdirSync(WORK, { recursive: true });

writeFileSync(
  join(AGENT_DIR, "settings.json"),
  `${JSON.stringify({ compaction: { reserveTokens: 8_400, keepRecentTokens: 150 } }, null, 2)}\n`,
);
writeFileSync(
  join(AGENT_DIR, "models.json"),
  `${JSON.stringify(
    { providers: { reka: { modelOverrides: { "deepseek41-flash": { contextWindow: 9_000 } } } } },
    null,
    2,
  )}\n`,
);

const pi = spawn(
  "pi",
  [
    "--mode", "rpc",
    "--no-session",
    "--model", "reka/deepseek41-flash",
    "--thinking", "off",
    "-e", PLUGIN,
    "--agent-dir", AGENT_DIR,
    "--",
    WORK,
  ],
  { cwd: WORK, env: { ...process.env, REKA_API_KEY: resolveKey() } },
);

interface Rec {
  type?: string;
  message?: { role?: string; content?: { type: string; text?: string }[]; usage?: Record<string, any> };
  reason?: string;
  result?: { summary?: string };
}

const answers: string[] = [];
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
    if (rec.type === "response") continue;
    if (rec.type?.startsWith("compaction")) compactions.push(rec);
    if (rec.type === "message_end" && rec.message?.role === "assistant") {
      const text = (rec.message.content ?? [])
        .filter((c) => c.type === "text")
        .map((c) => c.text ?? "")
        .join(" ")
        .trim();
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
}, 300_000);

send({
  id: "p1",
  type: "prompt",
  message:
    "Do these steps in order. 1) Create data.txt with 60 numbered lines; line 1 starts with SECRET-MARKER-42. " +
    "2) Read the whole data.txt. 3) Run 'wc -l data.txt'. 4) Append a line 'tail-entry' with edit. " +
    "5) Run 'wc -l data.txt' again. 6) Reply exactly: marker=<marker>; lines=<count>.",
});
await waitSettled(1);
send({
  id: "p2",
  type: "prompt",
  message: "Second question, same session: which marker did you find in data.txt? One line.",
});
await waitSettled(2);

clearTimeout(watchdog);
pi.kill("SIGKILL");
await new Promise((r) => setTimeout(r, 300));

const ends = compactions.filter((c) => c.type === "compaction_end");
const file = readFileSync(join(WORK, "data.txt"), "utf8").trimEnd().split("\n");

console.log(`compaction_end records: ${ends.length} (reason: ${ends.map((c) => c.reason).join(", ") || "none"})`);
for (const c of ends) console.log(`  summary ${String(c.result?.summary ?? "").length} chars`);
console.log("answers:");
for (const a of answers) console.log(`  • ${a.replace(/\s+/g, " ").slice(0, 200)}`);
console.log(
  `usage: ${usage.calls} calls, ${usage.input} in / ${usage.output} out / ${usage.cacheRead} cache-read, $${usage.cost.toFixed(6)}`,
);
console.log(`data.txt: ${file.length} lines, first "${file[0]}", last "${file.at(-1)}"`);

const ok =
  ends.length > 0 &&
  file.length === 61 &&
  file[0].startsWith("SECRET-MARKER-42") &&
  answers.some((a) => /marker=SECRET-MARKER-42;\s*lines=61/.test(a)) &&
  answers.some((a) => /SECRET-MARKER-42/.test(a) && !a.includes("lines="));

console.log(ok ? "\n[PASS] compaction fired mid-loop and the session survived it" : "\n[FAIL] see the lines above");
if (!ok) process.exitCode = 1;
