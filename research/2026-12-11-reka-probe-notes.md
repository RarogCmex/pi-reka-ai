# Reka AI — probe notes, 2026-12-11

Everything below was measured against `https://api.reka.ai/v1` with one key
(64-hex, from `secret.env`). Cost classes follow
`pi-provider-plugin/references/testing.md` § Cost discipline:

- **free** — rejected before inference (4xx) or a listing GET;
- **billed** — accepted on a priced id.

## 1. Gateway shape

```
GET  /v1/models            200, 11 chat ids, prices/windows/efforts per id
POST /v1/chat/completions  all 11 ids
POST /v1/responses         2 ids (glm5.3-flash, qwen3.8-27b) — refuses stream
POST /v1/messages          4 ids (glm5.3, glm5.3-flash, qwen3.6-27b, qwen3.8-27b)
```

Auth is `Authorization: Bearer` on chat/responses and accepts `x-api-key` on
`/v1/messages` (pi's Anthropic convention) — measured with an impossible id, so
free.

## 2. Oracles

| Oracle | Answer | Class |
| --- | --- | --- |
| key, good | `404 model_not_found` + the valid id list | free |
| key, fake | `401 invalid_api_key` | free |
| key, none | `401 missing_api_key` | free |
| empty body, good key | `400 invalid_request` ("body.model: Field required") | free |
| empty body, fake key | `401` — auth precedes body validation here | free |
| surface existence (`/responses`) | impossible id → `404 Unknown responses model …; valid: glm5.3-flash, qwen3.8-27b` | free |
| surface existence (`/messages`) | impossible id → `400 … valid: …` (its own id list) | free |
| **cap oracle** | **dead**: `max_tokens: 99999999` → `200` + a normal completion, all 11 ids | **billed (planned-free → ACCEPTED)** |
| cap oracle, `/responses` | dead: `max_output_tokens: 999999999` → `200`, `status: completed` | billed |
| cap oracle, `/messages` | dead: `max_tokens: 99999999` → `200`, 211 output tokens | billed |
| overflow wording | `400 … "This model's maximum context length is 16384 tokens. However, your request has 105711 input tokens."`, `code: context_length_exceeded` | free (rejected) |

The dead cap oracle is the reason every window and output cap in `catalog.ts` is
labelled *vendor-listed, not measured*. There is no rejection to read a ceiling
from, and the alternative (fill the window with accepted prompts) is the one
probe the house rules forbid.

## 3. Thinking — per-model off switch

`reasoning_effort: "bogus"` → `400 invalid_value`, listing
`none, minimal, low, medium, high, xhigh, max`. The field is validated, so the
control is real.

One `"Say OK."` call per model at `max_tokens: 128`, reading
`usage.completion_tokens_details.reasoning_tokens`:

| model | `none` | `minimal` | verdict |
| --- | --- | --- | --- |
| qwen3.6-27b | 0 | 128 | off = none |
| qwen3.8-27b | 0 | 19 | off = none |
| deepseek41-flash | 0 | 21 | off = none |
| deepseek41-flash-20261017 | 0 | 10 | off = none |
| kimi-k3.1-pro | 0 | 25 | off = none |
| inkling-2-small | 0 | 58 | off = none |
| glm5.3 | 0 | 0 | off = none |
| glm5.3-flash | 59 / 24 (repeat round), 58 / 101 / 69 earlier | 0 ×5 in the repeat round (11 once, in the harness) | **inverted, near-off** — off = minimal |
| ergo | 32 / 46 / 56 | 34 | forced |
| reka-flash-3 | (field absent) | (field absent) | forced — `reasoning_content` non-empty at every level |
| reka-edge-2603 | (field absent) | (field absent) | no reasoning at all |

The `none`≠off result on glm5.3-flash was repeated before it became a catalog
fact (a single sample would have been a hypothesis — pitfalls L44/A27): eight
`minimal` samples gave 0 reasoning tokens seven times and 11 once, five `none`
samples gave 24–101. The two regimes do not overlap, so "off" on this model is a
near-off with a measured boundary at 16 — and the catalog says so rather than
promising a zero the model will not always deliver.

## 4. Behavioural probes

- **Tools** (glm5.3-flash, `max_tokens: 120`): `finish_reason: "tool_calls"`,
  `get_weather({"city":"Paris"})`, `reasoning_tokens: 30`. Billed.
- **Images** (generated 64×64 solid-blue PNG):
  `qwen3.8-27b` → `200`, `content: "Blue"`, `prompt_tokens: 120`;
  `reka-flash-3` (text-only) → `400 "reka-flash-3 is not a multimodal model"`.
  Control pair, so "images work" is measured and "text-only rejects" is not a
  silent drop. Billed (one call; the rejection is free).
- **Cache** (`deepseek41-flash`, 1 741-token identical prefix, two calls):
  `cached_tokens` 0 → 1664. Automatic, no routing key. Billed (2 calls).
- **Streaming usage**: `stream: true` + `stream_options.include_usage` → a final
  chunk with `choices: []` and a full `usage` object. Billed.
- **Field enforcement**: `max_tokens` and `max_completion_tokens` both bite
  (cap 2 → 2 tokens; cap 6 → 6 tokens). `role: "developer"` is accepted with
  `200` but nothing observable separates honoured from dropped, so `system` is
  pinned. Billed.
- **`/responses` + `stream: true`** → `400 "Streaming is not supported for
  'glm5.3-flash' on /v1/responses yet"`. This single line is why the surface is
  not registered: pi always streams.

## 5. Spend ledger (derived, not reported)

The gateway reports no cost field. Rows are listing price × `usage`:

| batch | calls | class | notes |
| --- | --- | --- | --- |
| cap-oracle sweep (11 ids × `max_tokens: 99999999`) | 11 | **billed** (planned free) | each returned a short completion |
| thinking sweep, `deepseek41-flash` | 5 | billed | 64–96 out tokens each |
| glm5.3-flash off samples | 7 | billed | the three-run repeat |
| per-model off sweep (11 × 2) | 22 | billed | ~3–130 out tokens each |
| ergo repeats | 2 | billed | ~50 out tokens |
| field/role/stream probes | 5 | mixed | one 400 (free), rest billed |
| tool round-trip | 1 | billed | 209 total tokens |
| vision pair | 2 | one billed, one free | |
| cache pair | 2 | billed | 1 741 input tokens each |
| `/responses` + `/messages` cap oracles | 2 | **billed** (planned free) | 300+ and 211 output tokens |
| overflow probe | 1 | free | rejected pre-inference |
| **Σ derived** | ~60 accepted | | **≈ $0.01** (dominated by input tokens at ≤ $1.40/M) |

The two "planned free → accepted" rows are recorded as billed, not as free: a
probe is free only when it comes back rejected (pitfalls L35).

## 6. Billed harness run (2026-12-11, `npm run live:billed`)

Fourteen accepted calls, 285 output tokens, derived spend ≈ $0.00026. Results:

| check | measurement |
| --- | --- |
| off-switch readout, 10 reasoning models | `qwen3.6-27b=0`, `qwen3.8-27b=0`, `deepseek41-flash=0`, `deepseek41-flash-20261017=0`, `glm5.3=0`, `kimi-k3.1-pro=0`, `glm5.3-flash=0`, `inkling-2-small=0`; `ergo=30` (forced); `reka-flash-3` reports no counter but 606 chars of `reasoning_content` (forced) |
| tool round-trip, `glm5.3-flash` | `finish_reason: tool_calls`, `{"city":"Paris"}` |
| vision, `qwen3.8-27b` | answered `blue` for the generated PNG, `prompt_tokens: 120` |
| vision control, `reka-flash-3` | `400 "reka-flash-3 is not a multimodal model"` |
| cache, `deepseek41-flash` | `cached_tokens: 2048` of 2102 |

Two harness defects the run exposed, both fixed rather than papered over:

1. **`reka-flash-3` has no `reasoning_tokens` counter at all** — a forced thinker
   was being proven by a field the model never sends. The check now accepts
   `reasoning_tokens > 0` *or* a non-empty `reasoning_content`, which is the
   signal this gateway actually provides.
2. **`kimi-k3.1-pro` answered `429 model_at_capacity` twice** and served the
   third attempt. That is a model-level serving limit, not the account's quota:
   the harness now retries twice with backoff and, if the model stays full,
   reports `[SKIP]` with the code instead of a failure — and a skip is never
   silently counted as a pass.

## 7. Real pi, three passes

| pass | command | result |
| --- | --- | --- |
| registration | `pi -e ./index.ts --list-models` with the key | all 11 ids, windows/caps/reasoning flags correct; with no key: 0 rows (pi hides unauthenticated providers — pitfall A12) |
| error path | `pi -p … --model reka/deepseek41-flash` with a dead key | prints `401: {"message":"Unauthorized","code":"invalid_api_key"}` in **print mode** |
| agent run | `pi -e …/index.ts -p "Read notes.txt, append 'gamma', tell me the contents" --model reka/deepseek41-flash --thinking off` | read → edit → reply; the file ended `alpha/beta/gamma` and the answer matched |

## 8. Agent runs on deepseek41-flash (real pi, 2026-12-11)

Three runs, each in its own temp directory and agent HOME. Numbers below are
pi's own `usage`/`cost` from the session JSONL, not estimates.

| run | task | tool calls | usage | cost |
| --- | --- | --- | --- | --- |
| 1 | read → append → reply on `notes.txt` (`--thinking off`) | not captured (HOME discarded) | — | — |
| 2 | build `calc.js` + `calc.test.js`, run `node --test`, fix until green | 3 (`write`, `write`, `bash`) — passed first try | 1 294 in / 453 out / 8 832 cache-read | $0.00028 |
| 3 | a deliberately broken `calc.js` (`mul` implemented as `a+b`): diagnose → fix → re-run | 6 (`bash ls`, `read`, `read`, `bash node --test` → fail, `edit`, `bash node --test` → pass) | 1 952 in / 541 out / **16 384 cache-read** | **$0.000385** |

What the diagnostic run proves that a single-turn probe cannot: the model reads
its own failing test output, edits the exact line, and re-runs — and pi's cost
report is computed from this plugin's prices end to end ($0.000385 includes
16 384 cached input tokens billed at the $0.006/M cache-read rate).

The first billed harness run's `[FAIL] thinking off (reka-flash-3)` and the
`429 model_at_capacity` on `kimi-k3.1-pro` are recorded in §6.

## 9. What was deliberately not run

- An accepted oversized **prompt** (would cost 10⁵–10⁶ input tokens).
- Any cap bracket built from accepted calls.
- A long tool chain with reasoning enabled (reasoning replay across many turns).
- Per-account rate-limit measurement (the console owns that number).
