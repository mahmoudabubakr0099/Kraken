---
name: CapabilityFailureProtocol
description: What to do when an MCP server, tool, or skill fails mid-task. Main agent repairs; subagents stop and escalate with evidence; degrade only when the substitute reaches the same standard. Use whenever a tool errors, a skill will not load, or a capability returns wrong or empty results.
---

# Capability Failure Protocol

A capability failure is not a task failure. It is a fact to report, and who reports it depends on who is running.

## 1. What counts

- An MCP tool returns an error, times out, or is not connected.
- A skill referenced by the task is missing, will not load, or its instructions contradict observed behaviour.
- A capability returns results that are structurally wrong (empty when data exists, stale, encoding-mangled, silently filtered).

Wrong-and-confident counts. A tool that claims success and returns unusable output is a failure, not a success.

## 2. Who does what

| Runner | Action |
|---|---|
| **Main agent** (Kraken) | Diagnose, repair within a time-box, verify, then continue or degrade. |
| **Subagent** (build / test / verify / research / criticize / explore / general) | **Stop.** Do not repair, do not reconfigure, do not improvise a workaround that lowers quality. Return the block below and end. |

A subagent that "just works around it" hides the defect from the only agent allowed to fix it. That is the failure mode this protocol exists to prevent.

## 3. The escalation block (subagents return exactly this)

```
CAPABILITY_FAILURE
capability: <mcp:server/tool | skill:<id> | tool:<name>>
error: <verbatim message, first line>
evidence: <exact command or call that reproduces it>
impact: <which task or acceptance criterion this blocks>
workaround: <an alternative that reaches the SAME standard, or "none">
```

`workaround: none` is a complete, acceptable answer. Do not invent one.

## 4. Main-agent repair ladder

Time-box: one attempt per distinct cause, at most three, then decide. Never retry a blocked service in a loop.

1. **Reproduce once.** Same call, capture the exact error and the exit status.
2. **Classify the cause** before touching anything:
   - *service down* → container/daemon/process not running
   - *configuration wrong* → path, URL, encoding, permissions, version
   - *missing capability* → not installed, not enabled, not adopted
   - *genuinely broken* → upstream bug, incompatible interface
3. **Fix the smallest real cause.** Reconfigure, restart, reinstall, or correct the client. One change at a time, so the next observation is attributable.
4. **Verify with a smoke call**, not by assuming. The fix counts only when a real call succeeds and returns usable output.
5. **Record it**: what failed, what was changed, what proved it fixed. Append to `.config/opencode/curator/inbox.jsonl` with `kind: "failure"` so the harness learns.

## 5. The equivalence rule

Before continuing without a capability, answer one question:

> Does the substitute let the deliverable meet the same bar it would have met with the capability?

- **Yes** → proceed, name the substitution in the final report, and keep going. Speed is not a reason to accept a lower bar.
- **No** → do not proceed silently. Either acquire a real replacement, or stop and tell the user what is missing and what it costs.

"Same bar" is defined by the `standards-gate` skill for that task type. A worse screenshot tool, a weaker search source, or an untested substitute is not a fallback — it is a gap wearing a fallback's clothes.

## 6. In Factory Mode

- A subagent's `CAPABILITY_FAILURE` is a blocking input, not noise. Handle it before continuing the AC.
- Repair work is itself a change: delegate implementation to `build` (the owner session cannot write product files in LOOP), then have `test`/`verify` confirm the capability works.
- If the capability is unavailable and the AC cannot pass without it, mark that AC `BLOCKED` with the failure block as evidence. Do not mark it PASS, and do not rewrite the AC to fit the degraded result.

## 7. Anti-patterns

| Don't | Why |
|---|---|
| Retry the same broken call three times unchanged | burns budget, no new information |
| Silently swap in a weaker tool | produces a result that looks done and is not |
| Let a subagent edit config to "make it work" | untracked mutation, often wrong, always unverified |
| Mark an AC PASS with a degraded capability | corrupts the only signal the loop has |
| Report "fixed" without a smoke call | the original defect was exactly that assumption |
