---
name: TabHygiene
description: Keep browser work clean when using the Browse MCP: open only the tabs a task needs, capture evidence, close every tab you opened, and sweep excessive or stale tabs before finishing.
---

# Tab hygiene (browse MCP)

The `Browse` MCP controls the user's real Chrome-family browser through the
browse extension. Tabs are the handle: every tool takes a `tab` id. This skill
is about keeping tab usage small and clean. The MCP's own instructions cover
the driving tools (`status`, `tabs`, `navigate`, `snapshot`, `click`, `fill`,
`press`, `screenshot`, `wait_for`, `eval`, `handoff`, and the rest).

## One loop

1. `status` once per task; if no browser is connected, give the user its
   `nextStep` and wait instead of retrying.
2. `tabs` with `action: "list"` to see what is already open.
3. Open work under a **named group** so the whole set can be closed later:
   `tabs` `{ action: "new", url, group: "<task>", allowedOrigins: [...] }`.
   Pass the returned `tab` id to every later call.
4. Inspect with `snapshot`; act with the narrowest stable control; verify with a
   fresh read (`snapshot`, `screenshot`, or the current URL).
5. Capture evidence before closing: a screenshot, a snapshot, or the exact
   text/URL you need.
6. Close what you opened. This is part of the task, not optional.

## The rules

**Budget:** keep at most **3-5 tabs** open for a task. Close a tab as soon as you
have its evidence. Never leave work tabs open "for later".

**Close your tabs** with the `tabs` tool:

- one tab: `{ "action": "close", "tab": <id> }`
- several: `{ "action": "close", "tabs": [<id>, <id>] }`
- a whole group: `{ "action": "close", "group": "<task>" }`
- stale sweep: `{ "action": "close", "group": "<task>", "idleMinutes": 10 }`

**Excessive tabs:** if `tabs list` shows more than ~8 tabs in your group, or
several stale tabs from earlier runs, stop and sweep them. Close every tab in
your group you no longer need, keeping at most the active one or two. If you
opened tabs without a group, close them by id. Report how many you closed.

**Never close** tabs you did not open, tabs the user lent you (closing returns
them to the user), or the user's own tabs. Do not take them unless the user asks.

**On failure or abort**, still close the tabs you opened before reporting.

## Rules for acting

- Prefer `snapshot` + refs over guessed CSS selectors.
- A click that returned is not proof of success; verify with a fresh page read.
- Only a person can do login, 2FA, passkey, captcha, or payment. Call `handoff`
  with the `tab` and what the user should do, then wait. Never solve a captcha or
  retry-loop a blocked site.
- Do not use `keepOpen` unless the user needs the tab to persist.
