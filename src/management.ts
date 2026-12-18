import { isIP } from "node:net"
import { DefeatError, parseDuration, type Value } from "@bydefeat/defeatscript"
import { obj } from "./protocol.js"

export interface ManagementOptions {
  port: number
  secret: string
  host?: string
  tls?: boolean
}

export const NOTIFICATIONS: Record<string, [event: string, param?: string]> = {
  "server/started": ["serverStarted"],
  "server/stopping": ["serverStopping"],
  "server/saving": ["serverSaving"],
  "server/saved": ["serverSaved"],
  "server/activity": ["serverActivity"],
  "server/status": ["serverHeartbeat", "status"],
  "players/joined": ["playerJoin", "player"],
  "players/left": ["playerLeave", "player"],
  "operators/added": ["operatorAdd", "operator"],
  "operators/removed": ["operatorRemove", "operator"],
  "allowlist/added": ["allowlistAdd", "player"],
  "allowlist/removed": ["allowlistRemove", "player"],
  "bans/added": ["banAdd", "ban"],
  "bans/removed": ["banRemove", "player"],
  "ip_bans/added": ["ipBanAdd", "ban"],
  "ip_bans/removed": ["ipBanRemove", "ip"],
  "gamerules/updated": ["gameruleChange", "gamerule"],
  "world/upgrade_started": ["worldUpgradeStart"],
  "world/upgrade_progress": ["worldUpgradeProgress", "progress"],
  "world/upgrade_finished": ["worldUpgradeFinish"],
  "world/upgrade_failed": ["worldUpgradeFail", "reason"],
}

export const SETTINGS: Record<string, "bool" | "int" | "text"> = {
  autosave: "bool",
  difficulty: "text",
  enforce_allowlist: "bool",
  use_allowlist: "bool",
  max_players: "int",
  pause_when_empty_seconds: "int",
  player_idle_timeout: "int",
  allow_flight: "bool",
  motd: "text",
  spawn_protection_radius: "int",
  force_game_mode: "bool",
  game_mode: "text",
  view_distance: "int",
  simulation_distance: "int",
  accept_transfers: "bool",
  status_heartbeat_interval: "int",
  operator_user_permission_level: "int",
  hide_online_players: "bool",
  status_replies: "bool",
  entity_broadcast_range: "int",
}

const NOTE = "minecraft:notification/"
const NAME = /^\w{1,25}$/
const UUID = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i

export class RpcError extends Error {
  readonly code: number

  constructor(code: number, text: string) {
    super(text)
    this.code = code
  }
}

type Pending = { ws: WebSocket; resolve: (v: unknown) => void; reject: (e: Error) => void; timer: unknown }

export class Link {
  readonly url: string
  private readonly secret: string
  private readonly timeout: () => number
  private readonly notify: (method: string, params: unknown) => void
  private readonly pending = new Map<number, Pending>()
  private socket?: WebSocket
  private opening?: Promise<WebSocket>
  private next = 0
  private keep = false
  private retry?: ReturnType<typeof setTimeout>
  private delay = 1000

  constructor(
    m: ManagementOptions,
    host: string,
    timeout: () => number,
    notify: (method: string, params: unknown) => void,
  ) {
    const h = m.host ?? host
    this.url = `${m.tls ? "wss" : "ws"}://${isIP(h) === 6 ? `[${h}]` : h}:${m.port}/`
    this.secret = m.secret
    this.timeout = timeout
    this.notify = notify
  }

  private connect(): Promise<WebSocket> {
    if (this.socket?.readyState === WebSocket.OPEN) return Promise.resolve(this.socket)
    this.opening ??= new Promise<WebSocket>((resolve, reject) => {
      const ws = new WebSocket(this.url, { headers: { Authorization: `Bearer ${this.secret}` } } as never)
      this.socket = ws
      let opened = false
      const timer = setTimeout(() => ws.close(), this.timeout())
      ws.onopen = () => {
        clearTimeout(timer)
        opened = true
        this.delay = 1000
        if (this.socket === ws) this.opening = undefined
        resolve(ws)
      }
      ws.onmessage = (e) => this.receive(e.data)
      ws.onerror = () => {}
      ws.onclose = () => {
        clearTimeout(timer)
        for (const [id, p] of this.pending)
          if (p.ws === ws) {
            this.pending.delete(id)
            clearTimeout(p.timer as number)
            p.reject(new Error("the connection closed before the answer"))
          }
        if (this.socket !== ws) return
        this.socket = undefined
        this.opening = undefined
        if (!opened) reject(new Error("could not connect, check the port, the secret and tls"))
        this.again()
      }
    })
    return this.opening
  }

  private receive(data: unknown): void {
    let m: Record<string, unknown>
    try {
      m = obj(JSON.parse(String(data)))
    } catch {
      return
    }
    if (typeof m.method === "string") {
      if (m.method.startsWith(NOTE))
        this.notify(m.method.slice(NOTE.length), Array.isArray(m.params) ? m.params[0] : m.params)
      return
    }
    const p = typeof m.id === "number" ? this.pending.get(m.id) : undefined
    if (!p) return
    this.pending.delete(m.id as number)
    clearTimeout(p.timer as number)
    if (m.error === undefined) {
      p.resolve(m.result ?? null)
      return
    }
    const e = obj(m.error)
    const detail = typeof e.data === "string" && e.data ? `: ${e.data}` : ""
    p.reject(new RpcError(Number(e.code) || 0, `${String(e.message ?? "error")}${detail}`))
  }

  async call(method: string, params?: unknown[]): Promise<unknown> {
    const ws = await this.connect()
    const id = ++this.next
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error("timed out"))
      }, this.timeout())
      this.pending.set(id, { ws, resolve, reject, timer })
      ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) }))
    })
  }

  watch(): void {
    this.keep = true
    this.connect().catch(() => {})
  }

  private again(): void {
    if (!this.keep || this.retry) return
    this.retry = setTimeout(() => {
      this.retry = undefined
      this.connect().catch(() => {})
    }, this.delay)
    ;(this.retry as { unref?: () => void }).unref?.()
    this.delay = Math.min(this.delay * 2, 60_000)
  }

  close(): void {
    this.keep = false
    clearTimeout(this.retry)
    this.retry = undefined
    const ws = this.socket
    this.socket = undefined
    this.opening = undefined
    ws?.close()
    for (const p of this.pending.values()) {
      clearTimeout(p.timer as number)
      p.reject(new Error("the connection was closed"))
    }
    this.pending.clear()
  }
}

export const method = (name: string) =>
  name.includes(":") || name.startsWith("rpc.") ? name : `minecraft:${name.replace(/^\//, "")}`

export const player = (fn: string, text: string): { id: string } | { name: string } => {
  const t = text.trim()
  if (UUID.test(t)) {
    const id = t.replace(/-/g, "").toLowerCase()
    return { id: `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}` }
  }
  if (!NAME.test(t)) throw new DefeatError(`${fn}: "${text}" is not a Minecraft username or UUID`)
  return { name: t }
}

export const same = (a: unknown, b: { id: string } | { name: string }) => {
  const p = obj(a)
  return "id" in b
    ? String(p.id ?? "").toLowerCase() === b.id
    : String(p.name ?? "").toLowerCase() === b.name.toLowerCase()
}

export const expires = (fn: string, duration?: string) => {
  if (!duration?.trim()) return {}
  let ms: number
  try {
    ms = parseDuration(duration)
  } catch {
    throw new DefeatError(`${fn}: "${duration}" is not a duration, use e.g. 30m, 7d or 1y`)
  }
  if (ms <= 0) throw new DefeatError(`${fn}: the duration must be above 0`)
  return { expires: new Date(Date.now() + ms).toISOString() }
}

export const flag = (fn: string, what: string, text: string): boolean => {
  const t = text.trim().toLowerCase()
  if (t === "true" || t === "yes" || t === "on") return true
  if (t === "false" || t === "no" || t === "off") return false
  throw new DefeatError(`${fn}: ${what} must be true or false, got "${text}"`)
}

export const int = (fn: string, what: string, text: string): number => {
  const t = text.trim()
  if (!/^-?\d+$/.test(t)) throw new DefeatError(`${fn}: ${what} must be a whole number, got "${text}"`)
  return Number(t)
}

export const settingValue = (fn: string, name: string, text: string): Value => {
  const kind = SETTINGS[name]
  if (kind === "bool") return flag(fn, name, text)
  if (kind === "int") return int(fn, name, text)
  return name === "motd" ? text : text.trim().toLowerCase()
}

export const ruleKey = (key: string) =>
  key
    .replace(/^minecraft:/, "")
    .replace(/[_\s]/g, "")
    .toLowerCase()
