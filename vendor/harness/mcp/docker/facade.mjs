#!/usr/bin/env node
/**
 * Docker MCP facade (local, stdio).
 *
 * One MCP server id for two complementary surfaces:
 *   - the official Docker MCP Toolkit gateway (`docker mcp gateway run`) for
 *     Docker docs and Docker Hub;
 *   - the local DockerEngine server (`mcp/docker-engine`) for Engine API
 *     control: containers, Compose projects, disk, kind/kubectl.
 *
 * It is a transparent aggregator: tools keep their original names (the two
 * surfaces do not collide), `tools/call` is routed to the owning child, and a
 * dead child degrades only its own tools. Protocol JSON-RPC 2.0, one message
 * per line; stdout carries protocol only, diagnostics go to stderr.
 *
 * Zero dependencies: Node >= 20 stdlib only.
 */
import { spawn } from "node:child_process"
import path from "node:path"
import { fileURLToPath } from "node:url"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ENGINE_SCRIPT = path.join(HERE, "..", "docker-engine", "server.mjs")
const GATEWAY_CMD = "docker"
const GATEWAY_ARGS = ["mcp", "gateway", "run", "--profile", "opencode"]
const CALL_TIMEOUT_MS = 180_000

function log(...parts) {
  process.stderr.write(`[docker-facade] ${parts.join(" ")}\n`)
}

class Peer {
  constructor(name, command, args) {
    this.name = name
    this.command = command
    this.args = args
    this.child = null
    this.buffer = ""
    this.seq = 0
    this.pending = new Map()
    this.alive = false
    this.tools = []
    this.error = null
  }

  start() {
    this.child = spawn(this.command, this.args, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    })
    this.child.stdout.setEncoding("utf8")
    this.child.stderr.setEncoding("utf8")
    this.child.stdout.on("data", (chunk) => this.onData(chunk))
    this.child.stderr.on("data", (chunk) => {
      const text = String(chunk).trim()
      if (text) process.stderr.write(`[${this.name}] ${text}\n`)
    })
    this.child.on("error", (err) => {
      this.error = String(err?.message || err)
      this.alive = false
      log(`${this.name} spawn failed: ${this.error}`)
    })
    this.child.on("exit", (code, signal) => {
      this.alive = false
      this.error = this.error || `exited code=${code} signal=${signal || "none"}`
      for (const { reject, timer } of this.pending.values()) {
        clearTimeout(timer)
        reject(new Error(`${this.name} exited`))
      }
      this.pending.clear()
      log(`${this.name} exited: ${this.error}`)
    })
    this.alive = true
  }

  onData(chunk) {
    this.buffer += chunk
    let idx
    while ((idx = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, idx).trim()
      this.buffer = this.buffer.slice(idx + 1)
      if (!line) continue
      let msg
      try {
        msg = JSON.parse(line)
      } catch {
        log(`${this.name} non-JSON on stdout: ${line.slice(0, 200)}`)
        continue
      }
      if (msg && msg.id !== undefined && this.pending.has(msg.id)) {
        const { resolve, reject, timer } = this.pending.get(msg.id)
        this.pending.delete(msg.id)
        clearTimeout(timer)
        if (msg.error) reject(Object.assign(new Error(msg.error.message || "peer error"), { rpc: msg.error }))
        else resolve(msg.result)
      }
      // Notifications from children are intentionally dropped: the facade owns
      // the single client connection, and list changes are re-read on demand.
    }
  }

  send(msg) {
    if (!this.child || !this.alive) return false
    try {
      this.child.stdin.write(JSON.stringify(msg) + "\n")
      return true
    } catch (err) {
      this.error = String(err?.message || err)
      return false
    }
  }

  request(method, params, timeoutMs = CALL_TIMEOUT_MS) {
    const id = ++this.seq
    return new Promise((resolve, reject) => {
      if (!this.alive) {
        reject(new Error(`${this.name} is not running${this.error ? `: ${this.error}` : ""}`))
        return
      }
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`${this.name} timed out after ${timeoutMs}ms on ${method}`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      if (!this.send({ jsonrpc: "2.0", id, method, params })) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(new Error(`${this.name} write failed`))
      }
    })
  }

  notify(method, params) {
    this.send({ jsonrpc: "2.0", method, params })
  }

  async initialize(protocolVersion) {
    await this.request(
      "initialize",
      {
        protocolVersion: protocolVersion || "2024-11-05",
        capabilities: {},
        clientInfo: { name: "docker-facade", version: "1.0.0" },
      },
      120_000,
    )
    this.notify("notifications/initialized", {})
  }

  async listTools() {
    const all = []
    let cursor
    for (let page = 0; page < 20; page++) {
      const result = await this.request("tools/list", cursor ? { cursor } : {}, 120_000)
      if (Array.isArray(result?.tools)) all.push(...result.tools)
      cursor = result?.nextCursor
      if (!cursor) break
    }
    this.tools = all
    return all
  }

  stop() {
    this.alive = false
    if (this.child && !this.child.killed) {
      try {
        this.child.stdin.end()
      } catch {}
      try {
        this.child.kill()
      } catch {}
    }
  }
}

const engine = new Peer("engine", process.execPath, [ENGINE_SCRIPT])
const gateway = new Peer("gateway", GATEWAY_CMD, GATEWAY_ARGS)
const peers = [engine, gateway]

const toolOwner = new Map()
let readyPromise = null
let protocolVersion = "2024-11-05"

async function ready() {
  if (!readyPromise) {
    readyPromise = (async () => {
      engine.start()
      gateway.start()
      await Promise.all(
        peers.map(async (peer) => {
          try {
            await peer.initialize(protocolVersion)
            const tools = await peer.listTools()
            for (const tool of tools) {
              if (toolOwner.has(tool.name)) {
                log(`duplicate tool name "${tool.name}" from ${peer.name}; keeping ${toolOwner.get(tool.name).name}`)
                continue
              }
              toolOwner.set(tool.name, peer)
            }
            log(`${peer.name} ready: ${tools.length} tools`)
          } catch (err) {
            peer.error = String(err?.message || err)
            log(`${peer.name} unavailable: ${peer.error}`)
          }
        }),
      )
      return true
    })()
  }
  return readyPromise
}

function send(msg) {
  try {
    process.stdout.write(JSON.stringify(msg) + "\n")
  } catch (err) {
    log(`stdout write failed: ${String(err?.message || err)}`)
  }
}

function reply(id, result) {
  send({ jsonrpc: "2.0", id, result })
}

function replyError(id, code, message, data) {
  send({ jsonrpc: "2.0", id, error: { code, message, ...(data ? { data } : {}) } })
}

async function handle(msg) {
  if (!msg || msg.jsonrpc !== "2.0") return
  const { id, method, params } = msg
  if (method === undefined) return

  if (method === "initialize") {
    protocolVersion = params?.protocolVersion || protocolVersion
    await ready()
    reply(id, {
      protocolVersion,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: "Docker", version: "1.0.0" },
    })
    return
  }

  if (method === "notifications/initialized") {
    for (const peer of peers) if (peer.alive) peer.notify(method, params)
    return
  }

  if (method === "ping") {
    reply(id, {})
    return
  }

  if (method === "tools/list") {
    await ready()
    const tools = []
    for (const peer of peers) {
      for (const tool of peer.tools) {
        if (toolOwner.get(tool.name) === peer) tools.push(tool)
      }
    }
    reply(id, { tools })
    return
  }

  if (method === "tools/call") {
    await ready()
    const name = params?.name
    const peer = toolOwner.get(name)
    if (!peer) {
      replyError(id, -32602, `Unknown tool: ${name}`)
      return
    }
    try {
      const result = await peer.request("tools/call", params, CALL_TIMEOUT_MS)
      reply(id, result)
    } catch (err) {
      if (err?.rpc) replyError(id, err.rpc.code ?? -32603, err.rpc.message || String(err), err.rpc.data)
      else replyError(id, -32603, String(err?.message || err))
    }
    return
  }

  if (method === "resources/list") {
    await ready()
    reply(id, { resources: [] })
    return
  }

  if (method === "prompts/list") {
    await ready()
    reply(id, { prompts: [] })
    return
  }

  if (method === "logging/setLevel") {
    reply(id, {})
    return
  }

  if (id !== undefined) replyError(id, -32601, `Method not found: ${method}`)
}

let input = ""
process.stdin.setEncoding("utf8")
process.stdin.on("data", (chunk) => {
  input += chunk
  let idx
  while ((idx = input.indexOf("\n")) >= 0) {
    const line = input.slice(0, idx).trim()
    input = input.slice(idx + 1)
    if (!line) continue
    let msg
    try {
      msg = JSON.parse(line)
    } catch {
      log(`client sent non-JSON: ${line.slice(0, 200)}`)
      continue
    }
    handle(msg).catch((err) => {
      log(`handler failed: ${String(err?.stack || err)}`)
      if (msg && msg.id !== undefined) replyError(msg.id, -32603, String(err?.message || err))
    })
  }
})

function shutdown() {
  for (const peer of peers) peer.stop()
  setTimeout(() => process.exit(0), 50).unref()
}
process.stdin.on("end", shutdown)
process.on("SIGINT", shutdown)
process.on("SIGTERM", shutdown)

// Warm both children immediately so the first tools/list is not paying full
// gateway startup on top of the client's own catalog timeout.
ready().catch((err) => log(`startup failed: ${String(err?.message || err)}`))
