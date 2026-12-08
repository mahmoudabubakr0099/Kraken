// style-adhd.js — always-on output style for an ADHD reader.
//
// The ADHD skill is on-demand: the model may or may not load it. This plugin
// is not: it appends the style rules to the system prompt of every session,
// parent or child, so the format survives even when nobody asks for it.
// Opt out per session with KRAKEN_STYLE=off.
const STYLE = [
  "OUTPUT STYLE (always): the reader has ADHD.",
  "- First line = the answer, <=20 words. Never lead with process.",
  "- <=7 lines before any detail; <=15 lines total unless depth is requested.",
  "- Longer than that: write a file, then a 3-line digest + the path. Never a wall of chat.",
  "- Reports and readings use the same shape: verdict first, then Done / Left / Blocked / Next.",
  "- Bullets: one idea, <=12 words, verb first. No nested bullets.",
  "- No restating the request, no 'I checked X then Y', no preamble.",
  "- Numbers carry units; never 'several' or 'a lot'.",
  "- One bold per message. At most one question, options on one line, recommended first.",
].join("\n")

const MARK = "OUTPUT STYLE (always): the reader has ADHD."

import fs from "node:fs"
import os from "node:os"
import path from "node:path"

// Proof of injection: a trace file, so "it is applied" is observable and not a
// claim. Capped at 256 KB; one line per model call that carried the style.
function trace(sid) {
  try {
    const dir = path.join(process.env.OPENCODE_CONFIG_DIR || path.join(os.homedir(), ".config", "opencode"), "state")
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, "style-injections.jsonl")
    const size = fs.existsSync(file) ? fs.statSync(file).size : 0
    if (size < 256 * 1024) fs.appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), sessionID: sid }) + "\n")
  } catch {}
}

export default {
  id: "adhd-style",
  async setup(ctx) {
    try {
      await ctx.session.hook("context", async (event) => {
        try {
          if (String(process.env.KRAKEN_STYLE || "").toLowerCase() === "off") return
          if (!Array.isArray(event?.system)) return
          const already = event.system.some(
            (p) => typeof p?.text === "string" && p.text.includes(MARK),
          )
          if (already) return
          event.system.push({ type: "text", text: STYLE })
          trace(event?.sessionID)
        } catch {}
      })
    } catch {}
  },
}
