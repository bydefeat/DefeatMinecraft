import { isIP } from "node:net"
import {
  arg,
  type Ctx,
  type DefeatClient,
  DefeatError,
  defineExtension,
  defineFunction,
  type Extension,
  readBody,
  type Value,
} from "@bydefeat/defeatscript"
import {
  expires,
  flag,
  int,
  Link,
  type ManagementOptions,
  method,
  NOTIFICATIONS,
  player,
  RpcError,
  ruleKey,
  SETTINGS,
  same,
  settingValue,
} from "./management.js"
import {
  bedrockStatus,
  javaStatus,
  MAX_COMMAND,
  message,
  obj,
  parseAddress,
  queryStatus,
  rcon,
  resolveHost,
  type Status,
  srv,
} from "./protocol.js"

export { type ManagementOptions, NOTIFICATIONS, SETTINGS } from "./management.js"
export { legacy, readVarInt, type Status, strip, varint } from "./protocol.js"

export interface RconOptions {
  password: string
  port?: number
  host?: string
}

export interface ServerOptions {
  host: string
  port?: number
  edition?: "java" | "bedrock"
  queryPort?: number
  rcon?: RconOptions
  management?: ManagementOptions
}

export interface MinecraftOptions {
  servers?: Record<string, ServerOptions>
  timeout?: number
  statusTTL?: number
  profileTTL?: number
  head?: string
  body?: string
  watch?: number
}

export type Profile = {
  uuid: string
  id: string
  name: string
  skin: string | null
  cape: string | null
  model: "classic" | "slim"
  head: string
  body: string
}

type Kind = "java" | "bedrock" | "query"

interface Target {
  host: string
  port: number
  srv: boolean
  trusted: boolean
}

export const MINECRAFT_EVENTS = [
  "serverOnline",
  "serverOffline",
  "playerCountChange",
  ...Object.values(NOTIFICATIONS).map(([event]) => event),
]

export const MOJANG = {
  names: "https://api.mojang.com/users/profiles/minecraft/",
  profiles: "https://sessionserver.mojang.com/session/minecraft/profile/",
}

const PORTS: Record<Kind, number> = { java: 25565, bedrock: 19132, query: 25565 }
const NAME = /^\w{1,25}$/
const UUID = /^[0-9a-f]{32}$/i

const dashed = (id: string) =>
  `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`
const https = (url: unknown) => (typeof url === "string" ? url.replace(/^http:/, "https:") : null)

class Cache<T> {
  private readonly map = new Map<string, { at: number; value: Promise<T> }>()
  private readonly ttl: number

  constructor(ttl: number) {
    this.ttl = ttl
  }

  get(key: string, load: () => Promise<T>): Promise<T> {
    const now = Date.now()
    for (const [k, e] of this.map) if (e.at <= now) this.map.delete(k)
    const hit = this.map.get(key)
    if (hit) return hit.value
    const value = load()
    if (this.ttl > 0) {
      const entry = { at: Number.POSITIVE_INFINITY, value }
      this.map.set(key, entry)
      if (this.map.size > 1000) this.map.delete(this.map.keys().next().value as string)
      value.then(
        () => {
          entry.at = now + this.ttl
        },
        () => this.map.get(key) === entry && this.map.delete(key),
      )
    }
    return value
  }
}

const pick = (value: Value, property?: string): Value => {
  if (!property) return value
  let v: Value | undefined = value
  for (const key of property.split(".")) {
    if (!v || typeof v !== "object") return null
    v = Array.isArray(v)
      ? (v as Value[])[Number(key)]
      : Object.hasOwn(v, key)
        ? (v as Record<string, Value>)[key]
        : null
  }
  return v ?? null
}

export class Minecraft {
  readonly options: MinecraftOptions
  client?: DefeatClient
  private readonly status: Cache<Status>
  private readonly names: Cache<string | null>
  private readonly profiles: Cache<Profile | null>
  private readonly last = new Map<string, Status>()
  private readonly links = new Map<string, Link>()
  private timer?: ReturnType<typeof setInterval>
  private polling = false

  constructor(options: MinecraftOptions = {}) {
    for (const [name, s] of Object.entries(options.servers ?? {})) {
      if (typeof s?.host !== "string" || !s.host) throw new DefeatError(`DefeatMinecraft: server ${name} needs a host`)
      if (s.rcon && typeof s.rcon.password !== "string")
        throw new DefeatError(`DefeatMinecraft: server ${name} needs an rcon password`)
      const m = s.management
      if (m && (!Number.isInteger(m.port) || m.port < 1 || m.port > 65535))
        throw new DefeatError(`DefeatMinecraft: server ${name} needs a management port from 1 to 65535`)
      if (m && !/^[a-zA-Z0-9]{40}$/.test(String(m.secret)))
        throw new DefeatError(
          `DefeatMinecraft: the management secret of server ${name} must be the 40 letters and digits of management-server-secret`,
        )
    }
    this.options = options
    this.status = new Cache(options.statusTTL ?? 10_000)
    this.names = new Cache(options.profileTTL ?? 600_000)
    this.profiles = new Cache(options.profileTTL ?? 600_000)
  }

  get timeout(): number {
    return this.options.timeout ?? 5000
  }

  private get servers(): Record<string, ServerOptions> {
    return this.options.servers ?? {}
  }

  private server(name: string): ServerOptions | undefined {
    return Object.hasOwn(this.servers, name) ? this.servers[name] : undefined
  }

  target(fn: string, input: string | undefined, kind: Kind): Target {
    const edition = kind === "bedrock" ? "bedrock" : "java"
    const name =
      input?.trim() || Object.keys(this.servers).find((k) => (this.servers[k]?.edition ?? "java") === edition)
    if (!name) throw new DefeatError(`${fn} needs a server address`)
    const server = this.server(name)
    const { host, port } = parseAddress(server?.host ?? name, fn)
    const fixed = kind === "query" ? (server?.queryPort ?? server?.port ?? port) : (server?.port ?? port)
    return { host, port: fixed ?? PORTS[kind], srv: kind === "java" && fixed === undefined, trusted: !!server }
  }

  ping(kind: Kind, t: Target, allowPrivate: boolean): Promise<Status> {
    const allow = t.trusted || allowPrivate
    return this.status.get(`${kind}:${allow}:${t.srv}:${t.host}:${t.port}`, async () => {
      const signal = AbortSignal.timeout(this.timeout)
      const base = { host: t.host, port: t.port }
      try {
        const found = t.srv ? await srv(t.host, signal) : undefined
        const address = await resolveHost(found?.host ?? t.host, allow, signal)
        const port = found?.port ?? t.port
        const data =
          kind === "java"
            ? await javaStatus(address, port, t.host, t.port, signal)
            : kind === "bedrock"
              ? await bedrockStatus(address, port, signal)
              : await queryStatus(address, port, signal)
        return { online: true, ...base, ...data }
      } catch (e) {
        if (e instanceof DefeatError) throw e
        return { online: false, ...base, error: message(e) }
      }
    })
  }

  lookup(ctx: Ctx, fn: string, kind: Kind, input?: string): Promise<Status> {
    return this.ping(kind, this.target(fn, input, kind), ctx.env.net.allowPrivate)
  }

  async command(fn: string, name: string, command: string): Promise<string> {
    const key = name.trim() || Object.keys(this.servers).find((k) => this.servers[k]?.rcon)
    const server = key ? this.server(key) : undefined
    if (!server?.rcon)
      throw new DefeatError(key ? `${fn}: server ${key} has no rcon in the options` : `${fn}: no server has rcon`)
    if (!command.trim()) throw new DefeatError(`${fn}: the command is empty`)
    if (new TextEncoder().encode(command).length > MAX_COMMAND)
      throw new DefeatError(`${fn}: the command is over ${MAX_COMMAND} bytes`)
    const host = server.rcon.host ?? parseAddress(server.host, fn).host
    try {
      return await rcon(
        host,
        server.rcon.port ?? 25575,
        server.rcon.password,
        command,
        AbortSignal.timeout(this.timeout),
      )
    } catch (e) {
      throw new DefeatError(`${fn}: ${key}: ${message(e)}`)
    }
  }

  private link(fn: string, name: string): [string, Link] {
    const key = name.trim() || Object.keys(this.servers).find((k) => this.servers[k]?.management)
    const server = key ? this.server(key) : undefined
    if (!key || !server?.management)
      throw new DefeatError(
        key ? `${fn}: server ${key} has no management in the options` : `${fn}: no server has management`,
      )
    let link = this.links.get(key)
    if (!link) {
      link = new Link(
        server.management,
        parseAddress(server.host, fn).host,
        () => this.timeout,
        (m, params) => this.notify(key, m, params),
      )
      this.links.set(key, link)
    }
    return [key, link]
  }

  async manage(fn: string, name: string, rpc: string, params?: unknown[]): Promise<Value> {
    const [key, link] = this.link(fn, name)
    try {
      return (await link.call(method(rpc), params)) as Value
    } catch (e) {
      throw e instanceof RpcError
        ? Object.assign(new DefeatError(`${fn}: ${key}: ${e.message}`), { code: e.code })
        : new DefeatError(`${fn}: ${key}: ${message(e)}`)
    }
  }

  private notify(server: string, rpc: string, params: unknown): void {
    const found = NOTIFICATIONS[rpc]
    if (!found || !this.client) return
    const [type, param] = found
    this.client.emit(type, { event: { server, ...(param ? { [param]: (params ?? null) as Value } : {}) } })
  }

  private async mojang(url: string, fn: string): Promise<Record<string, unknown> | null> {
    let res: Response
    try {
      res = await fetch(url, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(this.timeout) })
    } catch (e) {
      throw new DefeatError(`${fn}: Mojang is unreachable: ${message(e)}`)
    }
    if (res.status !== 200) {
      await res.body?.cancel().catch(() => {})
      if (res.status === 204 || res.status === 404 || res.status === 400) return null
      if (res.status === 429) throw new DefeatError(`${fn}: Mojang's rate limit was reached, try again in a minute`)
      throw new DefeatError(`${fn}: Mojang answered ${res.status}`)
    }
    try {
      return obj(JSON.parse(new TextDecoder().decode(await readBody(res, 65_536))))
    } catch {
      throw new DefeatError(`${fn}: Mojang sent an invalid response`)
    }
  }

  render(template: string, id: string, size: number): string {
    return template.replaceAll("{uuid}", dashed(id)).replaceAll("{id}", id).replaceAll("{size}", String(size))
  }

  async uuid(name: string, fn: string): Promise<string | null> {
    if (!NAME.test(name)) throw new DefeatError(`${fn}: "${name}" is not a Minecraft username`)
    return this.names.get(name.toLowerCase(), async () => {
      const data = await this.mojang(MOJANG.names + name, fn)
      return typeof data?.id === "string" && UUID.test(data.id) ? dashed(data.id.toLowerCase()) : null
    })
  }

  async profile(uuid: string, fn: string): Promise<Profile | null> {
    const id = uuid.replace(/-/g, "").toLowerCase()
    if (!UUID.test(id)) throw new DefeatError(`${fn}: "${uuid}" is not a UUID`)
    return this.profiles.get(id, async () => {
      const data = await this.mojang(MOJANG.profiles + id, fn)
      if (!data || typeof data.name !== "string") return null
      const prop = Array.isArray(data.properties) ? data.properties.map(obj).find((p) => p.name === "textures") : null
      let textures: Record<string, unknown> = {}
      try {
        textures = obj(obj(JSON.parse(atob(String(prop?.value ?? "")))).textures)
      } catch {}
      const skin = obj(textures.SKIN)
      return {
        uuid: dashed(id),
        id,
        name: data.name,
        skin: https(skin.url),
        cape: https(obj(textures.CAPE).url),
        model: obj(skin.metadata).model === "slim" ? "slim" : "classic",
        head: this.render(this.options.head ?? "https://mc-heads.net/avatar/{id}/{size}", id, 64),
        body: this.render(this.options.body ?? "https://mc-heads.net/body/{id}/{size}", id, 128),
      }
    })
  }

  async idOf(player: string, fn: string): Promise<string | null> {
    const p = player.trim()
    const id = p.replace(/-/g, "")
    if (UUID.test(id)) return id.toLowerCase()
    return (await this.uuid(p, fn))?.replace(/-/g, "") ?? null
  }

  async player(player: string, fn: string): Promise<Profile | null> {
    const id = await this.idOf(player, fn)
    return id ? this.profile(id, fn) : null
  }

  attach(client: DefeatClient): void {
    this.client = client
    for (const [name, s] of Object.entries(this.servers))
      if (s.management) this.link("DefeatMinecraft", name)[1].watch()
    if (!this.options.watch) return
    this.timer = setInterval(() => void this.poll(), Math.max(10_000, this.options.watch))
    ;(this.timer as { unref?: () => void }).unref?.()
    void this.poll()
  }

  close(): void {
    clearInterval(this.timer)
    this.timer = undefined
    this.client = undefined
    for (const link of this.links.values()) link.close()
    this.links.clear()
  }

  async poll(): Promise<void> {
    if (this.polling) return
    this.polling = true
    const count = (s: Status) => (s.players as { online?: number } | undefined)?.online ?? 0
    try {
      await Promise.all(
        Object.entries(this.servers).map(async ([name, s]) => {
          const kind = s.edition === "bedrock" ? "bedrock" : "java"
          const now = await this.ping(kind, this.target("DefeatMinecraft", name, kind), true)
          const before = this.last.get(name)
          this.last.set(name, now)
          if (!before || !this.client) return
          const event = { server: name, ...now }
          if (now.online && !before.online) this.client.emit("serverOnline", { event })
          else if (!now.online && before.online) this.client.emit("serverOffline", { event })
          else if (now.online && count(now) !== count(before))
            this.client.emit("playerCountChange", { event: { ...event, previous: count(before) } })
        }),
      )
    } catch (e) {
      this.client?.report(e)
    } finally {
      this.polling = false
    }
  }
}

const size = (fn: string, n: number | undefined, fallback: number) => {
  const s = n ?? fallback
  if (!Number.isInteger(s) || s < 8 || s > 512) throw new DefeatError(`${fn}: size must be 8 to 512, got ${s}`)
  return s
}

const names = (list: unknown, separator?: string): Value => {
  const out = Array.isArray(list)
    ? list.map((e) => {
        const o = obj(e)
        return String(obj(o.player).name ?? o.name ?? "")
      })
    : []
  return separator === undefined ? out : out.join(separator)
}

const listed = (list: unknown, p: { id: string } | { name: string }) =>
  Array.isArray(list) && list.some((e) => same(obj(e).player ?? e, p))

const rule = (rules: unknown, key: string) =>
  obj(Array.isArray(rules) ? rules.find((r) => ruleKey(String(obj(r).key ?? "")) === ruleKey(key)) : undefined)

const text = (literal: string) => ({ literal })

const management = (mc: Minecraft) => [
  defineFunction({
    name: "$mcServerState",
    args: [arg.string().optional(), arg.string().optional()],
    run: async (_ctx, server, property) =>
      pick(await mc.manage("$mcServerState", server ?? "", "server/status"), property),
  }),
  defineFunction({
    name: "$mcList",
    args: [arg.string(), arg.enum(["allowlist", "bans", "operators", "players"]), arg.string().optional()],
    run: async (_ctx, server, list, separator) => names(await mc.manage("$mcList", server, list), separator),
  }),
  defineFunction({
    name: "$mcSetting",
    args: [arg.string(), arg.enum(Object.keys(SETTINGS))],
    run: async (_ctx, server, name) => mc.manage("$mcSetting", server, `serversettings/${name}`),
  }),
  defineFunction({
    name: "$mcSetSetting",
    tier: "admin",
    args: [arg.string(), arg.enum(Object.keys(SETTINGS)), arg.string()],
    run: async (_ctx, server, name, value) =>
      mc.manage("$mcSetSetting", server, `serversettings/${name}/set`, [settingValue("$mcSetSetting", name, value)]),
  }),
  defineFunction({
    name: "$mcGamerule",
    args: [arg.string(), arg.string().optional()],
    run: async (_ctx, server, key) => {
      const rules = await mc.manage("$mcGamerule", server, "gamerules")
      return key?.trim() ? ((rule(rules, key).value as Value | undefined) ?? null) : rules
    },
  }),
  defineFunction({
    name: "$mcSetGamerule",
    tier: "admin",
    args: [arg.string(), arg.string(), arg.string()],
    run: async (_ctx, server, key, value) => {
      const fn = "$mcSetGamerule"
      const found = rule(await mc.manage(fn, server, "gamerules"), key)
      if (typeof found.key !== "string") throw new DefeatError(`${fn}: the server has no game rule "${key}"`)
      const typed =
        found.type === "boolean"
          ? flag(fn, found.key, value)
          : found.type === "integer"
            ? int(fn, found.key, value)
            : value.trim()
      const sent = typeof found.value === "string" ? String(typed) : typed
      return (obj(await mc.manage(fn, server, "gamerules/update", [{ key: found.key, value: sent }])).value ??
        null) as Value
    },
  }),
  ...(
    [
      ["$mcAllow", "allowlist/add", true],
      ["$mcDisallow", "allowlist/remove", false],
      ["$mcPardon", "bans/remove", false],
      ["$mcDeop", "operators/remove", false],
    ] as const
  ).map(([name, rpc, added]) =>
    defineFunction({
      name,
      tier: "admin",
      args: [arg.string(), arg.string()],
      run: async (_ctx, server, who) => {
        const p = player(name, who)
        return listed(await mc.manage(name, server, rpc, [[p]]), p) === added
      },
    }),
  ),
  defineFunction({
    name: "$mcBan",
    tier: "admin",
    args: [arg.string(), arg.string(), arg.string().optional(), arg.string().optional()],
    run: async (_ctx, server, who, reason, duration) => {
      const p = player("$mcBan", who)
      const ban = { player: p, ...(reason?.trim() ? { reason } : {}), ...expires("$mcBan", duration) }
      return listed(await mc.manage("$mcBan", server, "bans/add", [[ban]]), p)
    },
  }),
  defineFunction({
    name: "$mcBanIp",
    tier: "admin",
    args: [arg.string(), arg.string(), arg.string().optional(), arg.string().optional()],
    run: async (_ctx, server, target, reason, duration) => {
      const t = target.trim()
      const who = isIP(t) ? { ip: t } : { player: player("$mcBanIp", t) }
      const ban = { ...who, ...(reason?.trim() ? { reason } : {}), ...expires("$mcBanIp", duration) }
      const list = await mc.manage("$mcBanIp", server, "ip_bans/add", [[ban]])
      return "ip" in who ? Array.isArray(list) && list.some((e) => obj(e).ip === t) : Array.isArray(list)
    },
  }),
  defineFunction({
    name: "$mcPardonIp",
    tier: "admin",
    args: [arg.string(), arg.string()],
    run: async (_ctx, server, ip) => {
      const t = ip.trim()
      if (!isIP(t)) throw new DefeatError(`$mcPardonIp: "${ip}" is not an IP address`)
      const list = await mc.manage("$mcPardonIp", server, "ip_bans/remove", [[t]])
      return Array.isArray(list) && !list.some((e) => obj(e).ip === t)
    },
  }),
  defineFunction({
    name: "$mcOp",
    tier: "admin",
    args: [arg.string(), arg.string(), arg.number().optional(), arg.bool().optional()],
    run: async (_ctx, server, who, level, bypass) => {
      if (level !== undefined && (!Number.isInteger(level) || level < 1 || level > 4))
        throw new DefeatError(`$mcOp: the level must be 1 to 4, got ${level}`)
      const p = player("$mcOp", who)
      const op = {
        player: p,
        ...(level === undefined ? {} : { permissionLevel: level }),
        ...(bypass === undefined ? {} : { bypassesPlayerLimit: bypass }),
      }
      return listed(await mc.manage("$mcOp", server, "operators/add", [[op]]), p)
    },
  }),
  defineFunction({
    name: "$mcKick",
    tier: "admin",
    args: [arg.string(), arg.string(), arg.string().optional()],
    run: async (_ctx, server, who, reason) => {
      const p = player("$mcKick", who)
      const kick = { player: p, ...(reason?.trim() ? { message: text(reason) } : {}) }
      return listed(await mc.manage("$mcKick", server, "players/kick", [[kick]]), p)
    },
  }),
  defineFunction({
    name: "$mcBroadcast",
    tier: "admin",
    args: [arg.string(), arg.string(), arg.bool().optional(), arg.string().optional().rest()],
    run: async (_ctx, server, msg, overlay, to) => {
      const players = to.flatMap((t) => t.split(",")).filter((t) => t.trim())
      const body = {
        message: text(msg),
        overlay: overlay ?? false,
        ...(players.length ? { receivingPlayers: players.map((t) => player("$mcBroadcast", t)) } : {}),
      }
      return (await mc.manage("$mcBroadcast", server, "server/system_message", [body])) === true
    },
  }),
  defineFunction({
    name: "$mcSave",
    tier: "admin",
    args: [arg.string(), arg.bool().optional()],
    run: async (_ctx, server, flush) => (await mc.manage("$mcSave", server, "server/save", [flush ?? false])) === true,
  }),
  defineFunction({
    name: "$mcStop",
    tier: "admin",
    args: [arg.string()],
    run: async (_ctx, server) => (await mc.manage("$mcStop", server, "server/stop")) === true,
  }),
  defineFunction({
    name: "$mcManage",
    tier: "admin",
    args: [arg.string(), arg.string(), arg.string().optional()],
    run: async (_ctx, server, rpc, params) => {
      let value: unknown
      if (params !== undefined)
        try {
          value = JSON.parse(params)
        } catch {
          throw new DefeatError(`$mcManage: the parameter is not JSON`)
        }
      return mc.manage("$mcManage", server, rpc, params === undefined ? undefined : [value])
    },
  }),
]

const functions = (mc: Minecraft) => [
  ...(
    [
      ["$mcStatus", "java"],
      ["$mcBedrockStatus", "bedrock"],
      ["$mcQuery", "query"],
    ] as const
  ).map(([name, kind]) =>
    defineFunction({
      name,
      args: [arg.string().optional(), arg.string().optional()],
      run: async (ctx, host, property) => pick(await mc.lookup(ctx, name, kind, host), property),
    }),
  ),
  defineFunction({
    name: "$mcOnline",
    args: [arg.string().optional()],
    run: async (ctx, host) => (await mc.lookup(ctx, "$mcOnline", "java", host)).online === true,
  }),
  defineFunction({
    name: "$mcPlayers",
    args: [arg.string().optional(), arg.string().optional()],
    run: async (ctx, host, separator) => {
      const sample = pick(await mc.lookup(ctx, "$mcPlayers", "java", host), "players.sample")
      const names = Array.isArray(sample) ? sample.map((p) => String((p as { name?: string }).name ?? "")) : []
      return separator === undefined ? names : names.join(separator)
    },
  }),
  defineFunction({
    name: "$mcUUID",
    args: [arg.string()],
    run: (_ctx, name) => mc.uuid(name.trim(), "$mcUUID"),
  }),
  defineFunction({
    name: "$mcUsername",
    args: [arg.string()],
    run: async (_ctx, uuid) => (await mc.profile(uuid.trim(), "$mcUsername"))?.name ?? null,
  }),
  defineFunction({
    name: "$mcProfile",
    args: [arg.string(), arg.string().optional()],
    run: async (_ctx, player, property) => pick(await mc.player(player, "$mcProfile"), property),
  }),
  defineFunction({
    name: "$mcSkin",
    args: [arg.string()],
    run: async (_ctx, player) => (await mc.player(player, "$mcSkin"))?.skin ?? null,
  }),
  ...(
    [
      ["$mcHead", "head", "https://mc-heads.net/avatar/{id}/{size}", 64],
      ["$mcBody", "body", "https://mc-heads.net/body/{id}/{size}", 128],
    ] as const
  ).map(([name, option, template, fallback]) =>
    defineFunction({
      name,
      args: [arg.string(), arg.number().optional()],
      run: async (_ctx, player, px) => {
        const s = size(name, px, fallback)
        const id = await mc.idOf(player, name)
        return id ? mc.render(mc.options[option] ?? template, id, s) : null
      },
    }),
  ),
  defineFunction({
    name: "$mcRcon",
    tier: "admin",
    args: [arg.string(), arg.string()],
    run: (_ctx, server, command) => mc.command("$mcRcon", server, command),
  }),
  ...management(mc),
]

export function defeatMinecraft(options: MinecraftOptions = {}): Extension & {
  minecraft: Minecraft
  destroy: (client: DefeatClient) => void
} {
  const minecraft = new Minecraft(options)
  return {
    minecraft,
    destroy: () => minecraft.close(),
    ...defineExtension({
      name: "@bydefeat/defeat.minecraft",
      functions: functions(minecraft),
      events: MINECRAFT_EVENTS,
      setup: (client) => minecraft.attach(client),
    }),
  }
}

export const definitions = (): Extension => defeatMinecraft()
