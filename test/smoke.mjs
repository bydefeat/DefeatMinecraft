import assert from "node:assert/strict"
import { Buffer } from "node:buffer"
import { createSocket } from "node:dgram"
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

const ext = defeatMinecraft({
  servers: {
    java: { host: "127.0.0.1", port: tcp.address().port },
    bedrock: { host: "127.0.0.1", port: udp.address().port, edition: "bedrock" },
  },
})
const client = new DefeatClient({ token: "t", extensions: [ext] })
const exec = (code) =>
  run(compile(code, client.registry), {
    data: { client, container: new Container(), message: { id: "m", channel_id: "c", author: { id: "u" } }, args: [] },
  })

const names = new Set(client.registry.names())
for (const name of ["$mcStatus", "$mcBedrockStatus", "$mcQuery", "$mcUUID", "$mcHead", "$mcRcon"])
  assert.ok(names.has(name), name)
assert.deepEqual(MINECRAFT_EVENTS, ["serverOnline", "serverOffline", "playerCountChange"])
assert.deepEqual(readVarInt(Uint8Array.from(varint(25565)), 0), [25565, 3])
assert.equal(await exec("$mcStatus[java;motd.text]"), "Smoke")
assert.equal(await exec("$mcBedrockStatus[;motd.text]"), "Bedrock smoke")
assert.equal(await exec(`$mcHead[${"a".repeat(32)}]`), `https://mc-heads.net/avatar/${"a".repeat(32)}/64`)
await assert.rejects(exec("$mcStatus[127.0.0.1:1]"), /private or local address/)
tcp.close()
udp.close()
console.log(`${"Deno" in globalThis ? `deno ${Deno.version.deno}` : `node ${process.version}`} smoke ok`)
