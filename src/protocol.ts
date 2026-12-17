import { Buffer } from "node:buffer"
import { createSocket } from "node:dgram"
import { lookup, resolveSrv } from "node:dns/promises"
import { connect, isIP, type Socket } from "node:net"
import { DefeatError, isPrivateAddress, type Value } from "@bydefeat/defeatscript"

export type Status = { readonly [key: string]: Value }

export interface Resolved {
  address: string
  family: 4 | 6
}

export const MAX_BYTES = 1024 * 1024
export const MAX_COMMAND = 1446

export const message = (e: unknown) => (e instanceof Error ? e.message : String(e))
const timedOut = () => new Error("timed out")
const OVER = `the response is over ${MAX_BYTES} bytes`

const race = <T>(p: Promise<T>, signal: AbortSignal): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    if (signal.aborted) return reject(timedOut())
    const abort = () => reject(timedOut())
    signal.addEventListener("abort", abort, { once: true })
    p.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort))
  })

export function parseAddress(text: string, fn: string): { host: string; port?: number } {
  const t = text.trim()
  const m =
    /^\[([^\]]+)\](?::(\d{1,5}))?$/.exec(t) ?? (isIP(t) === 6 ? [t, t] : /^([\w.-]{1,253})(?::(\d{1,5}))?$/.exec(t))
  const host = m?.[1]
  if (!host || (t.startsWith("[") && isIP(host) !== 6))
    throw new DefeatError(`${fn}: "${text}" is not a server address, use host or host:port`)
  const port = m?.[2] === undefined ? undefined : Number(m[2])
  if (port !== undefined && (port < 1 || port > 65535)) throw new DefeatError(`${fn}: port ${port} is out of range`)
  return { host, port }
}

export async function srv(host: string, signal: AbortSignal): Promise<{ host: string; port: number } | undefined> {
  if (isIP(host)) return undefined
  try {
    const [record] = await race(resolveSrv(`_minecraft._tcp.${host}`), signal)
    return record ? { host: record.name.replace(/\.$/, ""), port: record.port } : undefined
  } catch (e) {
    if (signal.aborted) throw e
    return undefined
  }
}

const canonical = (address: string): string => {
  try {
    return new URL(`http://[${address}]/`).hostname.slice(1, -1)
  } catch {
    return address
  }
}

export async function resolveHost(host: string, allowPrivate: boolean, signal: AbortSignal): Promise<Resolved> {
  let found: { address: string; family: number }[]
  if (isIP(host)) found = [{ address: host, family: isIP(host) }]
  else {
    try {
      found = await race(lookup(host, { all: true, verbatim: true }), signal)
    } catch (e) {
      if (signal.aborted) throw e
      throw new Error(`could not resolve ${host}`)
    }
  }
  if (!allowPrivate && (!found.length || found.some((a) => isPrivateAddress(a.address))))
    throw new DefeatError(`${host} is a private or local address, scripts may only reach public hosts`)
  const first = found.find((a) => a.family === 4) ?? found[0]
  if (!first) throw new Error(`could not resolve ${host}`)
  return first.family === 6 ? { address: canonical(first.address), family: 6 } : { address: first.address, family: 4 }
}

class Wire {
  readonly socket: Socket
  private buf: Buffer = Buffer.alloc(0)
  private wake = () => {}
  private error?: Error

  constructor(host: string, port: number, signal: AbortSignal) {
    const socket = connect({ host, port })
    this.socket = socket
    socket.setNoDelay(true)
    const fail = (e: Error) => {
      this.error ??= e
      this.wake()
    }
    const abort = () => {
      fail(timedOut())
      socket.destroy()
    }
    socket.on("data", (d: Buffer) => {
      this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d
      if (this.buf.length > MAX_BYTES) {
        fail(new Error(OVER))
        socket.destroy()
      }
      this.wake()
    })
    socket.on("error", fail)
    socket.on("close", () => {
      signal.removeEventListener("abort", abort)
      fail(new Error("the server closed the connection"))
    })
    if (signal.aborted) abort()
    else signal.addEventListener("abort", abort, { once: true })
  }

  async take<T>(parse: (buf: Buffer) => [T, number] | undefined): Promise<T> {
    for (;;) {
      const got = parse(this.buf)
      if (got) {
        this.buf = this.buf.subarray(got[1])
        return got[0]
      }
      if (this.error) throw this.error
      await new Promise<void>((resolve) => {
        this.wake = resolve
      })
    }
  }
}

export const varint = (n: number): number[] => {
  const out: number[] = []
  let v = n >>> 0
  do {
    let b = v & 0x7f
    v >>>= 7
    if (v) b |= 0x80
    out.push(b)
  } while (v)
  return out
}

export function readVarInt(buf: Uint8Array, at: number): [number, number] | undefined {
  let value = 0
  for (let i = 0; i < 5; i++) {
    const b = buf[at + i]
    if (b === undefined) return undefined
    value |= (b & 0x7f) << (7 * i)
    if (!(b & 0x80)) return [value, at + i + 1]
  }
  throw new Error("a VarInt is longer than 5 bytes")
}

const mcString = (s: string) => {
  const b = Buffer.from(s, "utf8")
  return Buffer.concat([Buffer.from(varint(b.length)), b])
}

const frame = (id: number, body: Uint8Array = new Uint8Array()) => {
  const inner = Buffer.concat([Buffer.from(varint(id)), body])
  return Buffer.concat([Buffer.from(varint(inner.length)), inner])
}

const packet =
  (id: number) =>
  (buf: Buffer): [Buffer, number] | undefined => {
    const head = readVarInt(buf, 0)
    if (!head) return undefined
    const [size, start] = head
    if (size < 1 || size > MAX_BYTES) throw new Error(`the server sent a packet of ${size} bytes`)
    if (buf.length < start + size) return undefined
    const body = buf.subarray(start, start + size)
    const got = readVarInt(body, 0)
    if (!got || got[0] !== id) throw new Error(`the server sent packet ${got?.[0]} instead of ${id}`)
    return [body.subarray(got[1]), start + size]
  }

const COLORS: Record<string, string> = {
  black: "0",
  dark_blue: "1",
  dark_green: "2",
  dark_aqua: "3",
  dark_red: "4",
  dark_purple: "5",
  gold: "6",
  gray: "7",
  dark_gray: "8",
  blue: "9",
  green: "a",
  aqua: "b",
  red: "c",
  light_purple: "d",
  yellow: "e",
  white: "f",
}

const STYLES: [string, string][] = [
  ["obfuscated", "k"],
  ["bold", "l"],
  ["strikethrough", "m"],
  ["underlined", "n"],
  ["italic", "o"],
]

export const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {}

const int = (v: unknown): number => {
  const n = typeof v === "string" ? Number.parseInt(v, 10) : v
  return typeof n === "number" && Number.isFinite(n) ? n : 0
}

export const strip = (text: string): string => text.replace(/§[0-9a-fk-orx]/gi, "")

export function legacy(component: unknown): string {
  const out: string[] = []
  let last = "§r"
  const walk = (c: unknown, parent: Record<string, unknown>) => {
    if (typeof c === "string" || typeof c === "number") c = { text: String(c) }
    if (Array.isArray(c)) {
      for (const part of c) walk(part, parent)
      return
    }
    const o = obj(c)
    const style = { ...parent }
    for (const key of ["color", ...STYLES.map(([k]) => k)]) if (key in o) style[key] = o[key]
    const text = typeof o.text === "string" ? o.text : typeof o.translate === "string" ? o.translate : ""
    if (text) {
      const color = COLORS[String(style.color)]
      const prefix =
        (color ? `§${color}` : "§r") +
        STYLES.filter(([k]) => style[k] === true || style[k] === "true")
          .map(([, code]) => `§${code}`)
          .join("")
      if (prefix !== last) out.push(prefix)
      last = prefix
      out.push(text)
    }
    if (Array.isArray(o.extra)) for (const part of o.extra) walk(part, style)
  }
  walk(component, {})
  return out.join("")
}

const motd = (raw: string) => ({ text: strip(raw), raw })

export function javaResult(data: unknown, latency: number): Status {
  const d = obj(data)
  const players = obj(d.players)
  const version = obj(d.version)
  const forge = obj(d.forgeData).mods
  const legacyMods = obj(d.modinfo).modList
  const mods = Array.isArray(forge)
    ? forge.map(obj).map((m) => ({ id: String(m.modId ?? ""), version: String(m.modmarker ?? "") }))
    : Array.isArray(legacyMods)
      ? legacyMods.map(obj).map((m) => ({ id: String(m.modid ?? ""), version: String(m.version ?? "") }))
      : []
  return {
    latency,
    version: { name: strip(String(version.name ?? "")), protocol: int(version.protocol) },
    players: {
      online: int(players.online),
      max: int(players.max),
      sample: Array.isArray(players.sample)
        ? players.sample.map(obj).map((p) => ({ name: strip(String(p.name ?? "")), id: String(p.id ?? "") }))
        : [],
    },
    motd: motd(legacy(d.description)),
    favicon: typeof d.favicon === "string" && d.favicon.startsWith("data:image/") ? d.favicon : null,
    mods,
  }
}

export async function javaStatus(
  target: Resolved,
  port: number,
  host: string,
  hostPort: number,
  signal: AbortSignal,
): Promise<Status> {
  const wire = new Wire(target.address, port, signal)
  try {
    const p = Buffer.alloc(2)
    p.writeUInt16BE(hostPort)
    const started = performance.now()
    const handshake = Buffer.concat([Buffer.from(varint(-1)), mcString(host), p, Buffer.from(varint(1))])
    wire.socket.write(Buffer.concat([frame(0, handshake), frame(0)]))
    const body = await wire.take(packet(0))
    const rtt = performance.now() - started
    const len = readVarInt(body, 0)
    if (!len || len[0] < 0 || body.length < len[1] + len[0]) throw new Error("the status response is malformed")
    let json: unknown
    try {
      json = JSON.parse(body.toString("utf8", len[1], len[1] + len[0]))
    } catch {
      throw new Error("the status response is not JSON")
    }
    const payload = Buffer.alloc(8)
    payload.writeBigInt64BE(BigInt(Date.now()))
    const sent = performance.now()
    wire.socket.write(frame(1, payload))
    let timer: unknown
    const pong = await Promise.race([
      wire.take(packet(1)).catch(() => undefined),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(resolve, 1000)
      }),
    ])
    clearTimeout(timer as number)
    return javaResult(json, Math.round(pong ? performance.now() - sent : rtt))
  } finally {
    wire.socket.destroy()
  }
}

type Ask = <R>(packet: Uint8Array, parse: (msg: Buffer) => R | undefined) => Promise<[R, number]>

async function datagrams<T>(
  target: Resolved,
  port: number,
  signal: AbortSignal,
  run: (ask: Ask) => Promise<T>,
): Promise<T> {
  const socket = createSocket(target.family === 6 ? "udp6" : "udp4")
  let deliver: (msg: Buffer) => void = () => {}
  let fail: (e: Error) => void = () => {}
  const failed = new Promise<never>((_, reject) => {
    fail = reject
  })
  failed.catch(() => {})
  socket.on("message", (msg, from) => {
    if (from.port === port && canonical(from.address) === target.address) deliver(msg)
  })
  socket.on("error", (e) => fail(e))
  const abort = () => fail(timedOut())
  if (signal.aborted) abort()
  signal.addEventListener("abort", abort, { once: true })
  const ask: Ask = (packet, parse) => {
    let sent = 0
    const send = () => {
      sent = performance.now()
      socket.send(packet, port, target.address)
    }
    const got = new Promise<never>((resolve, reject) => {
      deliver = (msg) => {
        try {
          const r = parse(msg)
          if (r !== undefined) resolve([r, performance.now() - sent] as never)
        } catch (e) {
          reject(e)
        }
      }
    })
    send()
    const timer = setInterval(send, 1000)
    return Promise.race([got, failed]).finally(() => clearInterval(timer))
  }
  try {
    return await run(ask)
  } finally {
    signal.removeEventListener("abort", abort)
    try {
      socket.close()
    } catch {}
  }
}

const MAGIC = Buffer.from("00ffff00fefefefefdfdfdfd12345678", "hex")

export function bedrockStatus(target: Resolved, port: number, signal: AbortSignal): Promise<Status> {
  const ping = Buffer.alloc(33)
  ping[0] = 0x01
  ping.writeBigInt64BE(BigInt(Date.now()), 1)
  MAGIC.copy(ping, 9)
  crypto.getRandomValues(ping.subarray(25))
  return datagrams(target, port, signal, async (ask) => {
    const [text, rtt] = await ask(ping, (msg) =>
      msg[0] === 0x1c && msg.length >= 35 && msg.subarray(17, 33).equals(MAGIC)
        ? msg.toString("utf8", 35, 35 + msg.readUInt16BE(33))
        : undefined,
    )
    const f = text.split(";")
    if (f.length < 6) throw new Error("the Bedrock response is malformed")
    return {
      latency: Math.round(rtt),
      edition: f[0] ?? "",
      motd: motd(f[1] ?? ""),
      version: { name: f[3] ?? "", protocol: int(f[2]) },
      players: { online: int(f[4]), max: int(f[5]) },
      serverId: f[6] ?? "",
      map: f[7] ?? "",
      gamemode: f[8] ?? "",
    }
  })
}

export function queryStatus(target: Resolved, port: number, signal: AbortSignal): Promise<Status> {
  const session = (crypto.getRandomValues(new Uint32Array(1))[0] ?? 1) & 0x0f0f0f0f
  const request = (type: number, extra: Uint8Array = new Uint8Array()) => {
    const b = Buffer.alloc(7 + extra.length)
    b[0] = 0xfe
    b[1] = 0xfd
    b[2] = type
    b.writeInt32BE(session, 3)
    b.set(extra, 7)
    return b
  }
  const ours = (msg: Buffer, type: number) => msg.length >= 5 && msg[0] === type && msg.readInt32BE(1) === session
  return datagrams(target, port, signal, async (ask) => {
    const [token] = await ask(request(9), (msg) => {
      if (!ours(msg, 9)) return undefined
      const end = msg.indexOf(0, 5)
      return Number.parseInt(msg.toString("latin1", 5, end < 0 ? msg.length : end), 10)
    })
    if (!Number.isFinite(token)) throw new Error("the query handshake is malformed")
    const extra = Buffer.alloc(8)
    extra.writeInt32BE(token | 0, 0)
    const [msg, rtt] = await ask(request(0, extra), (m) => (ours(m, 0) ? m : undefined))
    let at = 16
    const cstr = () => {
      const end = msg.indexOf(0, at)
      const s = msg.toString("utf8", at, end < 0 ? msg.length : end)
      at = end < 0 ? msg.length : end + 1
      return s
    }
    const kv: Record<string, string> = {}
    while (at < msg.length) {
      const key = cstr()
      if (!key) break
      kv[key] = cstr()
    }
    at += 10
    const list: string[] = []
    while (at < msg.length) {
      const name = cstr()
      if (!name) break
      list.push(name)
    }
    const plugins = kv.plugins ?? ""
    const colon = plugins.indexOf(":")
    return {
      latency: Math.round(rtt),
      motd: motd(kv.hostname ?? ""),
      gametype: kv.gametype ?? "",
      version: kv.version ?? "",
      software: (colon < 0 ? plugins : plugins.slice(0, colon)).trim() || "Vanilla",
      plugins:
        colon < 0
          ? []
          : plugins
              .slice(colon + 1)
              .split(";")
              .map((p) => p.trim())
              .filter(Boolean),
      map: kv.map ?? "",
      players: { online: int(kv.numplayers), max: int(kv.maxplayers), list },
    }
  })
}

export async function rcon(
  host: string,
  port: number,
  password: string,
  command: string,
  signal: AbortSignal,
): Promise<string> {
  const wire = new Wire(host, port, signal)
  const send = (id: number, type: number, body: string) => {
    const payload = Buffer.from(body, "utf8")
    const b = Buffer.alloc(14 + payload.length)
    b.writeInt32LE(10 + payload.length, 0)
    b.writeInt32LE(id, 4)
    b.writeInt32LE(type, 8)
    payload.copy(b, 12)
    wire.socket.write(b)
  }
  const read = (buf: Buffer): [{ id: number; type: number; body: string }, number] | undefined => {
    if (buf.length < 4) return undefined
    const len = buf.readInt32LE(0)
    if (len < 10 || len > MAX_BYTES) throw new Error(`the server sent an RCON packet of ${len} bytes`)
    if (buf.length < 4 + len) return undefined
    return [{ id: buf.readInt32LE(4), type: buf.readInt32LE(8), body: buf.toString("utf8", 12, 2 + len) }, 4 + len]
  }
  let out = ""
  let answered = false
  try {
    send(1, 3, password)
    for (;;) {
      const p = await wire.take(read)
      if (p.type !== 2) continue
      if (p.id === -1) throw new DefeatError("the RCON password was refused")
      break
    }
    send(2, 2, command)
    for (;;) {
      const p = await wire.take(read)
      if (p.id === 3) break
      if (p.id !== 2) continue
      out += p.body
      if (out.length > MAX_BYTES) throw new Error(OVER)
      if (!answered) send(3, 0, "")
      answered = true
    }
  } catch (e) {
    if (!answered || message(e) === OVER) throw e
  } finally {
    wire.socket.destroy()
  }
  return strip(out)
}
