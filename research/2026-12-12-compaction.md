# Auto-compaction mid tool-loop (2026-12-12)

The last open item in the plugin's "what is not verified" list: does a real pi
session survive pi's auto-compaction **in the middle of a tool loop**, and does it
still know what it was doing afterwards?

## How the threshold was lowered without testing a million tokens

`shouldCompact` is `contextTokens > contextWindow - reserveTokens`
(`dist/core/compaction/compaction.js:173-177`). Filling `deepseek41-flash`'s real
1 048 576-token window to watch compaction fire is exactly the probe the house
rules forbid, so the threshold was moved instead of the data:

```jsonc
// $AGENT_DIR/settings.json
{ "compaction": { "reserveTokens": 8400, "keepRecentTokens": 150 } }
// $AGENT_DIR/models.json   (models.json overrides an extension provider too)
{ "providers": { "reka": { "modelOverrides": { "deepseek41-flash": { "contextWindow": 9000 } } } } }
```

`pi --agent-dir … --list-models` confirms the override took: the model shows a
9K window instead of 1.0M. Everything else on the path — the summarizer, the cut
point, `keepRecentTokens`, the context rebuild — is pi's ordinary code.

Two details cost time and are worth recording:

- **`keepRecentTokens` must be smaller than the dialogue.** With the default
  20 000 (and even with 400) `prepareCompaction` finds nothing to summarize
  (`compaction.js:645-646`: `messagesToSummarize.length === 0` → `undefined`), so
  the threshold is crossed and nothing happens. 150 worked; 0 compacts after
  every single turn.
- **`pi -p` is the wrong instrument.** A print-mode run ends at the final answer,
  and the threshold is checked before a new user prompt and after a tool batch.
  The scenario needs one session alive across two prompts → RPC
  (`pi --mode rpc`), which also reports `compaction_start` / `compaction_end`
  with `reason: "threshold"`.

## Result

`npm run live:compaction` (the harness lives in `live/compaction.ts`):

```
compaction_end records: 2 (reason: threshold, threshold)
  summary 1499 chars
  summary 1663 chars
answers:
  • I'll work through these steps in order.
  • Step 1 done. Now step 2: read the whole file.
  • Step 3: run `wc -l`.
  • Step 4: append `tail-entry` with edit.
  • Step 5: run `wc -l` again.
  • marker=SECRET-MARKER-42; lines=61
  • SECRET-MARKER-42
usage: 7 calls, 3691 in / 574 out / 21888 cache-read, $0.000494
data.txt: 61 lines, first "SECRET-MARKER-42 line 1", last "tail-entry"

[PASS] compaction fired mid-loop and the session survived it
```

What that proves, item by item:

- **The trigger works on a non-Anthropic, non-OpenAI provider.** Reka's
  `context_length_exceeded` wording is never involved here — this is the
  threshold path, which is what a long healthy session hits.
- **Compaction happened between tool calls, not at the end.** Two summaries were
  written while the six-step loop was still running, and the steps after them
  (`Step 3`, `Step 4`, `Step 5`) still happened in order.
- **The session kept its task state across the summary.** After compaction the
  model answered a *second, separate prompt* — "which marker did you find in
  data.txt?" — with `SECRET-MARKER-42`, and the file on disk was correct
  (61 lines, marker on line 1, `tail-entry` last).
- **Cost stayed sane**: 7 calls, 3 691 input / 574 output, 21 888 cache-read,
  $0.000494 for the whole session including two summary requests.

## Reproduce

```bash
npm run live:compaction          # ~1–2 min, ~$0.0005
```

The harness writes its own agent dir under `/tmp/reka-compaction-agent` and
prints the summaries, the answers, the usage and the file's first/last line, then
exits non-zero unless compaction fired and the file matches. It does not touch
`~/.pi/agent`.
