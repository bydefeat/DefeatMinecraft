import { afterEach, describe, expect, test } from "bun:test"
import { Buffer } from "node:buffer"
import { createSocket } from "node:dgram"
import { createServer, type Socket } from "node:net"
import { arg, Container, compile, DefeatClient, defineFunction, type MaybePromise, run } from "@bydefeat/defeatscript"
import { defeatMinecraft, legacy, type MinecraftOptions, MOJANG, readVarInt, strip, varint } from "@/index"

const real = globalThis.fetch
const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c()
  globalThis.fetch = real
})

const until = async (cond: () => unknown, ms = 3000) => {
  const end = Date.now() + ms
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out waiting")
    await Bun.sleep(5)
  }
}

const mcString = (s: string) => {
  const b = Buffer.from(s, "utf8")
  return Buffer.concat([Buffer.from(varint(b.length)), b])
}
const frame = (id: number, body: Uint8Array = new Uint8Array()) => {
  const inner = Buffer.concat([Buffer.from(varint(id)), body])
  return Buffer.concat([Buffer.from(varint(inner.length)), inner])
}

const listen = async (onData: (socket: Socket, all: Buffer) => void) => {
  const sockets = new Set<Socket>()
  let connections = 0
  const server = createServer((socket) => {
    connections++
    sockets.add(socket)
    socket.on("close", () => sockets.delete(socket))
    socket.on("error", () => {})
    let all = Buffer.alloc(0)
    socket.on("data", (d: Buffer) => {
      all = Buffer.concat([all, d])
      onData(socket, all)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const port = (server.address() as { port: number }).port
  const close = () =>
    new Promise<void>((resolve) => {
      for (const s of sockets) s.destroy()
      server.close(() => resolve())
    })
  cleanups.push(close)
  return { port, close, connections: () => connections }
}

const frames = (buf: Buffer) => {
  const out: { id: number; body: Buffer }[] = []
  let at = 0
  for (;;) {
    const head = readVarInt(buf, at)
    if (!head || buf.length < head[1] + head[0]) return out
    const body = buf.subarray(head[1], head[1] + head[0])
    const id = readVarInt(body, 0) as [number, number]
    out.push({ id: id[0], body: body.subarray(id[1]) })
    at = head[1] + head[0]
  }
}

const STATUS = {
  version: { name: "Paper §a1.21.4", protocol: 769 },
  players: {
    online: 2,
    max: 20,
    sample: [
      { name: "Alice", id: "a" },
      { name: "§cBob", id: "b" },
    ],
  },
  description: { text: "Hello ", color: "gold", extra: [{ text: "world", bold: true }] },
  favicon: "data:image/png;base64,AAAA",
  forgeData: { mods: [{ modId: "create", modmarker: "0.5" }] },
}

const javaServer = async (status: unknown = STATUS, write?: (socket: Socket, data: Buffer) => void) => {
  const seen: { host: string; port: number; protocol: number; next: number }[] = []
  const done = new WeakSet<Socket>()
  const pongs = new WeakSet<Socket>()
  const server = await listen((socket, all) => {
    const got = frames(all)
    if (got.length >= 2 && !done.has(socket)) {
      done.add(socket)
      const hs = got[0]?.body as Buffer
      const protocol = readVarInt(hs, 0) as [number, number]
      const len = readVarInt(hs, protocol[1]) as [number, number]
      const host = hs.toString("utf8", len[1], len[1] + len[0])
      const port = hs.readUInt16BE(len[1] + len[0])
      const next = (readVarInt(hs, len[1] + len[0] + 2) as [number, number])[0]
      seen.push({ host, port, protocol: protocol[0], next })
      const data = frame(0, mcString(typeof status === "string" ? status : JSON.stringify(status)))
      if (write) write(socket, data)
      else socket.write(data)
    }
    const ping = got[2]
    if (ping?.id === 1 && !pongs.has(socket)) {
      pongs.add(socket)
      socket.write(frame(1, ping.body))
    }
  })
  return { ...server, seen }
}

const MAGIC = Buffer.from("00ffff00fefefefefdfdfdfd12345678", "hex")

const udpServer = async (reply: (msg: Buffer) => Buffer | undefined) => {
  const socket = createSocket("udp4")
  socket.on("message", (msg, from) => {
    const out = reply(msg)
    if (out) socket.send(out, from.port, from.address)
  })
  await new Promise<void>((resolve) => socket.bind(0, "127.0.0.1", resolve))
  cleanups.push(() => new Promise<void>((resolve) => socket.close(() => resolve())))
  return socket.address().port
}

const bedrockReply = (text: string) => (msg: Buffer) => {
  if (msg[0] !== 0x01 || !msg.subarray(9, 25).equals(MAGIC)) return undefined
  const s = Buffer.from(text, "utf8")
  const out = Buffer.alloc(35 + s.length)
  out[0] = 0x1c
  msg.copy(out, 1, 1, 9)
  MAGIC.copy(out, 17)
  out.writeUInt16BE(s.length, 33)
  s.copy(out, 35)
  return out
}

const rconServer = async (password: string, output: (command: string) => string) => {
  const commands: string[] = []
  const handled = new WeakMap<Socket, number>()
  const send = (socket: Socket, id: number, type: number, body: string) => {
    const p = Buffer.from(body, "utf8")
    const b = Buffer.alloc(14 + p.length)
    b.writeInt32LE(10 + p.length, 0)
    b.writeInt32LE(id, 4)
    b.writeInt32LE(type, 8)
    p.copy(b, 12)
    socket.write(b)
  }
  const server = await listen((socket, all) => {
    let at = handled.get(socket) ?? 0
    while (all.length >= at + 4 && all.length >= at + 4 + all.readInt32LE(at)) {
      const len = all.readInt32LE(at)
      const id = all.readInt32LE(at + 4)
      const type = all.readInt32LE(at + 8)
      const body = all.toString("utf8", at + 12, at + 2 + len)
      at += 4 + len
      if (type === 3) {
        send(socket, id, 0, "")
        send(socket, body === password ? id : -1, 2, "")
      } else if (type === 2) {
        commands.push(body)
        const out = output(body)
        for (let i = 0; i < out.length || i === 0; i += 4096) send(socket, id, 0, out.slice(i, i + 4096))
      } else send(socket, id, 0, `Unknown request ${type.toString(16)}`)
    }
    handled.set(socket, at)
  })
  return { ...server, commands }
}

const freePort = async () => {
  const s = await listen(() => {})
  await s.close()
  return s.port
}

const setup = (options: MinecraftOptions = {}, extra: { sandbox?: boolean } = {}) => {
  const ext = defeatMinecraft(options)
  const events: string[] = []
  const client = new DefeatClient({
    token: "t",
    extensions: [ext],
    sandbox: extra.sandbox,
    functions: [
      defineFunction({
        name: "$record",
        args: [arg.string()],
        run: (_ctx, s) => {
          events.push(s)
        },
      }),
    ],
    commands: [
      { type: "serverOnline", code: "$record[online $event.server $event.players.online]" },
      { type: "serverOffline", code: "$record[offline $event.server]" },
      { type: "playerCountChange", code: "$record[count $event.server $event.previous $event.players.online]" },
    ],
  })
  ext.setup?.(client)
  cleanups.push(() => ext.destroy(client))
  const data = () => ({
    client,
    container: new Container(),
    message: { id: "m", channel_id: "c", author: { id: "u" } },
    args: [],
  })
  const exec = (code: string, allowPrivate = true) =>
    run(compile(code, client.registry), { data: data(), net: { allowPrivate } })
  const sandboxed = (code: string) => run(compile(code, client.registry, { sandbox: true }), client.runOptions(data()))
  return { ext, client, exec, sandboxed, events, mc: ext.minecraft }
}

const json = async (p: MaybePromise<string | null>) => JSON.parse((await p) ?? "null")

describe("wire helpers", () => {
  test("VarInt round trips at the edges", () => {
    for (const n of [0, 1, 127, 128, 255, 25565, 2097151, 2097152, 2147483647, -1, -2147483648]) {
      const bytes = varint(n)
      expect(bytes.length).toBeLessThanOrEqual(5)
      expect(readVarInt(Uint8Array.from(bytes), 0)).toEqual([n, bytes.length])
    }
    expect(varint(127)).toEqual([0x7f])
    expect(varint(128)).toEqual([0x80, 0x01])
    expect(varint(-1)).toEqual([0xff, 0xff, 0xff, 0xff, 0x0f])
    expect(readVarInt(Uint8Array.from([0x80, 0x80]), 0)).toBeUndefined()
    expect(() => readVarInt(Uint8Array.from([0xff, 0xff, 0xff, 0xff, 0xff, 0x01]), 0)).toThrow(/longer than 5/)
  })

  test("chat components become § codes and plain text", () => {
    const raw = legacy({ text: "A", color: "gold", bold: true, extra: [{ text: "B", color: "red" }, "C"] })
    expect(raw).toBe("§6§lA§c§lB§6§lC")
    expect(strip(raw)).toBe("ABC")
    expect(legacy("§aplain")).toBe("§aplain")
    expect(legacy({ text: "", extra: [{ text: "x" }, { text: "y", italic: true }, { text: "z" }] })).toBe("x§r§oy§rz")
  })
})

describe("java status", () => {
  test("reads a server with the handshake a client sends", async () => {
    const fake = await javaServer()
    const t = setup()
    const status = await json(t.exec(`$mcStatus[127.0.0.1:${fake.port}]`))
    expect(fake.seen[0]).toEqual({ host: "127.0.0.1", port: fake.port, protocol: -1, next: 1 })
    expect(status).toMatchObject({
      online: true,
      host: "127.0.0.1",
      port: fake.port,
      version: { name: "Paper 1.21.4", protocol: 769 },
      players: {
        online: 2,
        max: 20,
        sample: [
          { name: "Alice", id: "a" },
          { name: "Bob", id: "b" },
        ],
      },
      motd: { text: "Hello world", raw: "§6Hello §6§lworld" },
      favicon: "data:image/png;base64,AAAA",
      mods: [{ id: "create", version: "0.5" }],
    })
    expect(status.latency).toBeGreaterThanOrEqual(0)
    expect(await t.exec(`$mcStatus[127.0.0.1:${fake.port};players.max]`)).toBe("20")
    expect(await t.exec(`$mcOnline[127.0.0.1:${fake.port}]`)).toBe("true")
    expect(await t.exec(`$mcPlayers[127.0.0.1:${fake.port};, ]`)).toBe("Alice, Bob")
    expect(await json(t.exec(`$mcPlayers[127.0.0.1:${fake.port}]`))).toEqual(["Alice", "Bob"])
    expect(fake.connections()).toBe(1)
  })

  test("configured servers are the default and skip the address policy", async () => {
    const fake = await javaServer({ description: "§bplain", players: { online: 0, max: 5 }, version: { name: "1.8" } })
    const t = setup({ servers: { lobby: { host: "localhost", port: fake.port } } })
    expect(await t.exec("$mcStatus[;motd.text]", false)).toBe("plain")
    expect(await t.exec("$mcStatus[lobby;motd.raw]", false)).toBe("§bplain")
    expect(fake.seen[0]?.host).toBe("localhost")
  })

  test("fragmented responses are put back together", async () => {
    const fake = await javaServer(STATUS, (socket, data) => {
      let i = 0
      const next = () => {
        if (i >= data.length || socket.destroyed) return
        socket.write(data.subarray(i, i + 3))
        i += 3
        setTimeout(next, 1)
      }
      next()
    })
    const t = setup()
    expect(await t.exec(`$mcStatus[127.0.0.1:${fake.port};players.online]`)).toBe("2")
  })

  test("garbage, oversized and non-JSON answers are offline with a reason", async () => {
    const garbage = await javaServer(STATUS, (s) => s.write(Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff, 0xff])))
    const huge = await javaServer(STATUS, (s) => s.write(Buffer.from(varint(4 * 1024 * 1024))))
    const text = await javaServer("not json")
    const t = setup()
    expect(await json(t.exec(`$mcStatus[127.0.0.1:${garbage.port}]`))).toMatchObject({
      online: false,
      error: expect.stringMatching(/VarInt/),
    })
    expect(await t.exec(`$mcStatus[127.0.0.1:${huge.port};error]`)).toMatch(/packet of 4194304 bytes/)
    expect(await t.exec(`$mcStatus[127.0.0.1:${text.port};error]`)).toMatch(/not JSON/)
  })

  test("a silent server times out and a closed port is offline", async () => {
    const silent = await listen(() => {})
    const closed = await freePort()
    const t = setup({ timeout: 200 })
    const started = Date.now()
    expect(await t.exec(`$mcStatus[127.0.0.1:${silent.port};error]`)).toBe("timed out")
    expect(Date.now() - started).toBeLessThan(2000)
    expect(await t.exec(`$mcOnline[127.0.0.1:${closed}]`)).toBe("false")
  })

  test("status is cached for statusTTL", async () => {
    const fake = await javaServer()
    const cached = setup()
    await cached.exec(`$mcStatus[127.0.0.1:${fake.port}]`)
    await cached.exec(`$mcStatus[127.0.0.1:${fake.port}]`)
    expect(fake.connections()).toBe(1)
    const fresh = setup({ statusTTL: 0 })
    await fresh.exec(`$mcStatus[127.0.0.1:${fake.port}]`)
    await fresh.exec(`$mcStatus[127.0.0.1:${fake.port}]`)
    expect(fake.connections()).toBe(3)
  })

  test("a request in progress is shared past statusTTL, expired statuses are dropped", async () => {
    const slow = await javaServer(STATUS, (s, d) => setTimeout(() => s.write(d), 400))
    const t = setup({ statusTTL: 200 })
    const first = t.exec(`$mcStatus[127.0.0.1:${slow.port}]`)
    await Bun.sleep(250)
    await Promise.all([first, t.exec(`$mcStatus[127.0.0.1:${slow.port}]`)])
    expect(slow.connections()).toBe(1)
    const fast = await javaServer()
    await t.exec(`$mcStatus[127.0.0.1:${fast.port}]`)
    expect((t.mc as unknown as { status: { map: Map<string, unknown> } }).status.map.size).toBe(1)
  })

  test("bad addresses are errors", async () => {
    const t = setup()
    await expect(t.exec("$mcStatus[bad host!]")).rejects.toThrow(/not a server address/)
    await expect(t.exec("$mcStatus[example.com:70000]")).rejects.toThrow(/out of range/)
    await expect(t.exec("$mcStatus")).rejects.toThrow(/needs a server address/)
  })
})

describe("bedrock and query", () => {
  test("reads a Bedrock server over RakNet", async () => {
    const port = await udpServer(
      bedrockReply("MCPE;§aMy Server;712;1.21.40;3;10;123456789;Bedrock level;Survival;1;19132;19133;"),
    )
    const t = setup()
    expect(await json(t.exec(`$mcBedrockStatus[127.0.0.1:${port}]`))).toMatchObject({
      online: true,
      edition: "MCPE",
      motd: { text: "My Server", raw: "§aMy Server" },
      version: { name: "1.21.40", protocol: 712 },
      players: { online: 3, max: 10 },
      serverId: "123456789",
      map: "Bedrock level",
      gamemode: "Survival",
    })
  })

  test("a lost Bedrock ping is sent again", async () => {
    let n = 0
    const reply = bedrockReply("MCPE;Lossy;712;1.21.40;0;10;1;w;Survival;1;")
    const port = await udpServer((msg) => (++n === 1 ? undefined : reply(msg)))
    const t = setup()
    const status = await json(t.exec(`$mcBedrockStatus[127.0.0.1:${port}]`))
    expect(status.motd.text).toBe("Lossy")
    expect(status.latency).toBeLessThan(500)
    expect(n).toBeGreaterThanOrEqual(2)
  })

  test("an IPv4-mapped IPv6 address gets its UDP answer", async () => {
    const port = await udpServer(bedrockReply("MCPE;Mapped;712;1.21.40;0;10;1;w;Survival;1;"))
    const t = setup({ timeout: 1500 })
    expect(await t.exec(`$mcBedrockStatus[[::ffff:127.0.0.1]:${port};motd.text]`)).toBe("Mapped")
  })

  test("Query reads the full stat", async () => {
    const challenge = 9513307
    const port = await udpServer((msg) => {
      if (msg[0] !== 0xfe || msg[1] !== 0xfd) return undefined
      const session = msg.subarray(3, 7)
      if (msg[2] === 9) return Buffer.concat([Buffer.from([9]), session, Buffer.from(`${challenge}\0`, "latin1")])
      if (msg[2] !== 0 || msg.readInt32BE(7) !== challenge) return undefined
      const kv = {
        hostname: "§eA Query server",
        gametype: "SMP",
        game_id: "MINECRAFT",
        version: "1.21.4",
        plugins: "Paper on 1.21.4: WorldEdit 7.3; EssentialsX 2.20",
        map: "world",
        numplayers: "2",
        maxplayers: "50",
        hostport: "25565",
        hostip: "10.0.0.1",
      }
      const body = Object.entries(kv)
        .map(([k, v]) => `${k}\0${v}\0`)
        .join("")
      return Buffer.concat([
        Buffer.from([0]),
        session,
        Buffer.from("splitnum\0\x80\0", "latin1"),
        Buffer.from(`${body}\0`, "utf8"),
        Buffer.from("\x01player_\0\0", "latin1"),
        Buffer.from("Alice\0Bob\0\0", "utf8"),
      ])
    })
    const t = setup()
    expect(await json(t.exec(`$mcQuery[127.0.0.1:${port}]`))).toMatchObject({
      online: true,
      motd: { text: "A Query server" },
      gametype: "SMP",
      version: "1.21.4",
      software: "Paper on 1.21.4",
      plugins: ["WorldEdit 7.3", "EssentialsX 2.20"],
      map: "world",
      players: { online: 2, max: 50, list: ["Alice", "Bob"] },
    })
  })

  test("Query on a server without it is offline after the timeout", async () => {
    const port = await udpServer(() => undefined)
    const t = setup({ timeout: 200 })
    expect(await t.exec(`$mcQuery[127.0.0.1:${port};online]`)).toBe("false")
  })
})

describe("rcon", () => {
  test("runs a command and joins a multi-packet answer", async () => {
    const long = "x".repeat(9000)
    const fake = await rconServer("pw", (c) => (c === "long" ? long : `§aran ${c}`))
    const t = setup({ servers: { main: { host: "127.0.0.1", port: 1, rcon: { port: fake.port, password: "pw" } } } })
    expect(await t.exec("$mcRcon[main;say hi]")).toBe("ran say hi")
    expect(await t.exec("$mcRcon[;long]")).toBe(long)
    expect(fake.commands).toEqual(["say hi", "long"])
  })

  test("a wrong password, unknown servers and long commands are errors", async () => {
    const fake = await rconServer("pw", () => "")
    const t = setup({ servers: { main: { host: "127.0.0.1", rcon: { port: fake.port, password: "nope" } } } })
    await expect(t.exec("$mcRcon[main;list]")).rejects.toThrow(/password was refused/)
    await expect(t.exec("$mcRcon[other;list]")).rejects.toThrow(/other has no rcon/)
    await expect(t.exec(`$mcRcon[main;${"a".repeat(1500)}]`)).rejects.toThrow(/over 1446 bytes/)
    expect(fake.commands).toEqual([])
    await expect(setup().exec("$mcRcon[;list]")).rejects.toThrow(/no server has rcon/)
  })

  test("an answer over 1 MiB is an error", async () => {
    const fake = await rconServer("pw", () => "x".repeat(3 * 1024 * 1024))
    const t = setup({ servers: { main: { host: "127.0.0.1", rcon: { port: fake.port, password: "pw" } } } })
    await expect(t.exec("$mcRcon[main;dump]")).rejects.toThrow(/over 1048576 bytes/)
  })
})

describe("sandbox", () => {
  test("script addresses must be public, configured servers are allowed", async () => {
    const fake = await javaServer()
    const t = setup({ servers: { local: { host: "127.0.0.1", port: fake.port } } }, { sandbox: true })
    for (const code of [
      `$mcStatus[127.0.0.1:${fake.port}]`,
      "$mcStatus[localhost]",
      "$mcBedrockStatus[[::1]:19132]",
      "$mcQuery[10.0.0.5]",
      "$mcOnline[192.168.1.10:25565]",
      "$mcStatus[[::ffff:127.0.0.1]:25565]",
      "$mcStatus[[::ffff:7f00:1]]",
      "$mcBedrockStatus[::127.0.0.1]",
      "$mcQuery[[64:ff9b::a00:1]]",
      "$mcStatus[[fe80::1%25eth0]]",
      "$mcStatus[localhost.:25565]",
    ])
      await expect(t.sandboxed(code)).rejects.toThrow(/private or local address/)
    expect(fake.connections()).toBe(0)
    expect(await t.sandboxed("$mcStatus[local;players.online]")).toBe("2")
  })

  test("RCON is admin and refused under sandbox", () => {
    const t = setup({}, { sandbox: true })
    expect(() => compile("$mcRcon[main;list]", t.client.registry, { sandbox: true })).toThrow(
      /disabled in sandbox mode/,
    )
    for (const code of ["$mcStatus[a.b]", "$mcUUID[x]", "$mcHead[x]", "$mcQuery[a.b]", "$mcBedrockStatus[a.b]"])
      expect(() => compile(code, t.client.registry, { sandbox: true })).not.toThrow()
  })
})

const ID = "069a79f444e94726a5befca90e38aaf5"
const textures = btoa(
  JSON.stringify({
    textures: {
      SKIN: { url: "http://textures.minecraft.net/texture/skin", metadata: { model: "slim" } },
      CAPE: { url: "http://textures.minecraft.net/texture/cape" },
    },
  }),
)

const fakeMojang = () => {
  const calls: string[] = []
  const state = { limited: false }
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input)
    calls.push(url)
    if (state.limited) return new Response("{}", { status: 429 })
    if (url === `${MOJANG.names}Notch`) return Response.json({ id: ID, name: "Notch" })
    if (url === `${MOJANG.profiles}${ID}`)
      return Response.json({ id: ID, name: "Notch", properties: [{ name: "textures", value: textures }] })
    return new Response(JSON.stringify({ errorMessage: "not found" }), { status: 404 })
  }) as typeof fetch
  return { calls, state }
}

describe("profiles", () => {
  test("names, UUIDs, skins and heads", async () => {
    const m = fakeMojang()
    const t = setup()
    const dashed = "069a79f4-44e9-4726-a5be-fca90e38aaf5"
    expect(await t.exec("$mcUUID[Notch]")).toBe(dashed)
    expect(await t.exec(`$mcUsername[${dashed}]`)).toBe("Notch")
    expect(await json(t.exec("$mcProfile[Notch]"))).toEqual({
      uuid: dashed,
      id: ID,
      name: "Notch",
      skin: "https://textures.minecraft.net/texture/skin",
      cape: "https://textures.minecraft.net/texture/cape",
      model: "slim",
      head: `https://mc-heads.net/avatar/${ID}/64`,
      body: `https://mc-heads.net/body/${ID}/128`,
    })
    expect(await t.exec("$mcSkin[notch]")).toBe("https://textures.minecraft.net/texture/skin")
    expect(await t.exec("$mcProfile[Notch;model]")).toBe("slim")
    expect(m.calls).toEqual([`${MOJANG.names}Notch`, `${MOJANG.profiles}${ID}`])
    expect(await t.exec(`$mcHead[${ID};32]`)).toBe(`https://mc-heads.net/avatar/${ID}/32`)
    expect(await t.exec("$mcBody[Notch]")).toBe(`https://mc-heads.net/body/${ID}/128`)
    expect(m.calls.length).toBe(2)
    await expect(t.exec("$mcHead[Notch;4]")).rejects.toThrow(/size must be 8 to 512/)
    const crafatar = setup({ head: "https://crafatar.com/avatars/{uuid}?size={size}&overlay" })
    expect(await crafatar.exec(`$mcHead[${dashed};100]`)).toBe(
      `https://crafatar.com/avatars/${dashed}?size=100&overlay`,
    )
  })

  test("unknown players are empty, bad input is an error", async () => {
    const m = fakeMojang()
    const t = setup()
    expect(await t.exec("$mcUUID[nobody_here]")).toBe("")
    expect(await t.exec("$mcSkin[nobody_here]")).toBe("")
    expect(await t.exec("$mcHead[nobody_here]")).toBe("")
    expect(await t.exec(`$mcUsername[${"0".repeat(32)}]`)).toBe("")
    expect(m.calls.filter((c) => c.endsWith("nobody_here")).length).toBe(1)
    await expect(t.exec("$mcUUID[not/a/name]")).rejects.toThrow(/not a Minecraft username/)
    await expect(t.exec("$mcUsername[1234]")).rejects.toThrow(/not a UUID/)
  })

  test("429 is a clear error and is not cached", async () => {
    const m = fakeMojang()
    m.state.limited = true
    const t = setup()
    await expect(t.exec("$mcUUID[Notch]")).rejects.toThrow(/\$mcUUID: Mojang's rate limit was reached/)
    m.state.limited = false
    expect(await t.exec("$mcUUID[Notch]")).toBe("069a79f4-44e9-4726-a5be-fca90e38aaf5")
    expect(m.calls.length).toBe(2)
  })

  test("profileTTL 0 turns the cache off", async () => {
    const m = fakeMojang()
    const t = setup({ profileTTL: 0 })
    await t.exec("$mcUUID[Notch]")
    await t.exec("$mcUUID[Notch]")
    expect(m.calls.length).toBe(2)
  })
})

describe("watch", () => {
  test("polls configured servers and emits changes", async () => {
    let online = 2
    const fake = await javaServer({
      get players() {
        return { online, max: 10 }
      },
    })
    const closed = await freePort()
    const t = setup({
      statusTTL: 0,
      servers: { hub: { host: "127.0.0.1", port: fake.port }, down: { host: "127.0.0.1", port: closed } },
    })
    await t.mc.poll()
    expect(t.events).toEqual([])
    online = 5
    await t.mc.poll()
    await until(() => t.events.length === 1)
    expect(t.events).toEqual(["count hub 2 5"])
    await fake.close()
    await t.mc.poll()
    await until(() => t.events.length === 2)
    expect(t.events[1]).toBe("offline hub")
    const back = await javaServer({ players: { online: 1, max: 10 } })
    t.mc.options.servers = { hub: { host: "127.0.0.1", port: back.port } }
    await t.mc.poll()
    await until(() => t.events.length === 3)
    expect(t.events[2]).toBe("online hub 1")
  })

  test("a poll still running at destroy emits nothing", async () => {
    let online = 1
    const fake = await javaServer({
      get players() {
        return { online, max: 10 }
      },
    })
    const t = setup({ statusTTL: 0, servers: { hub: { host: "127.0.0.1", port: fake.port } } })
    await t.mc.poll()
    online = 4
    const polling = t.mc.poll()
    t.ext.destroy(t.client)
    await polling
    await Bun.sleep(50)
    expect(t.events).toEqual([])
  })
})

const SECRET = `${"Abc123".repeat(6)}Ab12`
type P = { id: string; name: string }
const KNOWN: P[] = [
  { id: "069a79f4-44e9-4726-a5be-fca90e38aaf5", name: "Notch" },
  { id: "853c80ef-3c37-49fd-aa49-938b674adae6", name: "jeb_" },
  { id: "00000000-0000-0000-0000-00000000a11c", name: "Alice" },
]

const managementServer = async (opts: { legacy?: boolean } = {}) => {
  const calls: { method: string; params?: unknown }[] = []
  const sockets = new Set<import("bun").ServerWebSocket<unknown>>()
  const auths: (string | null)[] = []
  let connections = 0
  const find = (p: unknown) => {
    const o = p as { id?: string; name?: string }
    return KNOWN.find((k) => k.id === o.id || k.name.toLowerCase() === o.name?.toLowerCase())
  }
  const state = {
    allowlist: [] as P[],
    bans: [] as { player: P; reason?: string; source: string; expires?: string }[],
    ip_bans: [] as { ip: string; reason?: string; source: string; expires?: string }[],
    operators: [] as { player: P; permissionLevel: number; bypassesPlayerLimit: boolean }[],
    players: [KNOWN[2] as P],
    settings: { motd: "A Minecraft Server", max_players: 20, difficulty: "normal", use_allowlist: false } as Record<
      string,
      unknown
    >,
    gamerules: [
      { key: "minecraft:keep_inventory", value: opts.legacy ? "false" : false, type: "boolean" },
      { key: "minecraft:random_tick_speed", value: opts.legacy ? "3" : 3, type: "integer" },
    ],
    silent: false,
  }
  const handle = (method: string, params: unknown[] | undefined): [unknown] | [number, string, string?] => {
    const one = params?.[0]
    const many = (Array.isArray(one) ? one : []) as Record<string, unknown>[]
    switch (method) {
      case "rpc.discover":
        return [{ openrpc: "1.3.2", info: { title: "Minecraft Server JSON-RPC", version: "3.1.0" }, methods: [] }]
      case "minecraft:server/status":
        return [{ started: true, players: state.players, version: { name: "26.4.1", protocol: 775 } }]
      case "minecraft:players":
        return [state.players]
      case "minecraft:allowlist":
      case "minecraft:bans":
      case "minecraft:ip_bans":
      case "minecraft:operators":
        return [state[method.slice(10) as "allowlist"]]
      case "minecraft:allowlist/add":
        for (const p of many.map(find)) if (p && !state.allowlist.includes(p)) state.allowlist.push(p)
        return [state.allowlist]
      case "minecraft:allowlist/remove":
        state.allowlist = state.allowlist.filter((p) => !many.some((m) => find(m) === p))
        return [state.allowlist]
      case "minecraft:bans/add":
        for (const b of many) {
          const p = find(b.player)
          if (p) state.bans.push({ source: "Management server", ...b, player: p })
        }
        return [state.bans]
      case "minecraft:bans/remove":
        state.bans = state.bans.filter((b) => !many.some((m) => find(m) === b.player))
        return [state.bans]
      case "minecraft:ip_bans/add":
        for (const b of many) {
          const ip = b.ip ?? (find(b.player) && state.players.includes(find(b.player) as P) ? "10.0.0.7" : undefined)
          if (typeof ip === "string") state.ip_bans.push({ source: "Management server", ...b, ip } as never)
        }
        return [state.ip_bans]
      case "minecraft:ip_bans/remove":
        state.ip_bans = state.ip_bans.filter((b) => !(one as string[]).includes(b.ip))
        return [state.ip_bans]
      case "minecraft:operators/add":
        for (const o of many) {
          const p = find(o.player)
          if (p)
            state.operators.push({
              player: p,
              permissionLevel: (o.permissionLevel as number) ?? 4,
              bypassesPlayerLimit: (o.bypassesPlayerLimit as boolean) ?? false,
            })
        }
        return [state.operators]
      case "minecraft:operators/remove":
        state.operators = state.operators.filter((o) => !many.some((m) => find(m) === o.player))
        return [state.operators]
      case "minecraft:players/kick": {
        const kicked = many.map((k) => find(k.player)).filter((p) => p && state.players.includes(p)) as P[]
        state.players = state.players.filter((p) => !kicked.includes(p))
        return [kicked]
      }
      case "minecraft:server/save":
      case "minecraft:server/stop":
      case "minecraft:server/system_message":
        return [true]
      case "minecraft:gamerules":
        return [state.gamerules]
      case "minecraft:gamerules/update": {
        const u = one as { key: string; value: unknown }
        const r = state.gamerules.find((g) => g.key === u.key)
        if (!r || (opts.legacy ? typeof u.value !== "string" : typeof u.value === "string"))
          return [-32602, "Invalid params", `Invalid parameter invocation ${method}`]
        r.value = u.value as never
        return [r]
      }
      case "minecraft:slow":
        return [0, "slow"]
    }
    const setting = /^minecraft:serversettings\/(\w+?)(\/set)?$/.exec(method)
    if (setting?.[1] && setting[1] in state.settings) {
      if (setting[2]) state.settings[setting[1]] = one
      return [state.settings[setting[1]]]
    }
    return [-32601, "Method not found"]
  }
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req, srv) {
      auths.push(req.headers.get("authorization"))
      if (req.headers.get("authorization") !== `Bearer ${SECRET}`)
        return new Response('{"error":"Invalid API key"}', { status: 401 })
      connections++
      return srv.upgrade(req) ? undefined : new Response("upgrade", { status: 400 })
    },
    websocket: {
      open: (ws) => void sockets.add(ws),
      close: (ws) => void sockets.delete(ws),
      message(ws, raw) {
        const m = JSON.parse(String(raw))
        calls.push(m.params === undefined ? { method: m.method } : { method: m.method, params: m.params })
        if (state.silent) return
        const out = handle(m.method, m.params)
        if (out.length === 1) ws.send(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: out[0] }))
        else if (out[1] !== "slow")
          ws.send(JSON.stringify({ jsonrpc: "2.0", id: m.id, error: { code: out[0], message: out[1], data: out[2] } }))
      },
    },
  })
  const notify = (method: string, param?: unknown) => {
    const body = { jsonrpc: "2.0", method: `minecraft:notification/${method}`, id: null }
    for (const ws of sockets) ws.send(JSON.stringify(param === undefined ? body : { ...body, params: [param] }))
  }
  const stop = () => server.stop(true)
  cleanups.push(stop)
  return {
    port: server.port as number,
    calls,
    auths,
    state,
    notify,
    stop,
    drop: () => {
      for (const ws of sockets) ws.terminate()
    },
    sockets: () => sockets.size,
    connections: () => connections,
  }
}

const managed = (port: number, extra: Partial<MinecraftOptions> = {}, sandbox = false) =>
  setup(
    {
      timeout: 1000,
      servers: { main: { host: "127.0.0.1", port: 1, management: { port, secret: SECRET } } },
      ...extra,
    },
    { sandbox },
  )

describe("management protocol", () => {
  test("reads state, lists and settings over one authenticated connection", async () => {
    const fake = await managementServer()
    const t = managed(fake.port)
    expect(await t.exec("$mcServerState[;version.name]")).toBe("26.4.1")
    expect(await t.exec("$mcServerState[main;started]")).toBe("true")
    expect(await t.exec("$mcList[main;players;, ]")).toBe("Alice")
    expect(await t.exec("$mcSetting[main;motd]")).toBe("A Minecraft Server")
    expect(await t.exec("$mcSetting[;max_players]")).toBe("20")
    expect(await t.exec("$mcGamerule[main;keepInventory]")).toBe("false")
    expect(await t.exec("$mcGamerule[main;random_tick_speed]")).toBe("3")
    expect(await t.exec("$mcGamerule[main;nope]")).toBe("")
    expect(fake.connections()).toBe(1)
    expect(new Set(fake.auths)).toEqual(new Set([`Bearer ${SECRET}`]))
    expect(fake.calls.map((c) => c.method)).toEqual([
      "minecraft:server/status",
      "minecraft:server/status",
      "minecraft:players",
      "minecraft:serversettings/motd",
      "minecraft:serversettings/max_players",
      "minecraft:gamerules",
      "minecraft:gamerules",
      "minecraft:gamerules",
    ])
    expect(fake.calls.every((c) => c.params === undefined)).toBe(true)
  })

  test("every write sends the protocol's own parameters", async () => {
    const fake = await managementServer()
    const t = managed(fake.port)
    expect(await t.exec("$mcAllow[main;Notch]")).toBe("true")
    expect(await t.exec("$mcAllow[main;853c80ef3c3749fdaa49938b674adae6]")).toBe("true")
    expect(await t.exec("$mcAllow[main;Nobody]")).toBe("false")
    expect(await t.exec("$mcList[main;allowlist;,]")).toBe("Notch,jeb_")
    expect(await t.exec("$mcDisallow[main;notch]")).toBe("true")
    expect(await t.exec("$mcBan[main;jeb_;griefing;7d]")).toBe("true")
    expect(await t.exec("$mcList[main;bans]")).toBe('["jeb_"]')
    expect(await t.exec("$mcPardon[main;jeb_]")).toBe("true")
    expect(await t.exec("$mcBanIp[main;203.0.113.9;spam]")).toBe("true")
    expect(await t.exec("$mcBanIp[main;Alice]")).toBe("true")
    expect(await t.exec("$mcPardonIp[main;203.0.113.9]")).toBe("true")
    expect(await t.exec("$mcOp[main;Notch;2;true]")).toBe("true")
    expect(await t.exec("$mcDeop[main;Notch]")).toBe("true")
    expect(await t.exec("$mcKick[main;Alice;Be right back]")).toBe("true")
    expect(await t.exec("$mcKick[main;Alice]")).toBe("false")
    expect(await t.exec("$mcBroadcast[main;Restart in 5 minutes]")).toBe("true")
    expect(await t.exec("$mcBroadcast[main;Hi;true;Notch,jeb_;Alice]")).toBe("true")
    expect(await t.exec("$mcSave[main;true]")).toBe("true")
    expect(await t.exec("$mcSetSetting[main;motd;  Welcome!]")).toBe("  Welcome!")
    expect(await t.exec("$mcSetSetting[main;use_allowlist;on]")).toBe("true")
    expect(await t.exec("$mcSetSetting[main;max_players;50]")).toBe("50")
    expect(await t.exec("$mcSetSetting[main;difficulty;Hard]")).toBe("hard")
    expect(await t.exec("$mcSetGamerule[main;keep_inventory;true]")).toBe("true")
    expect(await t.exec("$mcSetGamerule[main;randomTickSpeed;10]")).toBe("10")
    expect(await t.exec("$mcStop[main]")).toBe("true")
    const sent = Object.fromEntries(fake.calls.filter((c) => c.params !== undefined).map((c) => [c.method, c.params]))
    const ban = (sent["minecraft:bans/add"] as { expires: string }[][])[0]?.[0] as { expires: string }
    expect(Date.parse(ban.expires) - Date.now()).toBeGreaterThan(7 * 86_400_000 - 60_000)
    expect(sent).toEqual({
      "minecraft:allowlist/add": [[{ name: "Nobody" }]],
      "minecraft:allowlist/remove": [[{ name: "notch" }]],
      "minecraft:bans/add": [[{ player: { name: "jeb_" }, reason: "griefing", expires: ban.expires }]],
      "minecraft:bans/remove": [[{ name: "jeb_" }]],
      "minecraft:ip_bans/add": [[{ player: { name: "Alice" } }]],
      "minecraft:ip_bans/remove": [["203.0.113.9"]],
      "minecraft:operators/add": [[{ player: { name: "Notch" }, permissionLevel: 2, bypassesPlayerLimit: true }]],
      "minecraft:operators/remove": [[{ name: "Notch" }]],
      "minecraft:players/kick": [[{ player: { name: "Alice" } }]],
      "minecraft:server/system_message": [
        {
          message: { literal: "Hi" },
          overlay: true,
          receivingPlayers: [{ name: "Notch" }, { name: "jeb_" }, { name: "Alice" }],
        },
      ],
      "minecraft:server/save": [true],
      "minecraft:serversettings/motd/set": ["  Welcome!"],
      "minecraft:serversettings/use_allowlist/set": [true],
      "minecraft:serversettings/max_players/set": [50],
      "minecraft:serversettings/difficulty/set": ["hard"],
      "minecraft:gamerules/update": [{ key: "minecraft:random_tick_speed", value: 10 }],
    })
    const first = (m: string) => fake.calls.find((c) => c.method === m)?.params
    expect(first("minecraft:allowlist/add")).toEqual([[{ name: "Notch" }]])
    expect(fake.calls.filter((c) => c.method === "minecraft:allowlist/add")[1]?.params).toEqual([
      [{ id: "853c80ef-3c37-49fd-aa49-938b674adae6" }],
    ])
    expect(first("minecraft:ip_bans/add")).toEqual([[{ ip: "203.0.113.9", reason: "spam" }]])
    expect(first("minecraft:players/kick")).toEqual([
      [{ player: { name: "Alice" }, message: { literal: "Be right back" } }],
    ])
    expect(first("minecraft:server/system_message")).toEqual([
      { message: { literal: "Restart in 5 minutes" }, overlay: false },
    ])
    expect(first("minecraft:gamerules/update")).toEqual([{ key: "minecraft:keep_inventory", value: true }])
    expect(fake.calls.find((c) => c.method === "minecraft:server/stop")).toEqual({ method: "minecraft:server/stop" })
  })

  test("1.21.9 and 1.21.10 game rules are set as text", async () => {
    const fake = await managementServer({ legacy: true })
    const t = managed(fake.port)
    expect(await t.exec("$mcSetGamerule[main;keep_inventory;yes]")).toBe("true")
    expect(await t.exec("$mcSetGamerule[main;random_tick_speed;5]")).toBe("5")
    expect(fake.calls.filter((c) => c.method === "minecraft:gamerules/update").map((c) => c.params)).toEqual([
      [{ key: "minecraft:keep_inventory", value: "true" }],
      [{ key: "minecraft:random_tick_speed", value: "5" }],
    ])
  })

  test("$mcManage calls any method, errors carry the server's message", async () => {
    const fake = await managementServer()
    const t = managed(fake.port)
    expect(await t.exec("$mcManage[main;rpc.discover]")).toContain('"openrpc":"1.3.2"')
    expect(await t.exec('$mcManage[main;allowlist/add;[{"name":"Notch"}]]')).toContain('"name":"Notch"')
    expect(await t.exec("$mcManage[main;minecraft:allowlist]")).toContain("Notch")
    await expect(t.exec("$mcManage[main;nope]")).rejects.toThrow("$mcManage: main: Method not found")
    await expect(t.exec("$mcManage[main;allowlist/add;{nope]")).rejects.toThrow(/not JSON/)
    await expect(t.exec("$mcSetGamerule[main;nope;1]")).rejects.toThrow(/no game rule "nope"/)
    await expect(t.exec("$mcSetGamerule[main;keep_inventory;maybe]")).rejects.toThrow(/true or false/)
    await expect(t.exec("$mcSetSetting[main;max_players;lots]")).rejects.toThrow(/whole number/)
    await expect(t.exec("$mcOp[main;Notch;7]")).rejects.toThrow(/level must be 1 to 4/)
    await expect(t.exec("$mcBan[main;Notch;x;soon]")).rejects.toThrow(/not a duration/)
    await expect(t.exec("$mcAllow[main;not a name]")).rejects.toThrow(/not a Minecraft username or UUID/)
    await expect(t.exec("$mcPardonIp[main;Notch]")).rejects.toThrow(/not an IP address/)
    await expect(t.exec("$mcManage[main;slow]")).rejects.toThrow("$mcManage: main: timed out")
    expect(() => compile("$mcSetting[main;nope]", t.client.registry)).toThrow()
    await expect(t.exec("$mcList[other;players]")).rejects.toThrow(/other has no management/)
    await expect(setup().exec("$mcList[;players]")).rejects.toThrow(/no server has management/)
  })

  test("a wrong secret, a closed port and a bad secret in the options are clear errors", async () => {
    const fake = await managementServer()
    const t = setup({
      servers: { main: { host: "127.0.0.1", management: { port: fake.port, secret: SECRET.replace("A", "B") } } },
    })
    await expect(t.exec("$mcServerState[main]")).rejects.toThrow(
      /could not connect, check the port, the secret and tls/,
    )
    expect(fake.connections()).toBe(0)
    const closed = await freePort()
    await expect(managed(closed).exec("$mcServerState")).rejects.toThrow(/main: could not connect/)
    expect(() =>
      defeatMinecraft({ servers: { m: { host: "x", management: { port: 25585, secret: "short" } } } }),
    ).toThrow(/40 letters and digits/)
    expect(() => defeatMinecraft({ servers: { m: { host: "x", management: { port: 0, secret: SECRET } } } })).toThrow(
      /management port/,
    )
  })

  test("notifications become events, the link comes back after a drop", async () => {
    const fake = await managementServer()
    const ext = defeatMinecraft({
      timeout: 1000,
      servers: { main: { host: "127.0.0.1", management: { port: fake.port, secret: SECRET } } },
    })
    const seen: string[] = []
    const client = new DefeatClient({
      token: "t",
      extensions: [ext],
      functions: [
        defineFunction({
          name: "$record",
          args: [arg.string()],
          run: (_ctx, s) => {
            seen.push(s)
          },
        }),
      ],
      commands: [
        { type: "playerJoin", code: "$record[join $event.server $event.player.name]" },
        { type: "playerLeave", code: "$record[leave $event.player.id]" },
        { type: "serverHeartbeat", code: "$record[beat $event.status.started]" },
        { type: "operatorAdd", code: "$record[op $event.operator.player.name $event.operator.permissionLevel]" },
        { type: "banAdd", code: "$record[ban $event.ban.player.name $event.ban.reason]" },
        { type: "ipBanRemove", code: "$record[unbanip $event.ip]" },
        { type: "gameruleChange", code: "$record[rule $event.gamerule.key $event.gamerule.value]" },
        { type: "serverStopping", code: "$record[stopping $event.server]" },
        { type: "worldUpgradeProgress", code: "$record[upgrade $event.progress]" },
      ],
    })
    ext.setup?.(client)
    cleanups.push(() => ext.destroy(client))
    await until(() => fake.sockets() === 1)
    fake.notify("players/joined", { id: "x", name: "Notch" })
    fake.notify("players/left", { id: "069a79f4-44e9-4726-a5be-fca90e38aaf5", name: "Notch" })
    fake.notify("server/status", { started: true, players: [], version: { name: "26.4.1", protocol: 775 } })
    fake.notify("operators/added", { player: { name: "jeb_" }, permissionLevel: 4, bypassesPlayerLimit: false })
    fake.notify("bans/added", { player: { name: "Bob" }, reason: "spam", source: "Server" })
    fake.notify("ip_bans/removed", "203.0.113.9")
    fake.notify("gamerules/updated", { key: "minecraft:keep_inventory", value: true, type: "boolean" })
    fake.notify("world/upgrade_progress", 0.5)
    fake.notify("unknown/thing", 1)
    await until(() => seen.length === 8)
    expect(seen).toEqual([
      "join main Notch",
      "leave 069a79f4-44e9-4726-a5be-fca90e38aaf5",
      "beat true",
      "op jeb_ 4",
      "ban Bob spam",
      "unbanip 203.0.113.9",
      "rule minecraft:keep_inventory true",
      "upgrade 0.5",
    ])
    fake.drop()
    await until(() => fake.sockets() === 0)
    await until(() => fake.sockets() === 1, 5000)
    expect(fake.connections()).toBe(2)
    fake.notify("server/stopping")
    await until(() => seen.length === 9)
    expect(seen[8]).toBe("stopping main")
    expect(await ext.minecraft.manage("t", "main", "players")).toEqual([KNOWN[2] as P])
    expect(fake.connections()).toBe(2)
  })

  test("calls in progress fail when the server goes away or the client is destroyed", async () => {
    const fake = await managementServer()
    const t = managed(fake.port)
    fake.state.silent = true
    const pending = t.exec("$mcList[main;players]")
    await until(() => fake.calls.length === 1)
    fake.drop()
    await expect(pending).rejects.toThrow(/connection closed before the answer/)
    const again = t.exec("$mcList[main;players]")
    await until(() => fake.calls.length === 2)
    t.ext.destroy(t.client)
    await expect(again).rejects.toThrow(/connection was closed/)
    await Bun.sleep(1200)
    expect(fake.sockets()).toBe(0)
  })

  test("reads are allowed under sandbox, writes are admin", () => {
    const t = setup({}, { sandbox: true })
    for (const code of [
      "$mcManage[main;players]",
      "$mcAllow[main;x]",
      "$mcDisallow[main;x]",
      "$mcBan[main;x]",
      "$mcPardon[main;x]",
      "$mcBanIp[main;x]",
      "$mcPardonIp[main;x]",
      "$mcOp[main;x]",
      "$mcDeop[main;x]",
      "$mcKick[main;x]",
      "$mcBroadcast[main;x]",
      "$mcSave[main]",
      "$mcStop[main]",
      "$mcSetSetting[main;motd;x]",
      "$mcSetGamerule[main;x;1]",
    ])
      expect(() => compile(code, t.client.registry, { sandbox: true })).toThrow(/disabled in sandbox mode/)
    for (const code of ["$mcServerState", "$mcList[main;bans]", "$mcSetting[main;motd]", "$mcGamerule[main;x]"])
      expect(() => compile(code, t.client.registry, { sandbox: true })).not.toThrow()
  })
})
