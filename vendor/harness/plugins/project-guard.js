import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const STRONG_SIGNALS = [
  ".git",
  "package.json",
  "pyproject.toml",
  "Cargo.toml",
  "go.mod",
  "pom.xml",
  "pubspec.yaml",
  "build.gradle",
  "build.gradle.kts",
  "composer.json",
  "Gemfile",
  "requirements.txt",
  "setup.py",
  "CMakeLists.txt",
  "Makefile",
]

const approvedSessions = new Set()
const approvedDirs = new Set()

function norm(p) {
  return path.resolve(p || process.cwd())
}

function isDriveRoot(p) {
  const r = path.parse(p).root
  return norm(p) === norm(r)
}

function isForbidden(p) {
  const n = norm(p)
  const home = norm(os.homedir())
  const forbidden = new Set([
    home,
    norm(path.join(home, "Desktop")),
    norm(path.join(home, "Downloads")),
    norm("/"),
  ])
  if (forbidden.has(n)) return "forbidden-root-or-home"
  if (isDriveRoot(n)) return "drive-root"
  return null
}

function hasStrongSignal(p) {
  const n = norm(p)
  for (const s of STRONG_SIGNALS) {
    if (fs.existsSync(path.join(n, s))) return s
  }
  return null
}

export function evaluateProjectGuard(inputPath) {
  const n = norm(inputPath)
  const forbidden = isForbidden(n)
  if (forbidden) {
    return { status: "UNSURE", path: n, reason: forbidden, strongSignal: null }
  }
  const signal = hasStrongSignal(n)
  if (signal) {
    return { status: "REAL_PROJECT", path: n, reason: "strong-signal:" + signal, strongSignal: signal }
  }
  return { status: "UNSURE", path: n, reason: "no-strong-project-signal", strongSignal: null }
}

function isOpencodeCreate(tool, input) {
  const name = String(tool || "")
  if (!["edit", "write", "patch"].includes(name)) return false
  const p = input?.path || input?.filePath || input?.file || ""
  if (!p) return false
  const n = norm(String(p))
  return n.includes(`${path.sep}.opencode${path.sep}`) || n.endsWith(`${path.sep}.opencode`)
}

function hasApprovalForPath(targetPath) {
  const n = norm(targetPath)
  for (const d of approvedDirs) {
    if (n === d || n.startsWith(d + path.sep)) return true
  }
  return false
}

export default {
  id: "kraken-project-guard",
  async setup(ctx) {
    await ctx.tool.transform((editor) => {
      editor.add({
        name: "project_guard",
        description: "Check whether a directory is a real project before creating .opencode artifacts. Returns REAL_PROJECT or UNSURE.",
        input: {
          type: "object",
          properties: {
            path: { type: "string", description: "Directory to check. Defaults to current working directory." },
            dir: { type: "string", description: "Alias for path." },
            directory: { type: "string", description: "Alias for path." },
            workdir: { type: "string", description: "Alias for path." },
          },
          additionalProperties: false,
        },
        options: { codemode: true },
        execute: async (input, context) => {
          const requested = input?.path || input?.dir || input?.directory || input?.workdir
          const target = norm(requested || context?.worktree || process.cwd())
          const result = evaluateProjectGuard(target)
          if (result.status === "REAL_PROJECT") {
            if (context?.sessionID) approvedSessions.add(context.sessionID)
            approvedDirs.add(result.path)
          }
          return { content: JSON.stringify(result) }
        },
      })
    })

    await ctx.tool.hook("execute.before", (event) => {
      try {
        if (!isOpencodeCreate(event.tool, event.input)) return
        const p = norm(String(event.input?.path || event.input?.filePath || event.input?.file || ""))
        if (hasApprovalForPath(p)) return
        const dir = p.includes(`${path.sep}.opencode${path.sep}`)
          ? p.split(`${path.sep}.opencode${path.sep}`)[0]
          : path.dirname(p)
        const evalDir = evaluateProjectGuard(dir)
        if (evalDir.status === "REAL_PROJECT") {
          approvedDirs.add(evalDir.path)
          return
        }
        throw new Error(`PROJECT_GUARD_BLOCKED: refusing to create .opencode artifacts before project_guard returns REAL_PROJECT for ${dir}. Guard=${evalDir.status} reason=${evalDir.reason}`)
      } catch (e) {
        if (String(e?.message || e).includes("PROJECT_GUARD_BLOCKED")) throw e
        if (isOpencodeCreate(event.tool, event.input)) {
          throw new Error(`PROJECT_GUARD_BLOCKED: unexpected guard error: ${String(e?.message || e)}`)
        }
      }
    })
  },
}
