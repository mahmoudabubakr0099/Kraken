# Living Harness — research-backed design

**Status:** A (reconciler), B1 (chat signal capture), a correctable memory layer, the free-model availability catalog/router, and a single consolidated `Docker` MCP are shipped and live; C, D and the eval-gated steps 7-10 deliberately not built
**Date:** 2026-12-06 (updated 2026-12-07)
**Scope:** how Kraken maintains its own capability surface (skills, MCP servers, procedures) in both Chat Mode and Factory Mode.

---

## 1. The problem, measured

A "living harness" is usually pitched as an agent that writes new skills for itself. The evidence (§2) says that is the *least* reliable part of the idea. The reliable part is maintenance: noticing what actually exists, pruning what never helps, and gating what gets added.

This install already demonstrates the failure mode the literature warns about — measured on 2026-12-06:

| Signal | Count |
|---|---|
| Entries in `factory/stores/skill-store.json` marked `enabled` | 21 |
| Entries whose `path` does not exist | 1 (`browse`) |
| Entries that only load inside one project (`Repos/autonomous-producer`) | 13 (`blender-*`) |
| Entries genuinely loadable in a global session | 9 |
| Skills loadable but **absent** from the store | 2 (`standards-gate`, `tab-hygiene`) |

So `enabled: true` currently means "someone wrote this row," not "the agent can use this." Any harness that trusts that field reports capability the agent does not have. That is the first thing to fix, and it needs no model at all.

Second measured failure: `searxng_search` returned HTTP 200 and then crashed on `'charmap' codec can't encode characters`, because the MCP server wrote `json.dumps(..., ensure_ascii=False)` through a cp1252 stdout. Web research was silently degraded for an unknown period. A capability that fails after claiming success is worse than one that is absent, because nothing notices.

**Fixed 2026-12-06, verified:** `send()` now writes UTF-8 bytes to `sys.stdout.buffer`; `main()` reads `sys.stdin.buffer`. Proof: a CJK and an accented query round-trip under `PYTHONIOENCODING=cp437` with 20 results and content containing Japanese and Arabic text, `isError=False`, no `charmap` in stderr. (The process already running in a live session keeps the old code until restarted — the next session picks up the fix.)

A second defect surfaced behind the first: the **first query after a container restart exceeds the 30 s** at which SearXNG's own server resets the connection, while identical queries succeed seconds later. Two remedies applied: a bounded retry in the MCP client, and `core-config/settings.yml` gained `general.contact_url` (wikipedia/wikidata/openstreetmap were failing to register without it), `search.max_request_timeout: 10`, and disabled `duckduckgo` (permanently CAPTCHA-suspended from this IP) plus the engines that fail to load (`ahmia`, `torch`). Cold start now passes on the first attempt.

Both failures share a shape: **the harness's belief about itself was never compared to reality.** Everything below is built around correcting that.

---

## 2. What the evidence says

Re-checked 2026-12-07 against primary sources (arXiv, agentskills.io, Anthropic engineering, MCP registry README). `[V]` = read on the source page that day; `[I]` = not confirmed against a primary source (inference, or unverified on re-check).

### 2.1 Generation is weak; maintenance is strong

| System | Mechanism | Measured effect | Failure mode | Source (date) |
|---|---|---|---|---|
| Voyager | growing library of executable code skills | 3.3× items, 15.3× faster milestones | no removal policy [V]; library only grows [I] | arXiv 2305.16291 (2023-05-25) |
| Reflexion | verbal reflection in episodic memory | 91% vs 80% HumanEval | per-task, not a portable artifact [V] | arXiv 2303.11366 (2023-03-20) |
| Agent Workflow Memory | induce reusable workflows | +24.6% Mind2Web, +51.1% WebArena | selection becomes the bottleneck [I] | arXiv 2409.07429 (2024-09-11); *relative* gains |
| SkillWeaver | explore → practice → distil to APIs | +31.8% WebArena, +39.8% real sites | bound to live site structure [V] | arXiv 2504.07079 (2025-04-09); *relative* gains |
| AutoManual | planner/builder/formulator, online rules | 97.4% ALFWorld from one demo | **hallucination while managing rules** [V] | arXiv 2405.16247 (2024-05-25) |
| SICA | agent edits its own Python | 17% → 53% SWE-Bench subset | **≈$7,000 / 15 iterations** [V] | arXiv 2504.15228 (2025-04-21) |
| ACE (ICLR 2026) | evolving playbooks, incremental updates | +10.6% agents, +8.6% finance | **brevity bias, context collapse** [V] | arXiv 2510.04618 (2025-10-06; v3 2026-03-29) |
| SkillsBench | curated vs no-skill, 87 tasks | 33.9% → 50.5% (+16.6 pp) | **≤3 modules beats exhaustive bundles** [V] | arXiv 2602.12670 (2026-02-13; v4 2026-06-14) |
| Feedback-free self-evolution | rewrite expert skills with no task/run | **−15 pp after 30 rounds** [I] | rewriting pulls toward the model's prior [I] | re-check 2026-12-07: source not located; closest is +19.9 pp over no-skill in arXiv 2608.23417 |
| CoordinateClosure | affected + protected tasks, replay | 68.8% → 98.4% acceptance; tokens −95.6% | **fixing today breaks working behavior** [V] | arXiv 2611.39662 (2026-11-29); Qwen3.7-Plus pair |
| Skill admission gate | paired exams + online FDR control | **2.4 of 87 skills admitted** [I] | per-skill evidence is thin [I] | re-check 2026-12-07: source not located; HASP 2605.17734 reports 52 of 85, not 2.4 of 87 |

Reading: credible gains are **+8 to +25 pp** from curated skills, **+25 to +50% relative** for induced workflows, and the biggest 2026 effects come from *maintenance discipline*, not generation. The strongest maintenance number we could verify is CoordinateClosure's 68.8% → 98.4% acceptance under affected + protected replay. The "−15 pp in 30 rounds" claim is marked [I] above: it could not be traced to a primary source on 2026-12-07 and must not be quoted as evidence.

### 2.2 The spec budget (agentskills.io) [V]

- `name`: 1–64 chars, `a-z0-9-`, no `--`, **must match the directory name**.
- `description`: 1–1024 chars, must state *what* and *when*.
- Tier 1 catalog: name+description for every skill, **~100 tokens each**, loaded at session start.
- Tier 2 body: **<5,000 tokens / <500 lines** recommended.
- Tier 3: `references/`, `scripts/` loaded on demand; the spec states no depth, so "one level deep" is our convention [I].
- No maximum skill count in the spec [I]; absence of a stated cap is read as none. The real ceiling is arithmetic: 100 skills ≈ 5–10k catalog tokens before any work. Metadata-only selection accuracy **~43%** and "deleting never-correct skills raises it +13–24 pp" could not be traced to a primary source on 2026-12-07 [I]. Tool shortlists are better sourced: ~7 tools match the coverage of 50 (90.3% vs 90.8%, BFCL, 370 tools), and adaptive short lists reached 93.1% downstream selection against 87.1% for a static 5-tool list [V].

Source: agentskills.io/specification, accessed 2026-12-07; arXiv 2605.24660 (2026-05-23).

### 2.3 MCP lifecycle and attack surface [V]

- Registry is **preview** (confirmed in the modelcontextprotocol/registry README, 2025-10-24); "metadata only", "scanning delegated" and "not for direct host consumption" were not confirmed on 2026-12-07 [I].
- Versioning: **rejects version ranges** and `latest`, requires an exact version, MCPB hash verification, and `repository.id` anti-resurrection — the re-check could not load the spec page (transport error) [I].
- Documented attacks: **tool poisoning** and **confused deputy** have a 2025-04-09 primary writeup; **rug pull**, **tool shadowing** and session hijack via `tools/list_changed` were only in secondary 2026 blogs, so they are [I].
- Scanner theatre: 79.9% of marketplace pairs and 82.4% of malicious pairs appear in **only one** of four scanners [V] — arXiv 2611.36948 (2026-11-27).

### 2.4 Cost control [V]

- SICA bundles cost and wall-clock into the fitness function with a $10/problem cap and a 300 s timeout.
- Anthropic: agents use **~4×** chat tokens, multi-agent **~15×**.
- Code-execution-as-MCP cut tool definitions **150k → 2k tokens** (vendor claim).
- The strongest cadence evidence we could verify is CoordinateClosure's failure-driven replay (68.8% → 98.4%). The specific "30 rewrite rounds with no feedback lost 15 points" claim could not be traced to a primary source on 2026-12-07, so it stays [I]. Every measured win we could verify was triggered by a failure or a change → **event-driven beats clock-driven** [I].

### 2.5 Prior art already on this machine (Hermes v0.23.6)

Hermes ships a curator worth copying selectively. Read from source, not docs:

- **Two-stage split.** Stage 1 is deterministic aging (active → stale → archive), always runs, no LLM. Stage 2 is LLM consolidation, **off by default**. Creation lives in a *third* subsystem (background review), not the curator.
- **Archive, never delete.** Even LLM-driven deletes route to `.archive/` when the origin is background.
- **Provenance is a permission bit, declared not inferred** (`created_by: agent|learn|installed`).
- **Read-before-write** for background edits — the fork must load the exact bytes it patches.
- **Three-way reconciliation** of what the model claims it did vs its actual tool calls.
- **Fail-closed for the robot, fail-open for the human** when state is corrupt.
- Traps: dry-run is prompt-level, not a sandbox; dedupe is "prompt + text list" with no similarity check; the approval gate is bypassed by the generic write tool; **measured effect is not established** — it counts activity, not value.

---

## 3. Design principles (non-negotiable, each traceable)

1. **Belief must be compared to reality.** Never act on a capability record without verifying it loads in the current scope. *(§1 drift; §2.2 selector accuracy)*
2. **Deterministic before intelligent.** Anything computable without a model runs without one, always, for free. *(Hermes stage 1)*
3. **Author only from a run.** No skill text is written from the model's prior. Candidates require an executed trajectory, a failure, or an environment change. *(−15 pp finding)*
4. **Patch, never rewrite.** Structured incremental edits only; whole-file regeneration is context collapse. *(−95.6% tokens; ACE)*
5. **Admission is rare by default.** A new skill must beat an existing one on paired tasks, or it does not enter. Expect ~2/87. *(admission gate)*
6. **Protected behaviour is replayed before adoption.** Every skill edit runs a small regression set of things that already work. *(64/64 vs 56/64)*
7. **Archive, never delete; provenance declared, never inferred.** *(Hermes)*
8. **Small and focused beats large and exhaustive.** ≤3 modules per skill; prune never-correct entries aggressively. *(SkillsBench; +13–24 pp)*
9. **Event-driven, not clock-driven, with a hard budget.** Trigger on failure/change, cap spend per run. *(SICA; the failed cadence experiment)*
10. **Self-report is not evidence.** Reconcile every claim against tool calls, files, and exit codes.

---

## 4. Architecture

Four components, in dependency order. Components A and B are safe to ship first; C and D are gated behind them.

```
            ┌──────────────────────────────────────────────┐
  every     │  A. Reconciler  (deterministic, no LLM)      │
  turn ────►│  declared vs on-disk vs loadable → drift.json │
            └───────────────┬──────────────────────────────┘
                            │ truthful capability ledger
            ┌───────────────▼──────────────────────────────┐
  task end ►│  B. Signal capture (cheap, append-only)      │
            │  failures, env changes, techniques → inbox    │
            └───────────────┬──────────────────────────────┘
                            │ candidates (never auto-promoted)
            ┌───────────────▼──────────────────────────────┐
  gated     │  C. Authoring gate (LLM, opt-in, rare)       │
            │  read-before-write · patch · paired eval     │
            └───────────────┬──────────────────────────────┘
                            │ accepted diffs + evidence
            ┌───────────────▼──────────────────────────────┐
  audit     │  D. Ledger + report (append-only, replayable) │
            └──────────────────────────────────────────────┘
```

### A. Reconciler — deterministic, always on

**Job:** answer "what can this agent actually do right now?" and never lie.

Runs on the per-turn `session.hook("context")` — implemented as its own plugin, `plugins/capability-ledger.js`, deliberately separate from `factory.js` so the Factory state machine is untouched. Cost: a few `readdir` calls and one JSON read. No model.

Output — `.config/opencode/state/effective-capabilities.json`:

```json
{
  "computedAt": "2026-12-06T10:00:00Z",
  "scope": "global",
  "effective": ["Docker", "graphify", "searxng", "ui-ux-design", "offline-first-ui", "standards-gate", "tab-hygiene", "opencode", "report"],
  "drift": {
    "declaredButUnloadable": [
      { "id": "browse", "reason": "path-missing" },
      { "id": "blender-core", "reason": "project-scope:Repos/autonomous-producer" }
    ],
    "loadableButUndeclared": ["standards-gate", "tab-hygiene"]
  },
  "mcps": { "enabled": ["Browse", "SearXNG", "Graphify", "Docker"], "unreachable": [] }
}
```

Rules:
- **Never repairs silently.** Repair is an explicit `skill_store_reconcile` action. Silent repair would erase the audit trail of what the harness believed, which is the diagnostic we most need.
- A one-line warning is injected into context only when drift changed since last turn (hash compare), so it cannot become noise.
- MCP liveness is probed by the same pass (`searxng_health`-style cheap check) so "enabled but down" is visible. This is what would have caught the SearXNG crash.

### B. Signal capture — cheap, append-only

**Job:** record what happened, cheaply, so the expensive gate has real input.

Two sources:

1. **Chat Mode close-out (≤5 lines, only when something was learned).** If a non-trivial task produced a durable technique, an environment fact, or a tool failure, append one JSON line to `.config/opencode/curator/inbox.jsonl`:
   ```json
   {"at":"...","kind":"technique|failure|env-change","scope":"global|project:x","summary":"...","evidence":"path or command","task":"one line"}
   ```
   Nothing is written when nothing was learned. This is the whole Chat Mode cost.

2. **Factory Mode, at DONE.** The existing `session.execution.succeeded` loop already fires once when the run completes (`factory.js:1383–1387`, the `allAcPass` branch). At that point collect: the request, delegations (`delegations.json`), per-AC evidence, verify findings, and any tool failures from the run. Write `.opencode/factory/curator-candidates.json`, keyed by `state.executionID` so a reopened DONE (`goal_amend`) cannot double-count.

Neither source promotes anything. Promotion is C.

### C. Authoring gate — LLM, opt-in, rare

**Job:** turn a candidate into a skill edit *only* if it survives evidence.

Hard preconditions, all enforced in code, not prompt:

| Check | Enforced by | Reason |
|---|---|---|
| Candidate references an executed task (session id / command / exit code) | validator | principle 3 |
| Target skill already read this turn | read-before-write token from `skill_view` | Hermes' highest-value guard |
| Edit is a patch (`old_string`→`new_string`), not a rewrite | tool signature | principle 4 |
| Patched skill still parses; `name` matches dir; `description` ≤1024 and contains a trigger clause | schema check | §2.2 |
| Body ≤500 lines / ≤5k tokens; overflow pushed to `references/` | size check | §2.2 |
| Paired eval: ≥N tasks that fail without the change and pass with it, plus the protected set still passing | eval runner | principles 5–6 |
| New skill only if no existing skill is within scope-and-trigger overlap | cluster check on name prefix + description tokens | §2.2 sprawl |

When paired evidence is too thin (the common case), the gate's correct output is **"no change"** and a note in the report. The literature is explicit that most candidate improvements are noise (2.4/87 admitted).

Deletion never happens here. Too-stale and never-correct skills move to `skills/.archive/<name>/<timestamp>/`, reversible by one command.

### D. Ledger and report

**Job:** make every change auditable and reversible after the fact.

- `.config/opencode/curator/ledger.jsonl` — append-only: `{at, action, target, beforeSha, afterSha, evidence, gateResult}`. Content-addressed blobs alongside, so `before` is recoverable even after `after` is written.
- `.opencode/factory/curator-report.json` per run — what was considered, what was rejected and why, what changed. Written into the factory dir, which is exempt from `FACTORY_ROUTER_BLOCK`, so the orchestrator can write it legally in LOOP.
- `factory.log` gets one line per curator action, matching the existing audit style.

---

## 5. What is deliberately *not* built

Each of these is a tempting feature the evidence argues against:

| Not built | Why |
|---|---|
| Agent freely writes new skills from conversation | −15 pp; a skill without a run is a guess |
| Whole-file skill regeneration | context collapse; ACE exists to avoid it |
| Hourly cron self-maintenance | the only pure-cadence experiment lost 15 points; triggers must be failures/changes |
| Auto-add MCP servers from a registry | registry is preview, scanning delegated, rug-pull documented |
| Automatic store repair | destroys the drift audit trail |
| Embedding-based dedupe | Hermes' text-list approach is the cheaper prior art; embeddings go stale and add a dependency. Revisit only if measured duplicates appear |
| Auto-delete of anything | archive only, always |
| "Skills created" as a success metric | counts consolidation artifacts, not value |

---

## 6. Cost model

- **Per turn:** reconciler only — directory stats + one JSON read. Effectively free.
- **Per chat task:** zero or one inbox line. No extra model call.
- **Per factory run:** one curator evaluation at DONE, only when candidates exist. Capped by a token budget (target: ≤5% of run cost) and skipped entirely when the run had no failures and no new technique.
- **Watchdog:** the gate runs with a hard timeout, matching SICA's external-overseer pattern rather than trusting the model to stop.

Explicit multiplier to budget against: agents cost ~4× chat tokens; a curator that reads transcripts must be fed *digests*, not full history.

---

## 7. Implementation order

Each step is independently useful and independently verifiable.

| # | Step | AC (measurable) |
|---|---|---|
| 1 | Fix encoding defects in MCP servers | **DONE** — non-ASCII query round-trips under `PYTHONIOENCODING=cp437`; no `charmap`; cold start passes |
| 2 | Reconciler + `effective-capabilities.json` | **DONE** — `effective` 9, `declaredButUnloadable` 14, `loadableButUndeclared` 2 before repair; 9/0/0 after |
| 3 | Drift warning in context, hash-gated | **DONE** — one note when drift appears, silence on repeat, silence when clean |
| 4 | `skill_store_reconcile` explicit action | **DONE** — dry run reports only; apply disables a missing-path entry, registers a discovered skill, never deletes; backup + `curator/ledger.jsonl` line; live tool appeared in the catalog after save |
| 5 | Chat inbox append (manual trigger first) | **DONE (manual)** — two failure records and one technique record, nothing for trivial turns |
| 6 | Factory candidate collection at DONE | not built |
| 7 | Read-before-write + patch-only enforcement | not built |
| 8 | Paired-eval runner with a protected set | not built (no eval suite exists; see §8) |
| 9 | Ledger + rollback command | **PARTIAL** — `curator/ledger.jsonl` records reconcile before/after hashes; no content-addressed blobs or rollback command yet |
| 10 | MCP verification on change | not built |

Steps 1–5 are shipped (5 as a manual, agent-driven step). Step 6 is cheap. Steps 7–10 are where the gate earns its keep and where I would not proceed without a real failure corpus to calibrate against.

### Shipped 2026-12-06

| Artefact | Path | Evidence |
|---|---|---|
| Reconciler plugin | `plugins/capability-ledger.js` | fake-context harness: 9 effective / 14 unloadable / 2 undeclared before repair; 9 / 0 / 0 after |
| Drift detection | same | fault injection (`ghost-skill`) → exactly 1 note; repeat → 0; restore → 0 |
| Capability ledger | `state/effective-capabilities.json` | rebuilt when missing, never silently repaired |
| Fingerprint | `state/capabilities.hash` | suppresses repeat notices; a missing ledger still regenerates |
| Store repair | `factory/stores/skill-store.json` (+ `.bak-2026-12-06T12-25-37-795Z`) | `browse` removed (no SKILL.md exists), 13 `blender-*` scoped to their project, `standards-gate` + `tab-hygiene` registered |
| SearXNG fix | `mcp/searxng/server.py`, `searxng/core-config/settings.yml` | non-ASCII round-trip on `PYTHONIOENCODING=cp437`; cold start passes |
| Failure protocol | `skills/Quality/capability-failure-protocol/SKILL.md`, `agents/kraken.md`, `agents/{build,test,verify,research,criticize}.md`, `plugins/factory.js` (subagent policy) | main agent repairs; subagents return `CAPABILITY_FAILURE` and stop; degrade only at equal standard |
| Mechanical escalation | `plugins/capability-ledger.js` (`execute.after` + pending queue) | child failure → recorded to `curator/failures.jsonl` → parent is told on its next turn even if the child stayed silent |
| Signal inbox | `curator/inbox.jsonl` | two real entries from today (encoding, cold start), valid JSONL |
| Explicit reconcile | `plugins/factory.js` → `skill_store_reconcile`, `curator/ledger.jsonl` | probe: dry run reported `disable path-missing`; apply did it, registered a new global skill, then removed only the test entry; 23 entries / 10 enabled restored; every apply writes a backup and a ledger line |

### Proof under a real loader (2026-12-06)

Fake-context tests are not evidence that opencode loads the code. Verified separately:

| Claim | Method | Result |
|---|---|---|
| Plugin is registered | `opencode plugin list` | `capability-ledger  local` listed |
| Plugin executes on a real turn | deleted `state/*`, then `opencode run --standalone` | ledger regenerated, `10 / 10 / 0 / 0` |
| MCP fix works through the real client | fresh standalone agent call to `searxng_search` with `東京 天気予報` | returned `東京の天気予報 - ウェザーニュース`, no codec error |
| Failure escalation | fake-context harness with a child failure | 1 record, queued to parent, parent told next turn, no repeat |
| Plugins still parse | `node --check` on all three | OK |

`--standalone` starts a private server, so it loads configuration and plugins exactly as a restart would. That was the conservative assumption in December 2026; the current build also hot-applies plugin edits, verified twice: editing `capability-ledger.js` produced the new per-scope ledgers during a live session, and adding `skill_store_reconcile` to `factory.js` made the tool callable immediately after save, with no restart.

The old "inert until restart" note is withdrawn: it was true for the SearXNG server fix (a separate process) but false for plugins in this build.

**Deliberate limitation:** the reconciler cannot probe MCP liveness — the plugin API exposes no MCP client. It reports which servers are *enabled*, not which are *reachable*; reachability stays a tool-call check.

### Naming and bundles (2026-12-07)

Global capabilities are named with one capitalised word; project or temporary ones stay lowercase
and extended.

| Kind | Rule | Applied |
|---|---|---|
| MCP id (global) | one capitalised word | `Hermes` (was `hermes-remote`), `Browse`, `SearXNG`, `Graphify`, `Docker` |
| Skill display name (global) | one capitalised word | `StandardsGate`, `TabHygiene`, `UiUxDesign`, `OfflineFirstUi`, `CapabilityFailureProtocol` |
| Skill id | path-derived, unchanged | ids stay kebab-case: OpenCode resolves a skill by its exact id and documents lowercase kebab ids for portable skills, so renaming ids breaks every reference |
| Bundle | grouping directory, one capitalised word | `Research/` (searxng, graphify), `Quality/` (standards-gate, capability-failure-protocol), `Design/` (ui-ux-design, offline-first-ui), `Browser/` (tab-hygiene), `Infra/` (Docker) |

Bundles use OpenCode's grouping-directory form (`skills/<Bundle>/<id>/SKILL.md`); the group is
organisational and the id is unchanged. Store paths were updated in
`factory/stores/skill-store.json` (backup `.bak-20261207T021117`).

### Reconciler corrections (2026-12-07)

Moving skills into bundles exposed three defects, all fixed in `plugins/capability-ledger.js`:

| Defect | Fix | Evidence |
|---|---|---|
| Discovery read only `<root>/<id>/SKILL.md`, so grouping directories looked unloadable | recursive walk that stops at any directory containing `SKILL.md` (OpenCode's own rule), depth ≤ 6 | global scope `10 / 0 / 0`; `Repos/autonomous-producer` `34 / 0 / 0` |
| Project-owned skills were counted as harness drift | `loadableButUndeclared` now considers only ids discovered under the global root | project scope reports 0 undeclared despite 24 project skills |
| One ledger file was shared by every scope, so a project session overwrote the global report | per-scope ledger and hash (`effective-capabilities-<sha1>.json`) whenever a project dir is set | three distinct ledgers on disk; the global one stays `10 / 0 / 0` |

### Memory that can be corrected (2026-12-07)

`plugins/memory.js` adds `memory_save`, `memory_recall`, `memory_list`, `memory_edit`,
`memory_forget` and `memory_restore`. Design rule: **events are the truth, the
snapshot is a cache**. `memory/events.jsonl` is append-only; `memory/state.json`
is materialised and rebuilt from the log if it is missing. Nothing is deleted:
`forget` archives with a mandatory reason, `restore` brings it back, `edit`
requires a reason and increments `revisions`, keeping the previous text in the
event.

| Claim | Method | Result |
|---|---|---|
| Save is idempotent on exact text | two identical `memory_save` calls | second returned `duplicate:true` with the same id |
| Recall is lexical and cheap | `memory_recall("docker facade")` | both relevant items, no model call |
| Edit is auditable | `memory_edit` with reason | `revisions: 1`, before/after in the log |
| Forget is reversible | `forget` → `list --status archived` → `restore` | archived count 1, then `active` |
| Memories reach the model | this session's own system prompt | `KRAKEN MEMORY (persistent; …)` block with the active items, injected through `ctx.session.hook("context")` |

Injection is capped at 5200 characters with no item-count cap (`MAX_INJECT_CHARS` in `plugins/memory.js`), and orders pinned/`rule` items first, so
a long memory store cannot crowd out the task. The block names the tools that fix
a wrong memory, because a memory the agent cannot correct is a liability.

### Free-model availability protocol (2026-12-07)

Nothing here is a hand-written model list. `scripts/model-availability.py` reads
each provider's own catalog endpoint and keeps only models the provider prices at
zero:

| Source | Endpoint | Kept |
|---|---|---|
| OpenCode Console | `https://opencode.ai/inference/v1/models` | 12 free of 110, via `cost.text.input/output.price == 0` |
| OpenRouter | `https://openrouter.ai/api/v1/models` | 14 free of 464, via `pricing.prompt/completion == 0`, text-output only |
| TokenRouter | `https://api.tokenrouter.com/v1/models` | 2, key-scoped list (the endpoint only shows the account's own models) |

It writes `models/availability.json` (catalog + quota notes + diff),
`models/history.jsonl` (append-only diffs) and `docs/model-availability.md`.
`models/routing.json` is an editable policy with `default` / `fast` / `heavy` /
`vision` classes; the generator's ranking prior is documented in the script
(tool support, stable names over stealth/alpha aliases, context, provider order),
and the router refuses to use an id that is not in the current snapshot.

`plugins/models.js` exposes the protocol as tools: `model_availability_sync`,
`model_availability_list`, `model_router_plan`, `model_usage_record`,
`model_quota_status`, `model_provider_add`.

| Claim | Method | Result |
|---|---|---|
| Sync is real | `model_availability_list` | 28 free models / 3 providers; `updatedAt` matches the run |
| Router filters by need | `model_router_plan` with `tools:true`, `minContext:100000` | `opencode/deepseek-v4.1-flash-free`, `opencode/nemotron-3.5-lightning-free`, `openrouter/google/gemma-4-26b-a4b-it:free` |
| Usage is recorded per day | `model_usage_record` then `model_quota_status` | `requestsToday` 3, per-model rows, unknown limits reported as `null` |
| Key intake never echoes the key | `model_provider_add` with `apply:false` | response carried fingerprint + `REDACTED` snippet only; the probe key did not appear anywhere in the payload |

Quota claims stay honest: OpenCode publishes no shared daily free quota (free
chat models are client-gated; SubQ Savant has its own daily cap), OpenRouter
reports usage through `/api/v1/key`, TokenRouter's list is per-key. Unknown
limits are `null`, never guessed. `model_provider_add` stores the key in
`state/secrets/providers.json` with a restricted ACL, and marks the provider
`key-stored-unverified` until a real call succeeds.

Applying a provider never rewrites `opencode.jsonc`: the file carries comments,
and a JSON round-trip would delete them. The plugin inserts one `providers`
member by text, re-parses the stripped result before keeping it (on failure the
file is untouched and the caller gets the snippet), backs up the previous bytes,
and references the key as `{env:VAR}` rather than inlining it. The key itself
goes to the user environment with `setx`; because a running process keeps its
old environment, the response says a restart is required. Verified by a probe
that inserted and then restored the config bit-for-bit
(`sha256 e7740fe0d373`, 3092 bytes before and after).

Daily delivery: automation `Free model radar (daily 08:00)`
(`0 8 * * *`, Africa/Cairo) runs the updater with `--deliver`, which posts the
digest to the Hermes `kraken-feed` webhook — the channel path, not the DM.

**Media providers are a different axis.** DeepAI is wired in as an image/video
REST provider (`plugins/deepai.js`, `models/media-providers.json`), and that
public media API has no chat surface (`/api/chat` → `500 model not found`,
`/v1/chat/completions` → `404`). Chat lives on a different endpoint — the DeepAI
Code lane at `/deepai_code/chat/completions`, exposed as the `deepai-free`
provider by `scripts/sync-providers.py` — and the strongest chat models remain
web-app only. Evidence and prices: `docs/deepai.md`.

### One Docker MCP, two surfaces (2026-12-07)

The two Docker servers were complementary, not duplicates: the official Toolkit
gateway (docs/Hub/catalog) and a local Engine-API control plane shared no tool
names. Instead of dropping one, `mcp/docker/facade.mjs` merges both behind the
single id `Docker`: it starts each as a child, merges `tools/list`, and routes
each `tools/call` to the owner. A dead child degrades only its own tools.

| Claim | Method | Result |
|---|---|---|
| One server | `opencode mcp list` | `✓ Docker connected` — no `DockerEngine` entry |
| Both surfaces present | facade tools/list | 32 tools: 10 `docker_*` engine tools + 22 gateway tools |
| Calls route correctly | `docker_engine_health`, `fetch_docker_docs` | engine returned `ok:true` with pipe transport; docs returned the index |
| Nothing lost | parked store entry | `DockerDocs` (disabled) keeps the original gateway command so it can be re-adopted |

The gateway's tool schemas are unchanged, so every documented call still works;
`docs` and `skills/Infra/Docker/**` were rewritten to describe one server with
two surfaces.

### B — chat signal capture, as shipped

No machinery: one append when a task teaches something durable, nothing otherwise. Format and exact command are in §4.B. Keeping it agent-driven means it costs no extra model call and cannot write itself in a loop.

---

## 8. Open questions (honest)

1. **Protected set has no source yet.** There is no eval suite on this machine. Step 8 needs ~20 real queries per domain; until then the gate can demand evidence but cannot verify it.
2. **Paired evidence may be unaffordable** for a single-user install. The admission-gate paper admitted 2.4/87 *with* a budget. The honest fallback is "propose, don't adopt" — which is the current Chat Mode behavior, and may be the correct final state.
3. **Selector accuracy is ~43% regardless of maintenance.** Pruning helps, but a 43% router is the binding constraint on how many skills are worth carrying. Keeping the catalog under ~15 global skills is probably the real design rule here, not a tuning parameter.
4. **Hermes already implements most of this**, and it runs on the same machine. A legitimate alternative to building is to point the harness at Hermes' curator and only build the reconciler. Not chosen here because Hermes' curator is coupled to its own skill store, but it should be re-evaluated before step 7.
5. **The evidence base is arXiv-heavy.** The SOTA pass ran while SearXNG was broken and used the arXiv API as its search engine, so vendor and practitioner writing is under-sampled. Re-run §2 once search has been healthy for a while before treating the bar as final.


---

## 9. Update 2026-12-07: three free providers and one live router

The model surface grew from "a catalog of what is free somewhere" to "what this
machine can actually call", and the difference was measured, not assumed.

| Surface | Wiring | Verified |
|---|---|---|
| `freepi` (9 free models) | direct `/v1`, JWT from the free-pi CLI sign-in | `opencode run -m freepi/deepseek-v4.1-flash` -> PONG; `/me/stats` reports $0.30/day cap, 1 concurrent request |
| `deepai-free` (11 zero-theos models) | DeepAI Code lane `/deepai_code`, `Api-Key` + lane header | `opencode run -m deepai-free/glm-5.3-flash` -> PONG |
| `freellmapi` (326 upstream, local router) | desktop app on 127.0.0.1:31416, unified key | `opencode run -m freellmapi/auto:smart` -> ROUTED; `x-routed-via` names the upstream |

Two design decisions came out of building this:

1. **Keys are literals, because V2 will not template them.** `${env:VAR}` does not
   resolve in provider settings or headers (measured with an echo server). So
   `scripts/sync-providers.py` is the only writer of those provider blocks: it
   renders them from the ACL-restricted secret store, backs up, and validates
   JSON. Hand-editing a generated block is now a bug.
2. **A router inside a router is a fallback, not a default.** FreeLLMAPI already
   fails over between dozens of providers, so it sits late in every policy class;
   `router_choose` still prefers a direct provider, and reaches for `auto:smart`
   when the direct ones are saturated or absent.

`plugins/router.js` (`kraken-router`) injects live status into every session in
both modes and exposes `router_health`, `router_choose`, `router_chat` and
`router_limits`. Unknown limits stay `null`; the plugin never invents a number.

Named agents let the same models take whole tasks natively, no MCP or plugin in
the path: `free-fast`, `free-coder`, `free-reason`, `free-long`, `free-router`.

Full contract and the honest negatives (Junie not wired, DeepAI media still
Pro-gated): `docs/free-providers.md`.

### 9.1 Media, and the honest limit

Media did not stay a separate concern: FreeLLMAPI routes image, video, speech,
transcription, embeddings and web search over the same unified key, so the
harness treats it as one more capability of the gateway rather than three
unrelated integrations. Verified live on this install: image (`sana`, 768x768
JPEG), speech (WAV), transcription of that same WAV back to its exact sentence,
3072-dim embeddings, and web search. Video is the exception: every video
provider in this build requires a key that is not configured yet, so the honest
state is "endpoint present, blocked on a key" rather than "video works".

That distinction is now recorded twice ? in `state/freellmapi-media.json` and in
the daily digest ? because a capability that silently degrades into a 502 is
worse than one that reports itself as blocked.

### 10. Memory: two layers, one model

Kraken's memory now follows the Hermes agent's design instead of a flat list of
notes. There are two stores - `memory` (your notes: environment, conventions,
tool quirks, lessons) and `user` (who the user is: name, role, preferences,
style). Each store is a bounded list of entries: per-store write budgets are 2200 characters for `memory` and 1375 for `user`, one entry is capped at 2000 characters, and the injected block at 5200 characters (`STORES`, `MAX_ENTRY_CHARS`, `MAX_INJECT_CHARS` in `plugins/memory.js`); it is
injected into every turn, so entries must stay short and high-signal.
Procedures belong in a skill, not in memory.

The interface is the Hermes `memory` tool: one call, an `operations` array of
`add` / `patch` / `remove`, applied atomically with the budget checked on the
FINAL state. That is what makes consolidation possible - one call can remove
stale entries and add the new one, even when the add alone would overflow.
`patch` and `remove` address an entry by `old_text`, which must occur exactly
once in exactly one entry. `remove` archives rather than destroys, so every
change is reversible from the append-only event log; `memory_edit` and
`memory_forget` remain for structured fixes with an audit reason.

Scoping is the part the Hermes model does not have, and the part that matters
here: **Factory Mode memories stay with the project** at
`<project>/.opencode/factory/memory`, while **normal chat goes global** at
`~/.config/opencode/memory`. A Factory session still READS global memory (shown
as a labelled GLOBAL block) so standing conventions stay available, but every
write lands in the project it is building. The resolution is explicit, not
guessed from `process.cwd()` (which is shared by every session): the factory
plugin records a session -> project binding in
`factory/session-scopes.json`, and the memory plugin validates it against the
project's `state.json` before using it. A subagent inherits its parent's scope.

### 11. Transcription

`scripts/transcribe.py` is the repeatable path from any media file to text:
local `openai-whisper` (the `base` model is cached) with a real `ffmpeg.exe`
found on this box, writing `<name>.txt` and `<name>.json` with segments. The
FreeLLMAPI `/v1/audio/transcriptions` endpoint is the fallback engine and chunks
audio under its 25 MB limit.

The defect worth remembering: imageio-ffmpeg ships a version-named binary
(`ffmpeg-win-x86_64-v9.0.2.exe`), and Windows PATH lookup cannot find it as
`ffmpeg`. whisper shells out to a bare `ffmpeg`, so the helper prefers a real
`ffmpeg.exe` (WinGet or Hermes) and only falls back to a renamed shim.

### 12. Audit findings (2026-12-07): the project binding is not the cwd

Running Kraken as a real top-level session (`opencode run`, not a subagent)
exposed a defect no unit test had: a Factory session started from `~` resolved
its project to its **cwd**. `resolveSessionDir` preferred
`session.directory` and overwrote the binding written at `factory_start`, so
every factory lookup pointed at `{{HOME}}\.opencode\factory` - a path
that does not exist. Consequences: the delegation ledger never recorded the two
real build subagents, and `ac_set_status` refused every `PASS` with
`DELEGATION_REQUIRED` even though the work really happened.

Two fixes, both in `plugins/factory.js`:

- `resolveSessionDir` now reads the on-disk binding
  (`factory/session-scopes.json`) **first**, validates it against the project's
  `state.json`, and only falls back to the session directory. The binding
  survives plugin reloads, which an in-memory map never did.
- `ac_set_status` no longer depends solely on the `execute.after` hook. When the
  ledger is empty it derives build/test/verify runs from the session's own
  history (`ctx.session.context`) and backfills `delegations.json`, deduplicated.
  An unrecorded-but-real delegation can no longer become a false refusal.

Also learned: `opencode run` does not expand slash commands, so scripted Factory
runs must enter through the `factory_start` tool; and a normal-mode session that
did the whole job itself (12 shell calls, no delegation, no memory write)
confirmed that the delegation ladder and memory close-out have to be written
into the agent spec, not assumed.

### 13. The live guard: measured, not requested

The first audit proved that a written rule is not a behaviour. A normal-mode
Kraken session did twelve shell calls itself, delegated nothing and wrote no
memory, while its system prompt asked for both. So delegation and memory are now
*measured per task* and the measurement is injected back into the context
(`plugins/live-guard.js`, id `kraken-live-guard`).

A task epoch starts on each admitted user prompt. Every completed tool call
increments the epoch: calls, heavy calls (`shell`/`write`/`edit`/`patch`),
delegations (a completed `subagent` call, with the agent name), memory writes
(`memory` and the structured `memory_*` tools), and capability failures (an
MCP/browse/search/skill tool that errored, cleared when the same tool later
succeeds).

From three calls onward the turn carries a compact state line, and two
directives appear only when they are true:

- `DELEGATION DEBT` at 5+ heavy calls with zero delegations, naming the lanes
  (`free-fast`, `free-coder`, `free-long`, `free-reason`).
- `MEMORY CLOSE-OUT PENDING` at 8+ calls with no memory write, naming the store
  the session should write to (global in chat, project store in Factory).
- `CAPABILITY FAILURE UNRESOLVED` while a failed capability tool has not
  succeeded again, so an outage cannot be silently absorbed.

Enforcement uses the same numbers as named constants: `DELEGATION_BLOCK_AT` (6 heavy calls) opens the gate, `DELEGATION_BLOCK_MAX` (3 refusals) releases it, and `DELEGATION_SHARE_MIN` (25%) is the pinned-child share floor.

Child sessions are skipped: a subagent must not be told it owes delegation for
work its parent already routed. State lives in `state/live/<session>.json`, one
small object per session, rewritten on completion and read once per turn, so the
guard is deterministic and costs no model call.

### 14. Correction: the CLI does NOT exit with children in flight

An earlier version of this section claimed `opencode run` exits mid-task when it
ends a turn with `step_finish reason=background_wait`. **That was wrong.** The
evidence for the claim was a process scan that filtered `node.exe`; the OpenCode
CLI binary is `opencode.exe`, so a perfectly healthy run was invisible to the
check and got declared dead.

What actually happened: process 25384
(`opencode.exe run --title "AUDIT factory-mode Kraken: 3D snake (rerun)"`) was
alive and idle the whole time, waiting on three background children. The session
looked stalled only because the children were still working and no AC had been
set yet. When the children finished, it continued on its own and produced a
complete, evidence-backed result (6/6 ACs PASS) with no resume needed.

Two real lessons, both about measurement rather than the model:

- **Count the right process.** `Get-Process` filtered to `node.exe` misses
  `opencode.exe`. Any "is it still running" check must match the CLI binary.
- **Do not resume a live session.** Every `run` client attached to a session
  receives that session's events. Resuming a session that is already running
  produces duplicate clients writing the same events into different log files,
  which reads like corruption and invites a wrong diagnosis. Check for a live
  `opencode.exe run --session <id>` first.

`scripts/durable-run.py` is kept, but as a **safety wrapper, not a fix**: it is
for unattended runs where nobody can notice an idle turn, and it detects a round
that adds no events. It is not evidence that the CLI is broken.

### 15. Delegation only counts if it lands on a pinned model

The gate proved *that* a subagent ran, never *which model* it ran. That is the
difference between routing and theatre. Measured against `session_v2.model` in
`opencode.db`, the history was unambiguous:

| agent | child sessions | model actually used |
| --- | --- | --- |
| build | 91 | tokenrouter (the parent's model) |
| verify | 17 | tokenrouter |
| explore | 11 | tokenrouter |
| general | 9 | tokenrouter |
| test | 5 | tokenrouter |
| research | 4 | tokenrouter |
| criticize | 3 | tokenrouter |
| free-coder / free-fast / free-reason / free-router | - | freepi / deepai-free / freellmapi (pinned) |

So the only genuinely cheap lanes were the `free-*` ones; every Factory role was
running on the parent's quota. Two changes:

- `build`/`test` -> `freepi/deepseek-v4.1-flash`, `verify`/`research` ->
  `freepi/particle`, `criticize` -> `deepai-free/claude-haiku-5-5`, pinned in the
  agent frontmatter. Verified after the change: a `build` child ran on
  `{freepi, deepseek-v4.1-flash}`, a `verify` child on `{freepi, particle}`.
- `live-guard` accepts only pinned lanes as discharging DELEGATION_REQUIRED.
  `general` and `explore` are built-ins that inherit the parent's model; using
  them now produces an `UNSELECTED LANE` directive and the gate stays shut.

A second hole surfaced at the same time: `ac_set_status` only checked delegation
`if (state.phase === "LOOP")`. Calling `factory_stop` first and setting ACs
afterwards skipped the requirement completely - which is how the snake3d run
reached 6/6 PASS with zero `build`/`test`/`verify` entries. The check now also
applies outside LOOP: a PASS requires that an implementation subagent ran at
some point, whether or not the run was still looping when the AC was recorded.

How to verify any of this rather than trust a report:

    py -3 - <<'PY'
    import sqlite3
    con = sqlite3.connect(r"file:{{HOME}}/.local/share/opencode/opencode.db?mode=ro", uri=True)
    for row in con.execute("select agent, model, count(*) from session_v2 where parent_id is not null group by 1,2"):
        print(row)
    PY

### 16. Plugin naming is provider-level

Global plugins carry `kraken-<system>`, where `<system>` is the provider or
subsystem they wrap — not one modality of it. `plugins/freellmapi.js` was
`kraken-freellmapi-media` and is now `kraken-freellmapi`: the same plugin reports
chat-model readiness, serves media/search/embedding tools, and is the visible
half of the `freellmapi` provider in `opencode.jsonc`. `kraken-deepai` already
followed the rule (media API plus the DeepAI Code lane). The rule exists because
a name that says "media" hides the fact that the provider also serves LLMs, and
that misdescription is what started this correction.
