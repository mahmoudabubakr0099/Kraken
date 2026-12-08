# Lane health — measured delegation targets

Snapshot: 2026-12-08T03:14:19Z · windows 24h and 1h · sources: `state/lane/lane-events.jsonl`, `state/lane/lane-events.jsonl.pre-fix-3loops` (deduplicated), `opencode.db` `session_v2` children only

## Honest limits

- Session outcomes (`sessions`, `ok`, `stopped`, `open`, `p50 busy`, `last success`, `last stop`) come from `opencode.db` `session_v2` where `parent_id is not null` and `time_created` is inside the window. Busy is `time_idle - time_created`; `session_v2.time_busy` in this build holds a timestamp, not a duration, so it is not used.
- Stalls and 429s come **only** from `lane-events.jsonl*`. Retry history is event-sourced: OpenCode overwrites the retry record in place, so `opencode.db` cannot reconstruct per-attempt 429 history. No retry number in this document is read from the database.
- The pre-fix generation `lane-events.jsonl.pre-fix-3loops` (229 records) was captured before the duplicated-subscription fix, so most events appear up to 3x within a few milliseconds. Duplicates were collapsed within 10 ms on `(type, session, agent, errorType, httpStatus)`: **169 of 229** records dropped. The same 10 ms rule dropped 10 of 190 live records.
- Event file cap: `lane-events.jsonl` is capped at **2,097,152 bytes** (`MAX_EVENT_FILE_BYTES` in `lib/lane-health.js`). The cap is checked before each append, so the live file can exceed it by at most one record; on overflow the previous generation rotates to `lane-events.jsonl.1`, which is overwritten each time. Only the current and previous generation are readable, older history is dropped by design.
- Rotated generation `lane-events.jsonl.1`: absent.
- 76 event record(s) carried no agent/model and were attributed to the lane of their session in `session_v2`; 54 record(s) stayed on `unknown@unknown/unknown`.
- `null` means not measured. A field that never held a value is listed in *Null fields* instead of being guessed.

## Child lanes, last 24h

Source column: `db` = session_v2 only, `db+events` = session_v2 outcomes joined with event stalls/429s, `events` = no session_v2 row in the window (counts are distinct event sessions).

| lane | sessions | ok | stopped | open | stalls 24h/1h | 429s 24h/1h | p50 busy | last success | last stop | source |
|---|---|---|---|---|---|---|---|---|---|---|
| `build@opencode/subq-savant-1.4-free` | 34 | 34 | 0 | 0 | 1/0 | 0/0 | 450 s | 02:01Z | 01:08Z | db+events |
| `build@tokenrouter/deepseek/deepseek-v4.1-flash-1017-free` | 21 | 21 | 0 | 0 | 0/0 | 0/0 | 505 s | 02:19Z | null | db+events |
| `general@tokenrouter/deepseek/deepseek-v4.1-flash-1017-free` | 12 | 12 | 0 | 0 | 0/0 | 0/0 | 330 s | 17:05Z | null | db |
| `free-fast@freepi/ling-3.0-flash` | 11 | 7 | 4 | 0 | 6/4 | 14/8 | 93 s | 00:04Z | 03:14Z | db+events |
| `build@freepi/deepseek-v4.1-flash` | 10 | 6 | 4 | 0 | 23/5 | 55/7 | 2838 s | 02:29Z | 03:05Z | db+events |
| `free-coder@freepi/deepseek-v4.1-flash` | 7 | 6 | 1 | 0 | 0/0 | 0/0 | 57 s | 17:50Z | 06:26Z | db |
| `free-router@freellmapi/auto:smart` | 6 | 6 | 0 | 0 | 0/0 | 0/0 | 43 s | 20:46Z | null | db |
| `general@freepi/deepseek-v4.1-flash` | 4 | 2 | 2 | 0 | 0/0 | 0/0 | 2320 s | 18:10Z | 21:17Z | db |
| `free-reason@deepai-free/claude-haiku-5-5` | 3 | 3 | 0 | 0 | 0/0 | 0/0 | 114 s | 23:50Z | null | db |
| `research@freepi/particle` | 3 | 1 | 2 | 0 | 0/0 | 0/0 | 3501 s | 17:26Z | 23:47Z | db |
| `unknown@unknown/unknown` | 3 | 3 | 0 | null | 0/0 | 0/0 | null | 00:11Z | null | events |
| `build@unknown/unknown` | 2 | 2 | 0 | 0 | 0/0 | 0/0 | 1072 s | 06:16Z | null | db |
| `explore@freepi/particle` | 2 | 1 | 1 | 0 | 0/0 | 8/0 | 5475 s | 17:26Z | 00:04Z | db+events |
| `free-long@freepi/particle` | 2 | 1 | 1 | 0 | 0/0 | 0/0 | 3114 s | 03:21Z | 00:02Z | db |
| `general@unknown/unknown` | 2 | 2 | 0 | 0 | 0/0 | 0/0 | 1964 s | 07:13Z | null | db |
| `kraken@tokenrouter/deepseek/deepseek-v4.1-flash-1017-free` | 2 | 2 | 0 | null | 0/0 | 0/0 | 150280 s | 02:05Z | null | events |
| `verify@freepi/particle` | 2 | 1 | 0 | 1 | 4/4 | 9/5 | 5 s | 07:08Z | 03:05Z | db+events |
| `criticize@deepai-free/claude-haiku-5-5` | 1 | 1 | 0 | 0 | 0/0 | 0/0 | 3 s | 17:26Z | null | db |
| `explore@tokenrouter/deepseek/deepseek-v4.1-flash-1017-free` | 1 | 1 | 0 | 0 | 0/0 | 0/0 | 1216 s | 06:36Z | null | db |
| `general@freellmapi/auto:smart` | 1 | 1 | 0 | 0 | 1/0 | 0/0 | 3 s | 00:13Z | 00:19Z | db+events |
| `research@tokenrouter/deepseek/deepseek-v4.1-flash-1017-free` | 1 | 1 | 0 | 0 | 0/0 | 0/0 | 1060 s | 06:30Z | null | db |
| `test@freepi/deepseek-v4.1-flash` | 1 | 1 | 0 | 0 | 0/0 | 0/0 | 21 s | 17:26Z | null | db |
| `test@opencode/subq-savant-1.4-free` | 1 | 1 | 0 | 0 | 0/0 | 0/0 | 4071 s | 02:11Z | null | db+events |
| `test@unknown/unknown` | 1 | 1 | 0 | 0 | 0/0 | 0/0 | 212 s | 05:46Z | null | db |
| `verify@tokenrouter/deepseek/deepseek-v4.1-flash-1017-free` | 1 | 1 | 0 | 0 | 0/0 | 0/0 | 892 s | 05:30Z | null | db |
| `verify@unknown/unknown` | 1 | 1 | 0 | 0 | 0/0 | 0/0 | 370 s | 06:34Z | null | db |

## Avoided now — stop or 429 in the last hour

| lane | last event (UTC) | reason |
|---|---|---|
| `free-fast@freepi/ling-3.0-flash` | 2026-12-08T03:14:13Z | stop at 2026-12-08T03:05:32Z (0 in 1h); 8x429, last 2026-12-08T03:14:13Z |
| `build@freepi/deepseek-v4.1-flash` | 2026-12-08T03:14:17Z | stop at 2026-12-08T03:05:30Z (0 in 1h); 7x429, last 2026-12-08T03:14:17Z |
| `verify@freepi/particle` | 2026-12-08T03:14:02Z | stop at 2026-12-08T03:05:29Z (0 in 1h); 5x429, last 2026-12-08T03:14:02Z |

`job` rows still marked running: **1** subagent(s) and 0 shell(s) (the shell is this report's own command). A killed CLI or a deadlocked child leaves a running row behind; it is not proof of work.

## Decision table (what the main agent should use)

Derived per class from the measured rows: score = ok - 3*(stopped - stalls) - 5*stalls - 2*429s over 24h, ties broken by lower p50 then more sessions; candidates with a stop or a 429 in the last hour are excluded.

| need | preferred lane | avoid | why |
|---|---|---|---|
| implementation | `build@opencode/subq-savant-1.4-free` | build@freepi/deepseek-v4.1-flash (0 stop(s), 7x429 in 1h) | 34/34 ok in 24h, 0 stopped, p50 450 s; 1 stalls, 0x429 in 24h; no stop or 429 in the last hour (score 29) |
| verification | `test@freepi/deepseek-v4.1-flash` | verify@freepi/particle (0 stop(s), 5x429 in 1h) | 1/1 ok in 24h, 0 stopped, p50 21 s; 0 stalls, 0x429 in 24h; no stop or 429 in the last hour (score 1) |
| research | `research@tokenrouter/deepseek/deepseek-v4.1-flash-1017-free` | none this hour | 1/1 ok in 24h, 0 stopped, p50 1060 s; 0 stalls, 0x429 in 24h; no stop or 429 in the last hour (score 1) |
| mechanical | `none (1 lane, all stopped or 429 within the hour)` | free-fast@freepi/ling-3.0-flash (0 stop(s), 8x429 in 1h) | every lane in this class has a stop or a 429 inside the last hour |
| critique | `free-reason@deepai-free/claude-haiku-5-5` | none this hour | 3/3 ok in 24h, 0 stopped, p50 114 s; 0 stalls, 0x429 in 24h; no stop or 429 in the last hour (score 3) |

## Rules

1. Never run two freepi children at once (concurrency 1); the second queues into a 429 and backoff-retries for 10+ minutes.
2. A child with no token movement for 6+ minutes is dead, whatever its job row says: treat as stopped, dispatch a replacement on another lane.
3. Two stops by one lane within an hour removes it from the delegation set for the session.
4. Retry history comes from live events, not opencode.db (OpenCode overwrites the retry record in place).

## Null fields

Checked across all 419 event records read (before deduplication).

- `attempt` — 108 record(s) carried the key, 0 carried a value: always `null`.

Fields that were present but never informative:

- `errorType`/`httpStatus` on `child.finish`: 0 of 35 records carried an error; every captured finish was `succeeded`.

## DB and event evidence that disagree

- `free-fast@freepi/ling-3.0-flash`: session_v2 says 4 stopped of 11; events say 0 stopped of 2 event sessions. Trusted session_v2 for outcomes (events only carry a terminal line when capture saw it).
- `build@freepi/deepseek-v4.1-flash`: session_v2 says 4 stopped of 10; events say 0 stopped of 5 event sessions. Trusted session_v2 for outcomes (events only carry a terminal line when capture saw it).
- `explore@freepi/particle`: session_v2 says 1 stopped of 2; events say 0 stopped of 1 event sessions. Trusted session_v2 for outcomes (events only carry a terminal line when capture saw it).

Lanes present in only one source (structural, not a numeric conflict):

- `build@unknown/unknown`: 2 session(s) in session_v2, 0 event record(s).
- `criticize@deepai-free/claude-haiku-5-5`: 1 session(s) in session_v2, 0 event record(s).
- `explore@tokenrouter/deepseek/deepseek-v4.1-flash-1017-free`: 1 session(s) in session_v2, 0 event record(s).
- `free-coder@freepi/deepseek-v4.1-flash`: 7 session(s) in session_v2, 0 event record(s).
- `free-long@freepi/particle`: 2 session(s) in session_v2, 0 event record(s).
- `free-reason@deepai-free/claude-haiku-5-5`: 3 session(s) in session_v2, 0 event record(s).
- `free-router@freellmapi/auto:smart`: 6 session(s) in session_v2, 0 event record(s).
- `general@freepi/deepseek-v4.1-flash`: 4 session(s) in session_v2, 0 event record(s).
- `general@tokenrouter/deepseek/deepseek-v4.1-flash-1017-free`: 12 session(s) in session_v2, 0 event record(s).
- `general@unknown/unknown`: 2 session(s) in session_v2, 0 event record(s).
- `kraken@tokenrouter/deepseek/deepseek-v4.1-flash-1017-free`: 0 session(s) in session_v2, 2 event record(s).
- `research@freepi/particle`: 3 session(s) in session_v2, 0 event record(s).
- `research@tokenrouter/deepseek/deepseek-v4.1-flash-1017-free`: 1 session(s) in session_v2, 0 event record(s).
- `test@freepi/deepseek-v4.1-flash`: 1 session(s) in session_v2, 0 event record(s).
- `test@unknown/unknown`: 1 session(s) in session_v2, 0 event record(s).
- `unknown@unknown/unknown`: 0 session(s) in session_v2, 54 event record(s).
- `verify@tokenrouter/deepseek/deepseek-v4.1-flash-1017-free`: 1 session(s) in session_v2, 0 event record(s).
- `verify@unknown/unknown`: 1 session(s) in session_v2, 0 event record(s).

<!-- generated by scripts/lane-report.py · 26 lanes · 5 decision rows -->
