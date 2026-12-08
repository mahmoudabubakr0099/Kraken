---
name: StandardsGate
description: Decide what "modern standard" means for a task before producing anything, check whether the installed skills/MCPs can reach it, and close capability gaps instead of shipping AI slop. Use on every non-trivial task, and as the rubric for research/build/verify subagents.
---

# Standards Gate

Producing output is the last step, not the first. For every task: **classify → define the bar → check capability → close gaps → build → verify against the bar.**

## 1. Classify

| Class | Examples | Gate |
| --- | --- | --- |
| Trivial | typo, one-liner, config value, delete file, status query | none — just do it |
| Artifact | UI/page/dashboard, copy/docs, API endpoint, schema/migration, data model, tests, agent/skill design, automation | full gate |

If unsure, treat it as an artifact. Cost of the gate is a minute; cost of slop is a rewrite.

## 2. Define the bar (per dimension that applies)

State the bar in one line each, then hold the work to it.

- **UI/UX & accessibility** — clear hierarchy, deliberate spacing/density, accessible contrast (WCAG AA 4.5:1 text), keyboard reachable, visible focus, real empty/loading/error states, responsive at 360/768/1440, no dead links or placeholder routes.
- **Anti-AI-slop (content)** — no filler prose, no restating the prompt, no "In today's fast-paced world", no meaningless section headings, no hedging padding, no invented facts. Every sentence carries information.
- **Backend/API** — correct status codes, validated input at the boundary, pagination on list endpoints, idempotency where retries happen, explicit error shape, no leaking internals, no unbounded queries or N+1.
- **Data structures** — normalized where it prevents drift, denormalized only with a stated reason, indexed for the query patterns that exist, migrations reversible, constraints enforced in the DB not only in app code, timestamps and soft-delete policy explicit.
- **Security** — secrets out of source, least privilege, no user input to shell/SQL without parameterization, authz checked server-side, rate limits on auth paths.
- **Performance** — measured, not assumed: state the budget (LCP < 2.5s, p95 latency, payload size) and the evidence.
- **Testing** — tests assert behavior that could break, not implementation details; no tests that pass trivially; include the failure path.

## 3. Check capability before building

Inventory what you can actually reach:

1. Installed skills (`skills/` directory and the skill store).
2. Available MCPs (connected servers plus the store catalog).
3. Models available and their strengths.
4. Tools in this session.

Compare against the bar. For every dimension, answer: *can I meet this bar with what I have?* If no, that is a **gap**, and gaps are named explicitly — never papered over.

## 4. Close gaps

Order of preference:

1. **Load** an installed skill that covers the dimension.
2. **Search** the store/catalog: `skill_store_list`, `mcp_store_list`.
3. **Adopt/add**: `skill_adopt`, `skill_store_add`, `mcp_adopt`, `mcp_store_add`, then `skill_store_enable` / enable the MCP.
4. **Research** the current practice with the SearXNG skill + `webfetch`, citing sources, when no packaged capability exists.
5. **Record the accepted gap** and say what it costs the result — never pretend the gap does not exist.

In Factory Mode, step 3 is a delegated subagent task, and `.opencode/factory/standards.md` records the gap list with the AC each gap blocks.

## 5. Verify against the bar

Before calling anything done:

- Re-read the bar statement and check each line.
- Hunt AI-slop actively: filler sentences, grey-box UI, decorative motion, duplicated abstractions, placeholder data, unvalidated input, tests that cannot fail.
- A found slop pattern is a **FAIL**, not a nitpick to mention in passing.

## Anti-slop quick checklist

- [ ] Every paragraph/section earns its place (no "introduction" that repeats the title).
- [ ] No lorem ipsum, no `TODO` left as the implementation, no fake sample data presented as real.
- [ ] Colors/spacing/type come from a scale or tokens, not one-off values.
- [ ] Motion has a purpose (state change, orientation), not decoration.
- [ ] Inputs validated; errors handled; loading and empty states designed.
- [ ] Queries bounded; lists paginated; no unbounded `SELECT *` into memory.
- [ ] Names say what things are; no `utils2`, no duplicate helpers.
- [ ] Claims about "best practice" have a source or a measured result.
