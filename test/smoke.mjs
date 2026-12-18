import assert from "node:assert/strict"
import { Buffer } from "node:buffer"
import { createHash } from "node:crypto"
import { createSocket } from "node:dgram"
import { createServer as createHttp } from "node:http"
import { createServer } from "node:net"
import { Container, compile, DefeatClient, run } from "@bydefeat/defeatscript"
import { defeatMinecraft, MINECRAFT_EVENTS, readVarInt, varint } from "../dist/index.js"

const status = Buffer.from(JSON.stringify({ description: "Smoke", players: { online: 1, max: 2 }, version: {} }))
const inner = Buffer.concat([Buffer.from([0]), Buffer.from(varint(status.length)), status])
const response = Buffer.concat([Buffer.from(varint(inner.length)), inner])
const tcp = createServer((socket) => {
  socket.on("error", () => {})
  socket.once("data", () => socket.end(response))
})
await new Promise((resolve) => tcp.listen(0, "127.0.0.1", resolve))

const udp = createSocket("udp4")
udp.on("message", (msg, from) => {
  const text = Buffer.from("MCPE;Bedrock smoke;712;1.21.40;0;10;1;w;Survival;1;")
  const out = Buffer.alloc(35 + text.length)
  out[0] = 0x1c
  msg.copy(out, 17, 9, 25)
  out.writeUInt16BE(text.length, 33)
  text.copy(out, 35)
  udp.send(out, from.port, from.address)
})
await new Promise((resolve) => udp.bind(0, "127.0.0.1", resolve))

const SECRET = "Smoke".repeat(8)
const ws = createHttp()
const upgraded = new Set()
ws.on("upgrade", (req, socket) => {
  upgraded.add(socket)
  if (req.headers.authorization !== `Bearer ${SECRET}`) return socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n")
  const accept = createHash("sha1")
    .update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
    .digest("base64")
  socket.write(
    `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
  )
  const send = (data) => {
    const body = Buffer.from(JSON.stringify(data))
    const head = body.length < 126 ? [0x81, body.length] : [0x81, 126, body.length >> 8, body.length & 255]
    socket.write(Buffer.concat([Buffer.from(head), body]))
  }
  send({
    jsonrpc: "2.0",
    method: "minecraft:notification/players/joined",
    params: [{ id: "a", name: "Steve" }],
    id: null,
  })
  socket.on("data", (d) => {
    if ((d[0] & 15) === 8) return socket.destroy()
    if ((d[0] & 15) !== 1) return
    const len = d[1] & 127
    const at = len === 126 ? 4 : 2
    const size = len === 126 ? d.readUInt16BE(2) : len
    const mask = d.subarray(at, at + 4)
    const text = Buffer.from(d.subarray(at + 4, at + 4 + size).map((b, i) => b ^ mask[i % 4])).toString()
    const m = JSON.parse(text)
    send({
      jsonrpc: "2.0",
      id: m.id,
      result: { started: true, players: [], version: { name: "26.4.1", protocol: 775 }, got: m },
    })
  })
  socket.on("error", () => {})
})
await new Promise((resolve) => ws.listen(0, "127.0.0.1", resolve))

const ext = defeatMinecraft({
  servers: {
    java: { host: "127.0.0.1", port: tcp.address().port },
    bedrock: { host: "127.0.0.1", port: udp.address().port, edition: "bedrock" },
    managed: { host: "127.0.0.1", management: { port: ws.address().port, secret: SECRET } },
  },
})
const client = new DefeatClient({ token: "t", extensions: [ext] })
const exec = (code) =>
  run(compile(code, client.registry), {
    data: { client, container: new Container(), message: { id: "m", channel_id: "c", author: { id: "u" } }, args: [] },
  })

const names = new Set(client.registry.names())
for (const name of [
  "$mcStatus",
  "$mcBedrockStatus",
  "$mcQuery",
  "$mcUUID",
  "$mcHead",
  "$mcRcon",
  "$mcManage",
  "$mcBan",
])
  assert.ok(names.has(name), name)
assert.deepEqual(MINECRAFT_EVENTS.slice(0, 4), ["serverOnline", "serverOffline", "playerCountChange", "serverStarted"])
assert.equal(MINECRAFT_EVENTS.length, 24)
assert.deepEqual(readVarInt(Uint8Array.from(varint(25565)), 0), [25565, 3])
assert.equal(await exec("$mcStatus[java;motd.text]"), "Smoke")
assert.equal(await exec("$mcBedrockStatus[;motd.text]"), "Bedrock smoke")
assert.equal(await exec(`$mcHead[${"a".repeat(32)}]`), `https://mc-heads.net/avatar/${"a".repeat(32)}/64`)
await assert.rejects(exec("$mcStatus[127.0.0.1:1]"), /private or local address/)
assert.equal(await exec("$mcServerState[managed;version.name]"), "26.4.1")
assert.equal(await exec("$mcServerState[managed;got.method]"), "minecraft:server/status")
assert.equal(
  await exec('$mcManage[managed;allowlist/add;[{"name":"Steve"}]]').then((r) => JSON.parse(r).got.params[0][0].name),
  "Steve",
)
ext.destroy(client)
for (const socket of upgraded) socket.destroy()
ws.close()
tcp.close()
udp.close()
console.log(`${"Deno" in globalThis ? `deno ${Deno.version.deno}` : `node ${process.version}`} smoke ok`)
