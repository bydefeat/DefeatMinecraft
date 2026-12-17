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
  bedrockStatus,
  javaStatus,
  MAX_COMMAND,
  parseAddress,
  queryStatus,
  rcon,
  resolveHost,
  type Status,
  srv,
} from "./protocol.js"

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

export const MINECRAFT_EVENTS = ["serverOnline", "serverOffline", "playerCountChange"]

export const MOJANG = {
  names: "https://api.mojang.com/users/profiles/minecraft/",
  profiles: "https://sessionserver.mojang.com/session/minecraft/profile/",
}

const PORTS: Record<Kind, number> = { java: 25565, bedrock: 19132, query: 25565 }
const NAME = /^\w{1,25}$/
const UUID = /^[0-9a-f]{32}$/i

const message = (e: unknown) => (e instanceof Error ? e.message : String(e))
const dashed = (id: string) =>
  `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`
const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
const https = (url: unknown) => (typeof url === "string" ? url.replace(/^http:/, "https:") : null)

class Cache<T> {
  private readonly map = new Map<string, { at: number; value: Promise<T> }>()
  private readonly ttl: number

  constructor(ttl: number) {
    this.ttl = ttl
  }

  get(key: string, load: () => Promise<T>): Promise<T> {
    const now = Date.now()
    const hit = this.map.get(key)
    if (hit && hit.at > now) return hit.value
    const value = load()
    if (this.ttl > 0) {
      this.map.delete(key)
      this.map.set(key, { at: now + this.ttl, value })
      if (this.map.size > 1000) this.map.delete(this.map.keys().next().value as string)
      value.catch(() => this.map.get(key)?.value === value && this.map.delete(key))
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
  private timer?: ReturnType<typeof setInterval>
  private polling = false

  constructor(options: MinecraftOptions = {}) {
    for (const [name, s] of Object.entries(options.servers ?? {})) {
      if (typeof s?.host !== "string" || !s.host) throw new DefeatError(`DefeatMinecraft: server ${name} needs a host`)
      if (s.rcon && typeof s.rcon.password !== "string")
        throw new DefeatError(`DefeatMinecraft: server ${name} needs an rcon password`)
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
    if (!this.options.watch) return
    this.timer = setInterval(() => void this.poll(), Math.max(10_000, this.options.watch))
    ;(this.timer as { unref?: () => void }).unref?.()
    void this.poll()
  }

  close(): void {
    clearInterval(this.timer)
    this.timer = undefined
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
