<p align="center">
  <img src=".github/icon.svg" alt="DefeatMinecraft" width="128" height="128">
</p>

<h1 align="center">@bydefeat/defeat.minecraft</h1>

<p align="center">
  Minecraft servers and players for <a href="https://github.com/bydefeat/DefeatScript">DefeatScript</a>.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@bydefeat/defeat.minecraft"><img alt="npm version" src="https://img.shields.io/npm/v/%40bydefeat%2Fdefeat.minecraft?style=for-the-badge&labelColor=18181b&color=ff1f7a&logo=npm&label=npm"></a>
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/github/license/bydefeat/DefeatMinecraft?style=for-the-badge&labelColor=18181b&color=71717a"></a>
  <a href="https://discord.defeat.vn"><img alt="Discord" src="https://img.shields.io/badge/Discord-Join%20us-5865F2?style=for-the-badge&labelColor=18181b&logo=discord&logoColor=white"></a>
</p>

<p align="center">
  <a href="https://docs.defeat.vn/defeat-minecraft">Documentation</a> ·
  <a href="https://www.npmjs.com/package/@bydefeat/defeat.minecraft">npm</a> ·
  <a href="CHANGELOG.md">Changelog</a>
</p>

- Java Edition status straight from the server (Server List Ping): players and their sample, version, MOTD as plain text and with `§` codes, favicon, Forge mods, latency. `_minecraft._tcp` SRV records are followed.
- Bedrock Edition status over RakNet, and the full Query (GameSpy 4) stat: plugins, software, map and every online player.
- Player profiles from Mojang: name to UUID and back, skin and cape textures, slim or classic model, and head and body images from a renderer of your choice. Cached, with a clear error on Mojang's rate limit.
- RCON for the servers in your options. The password never goes through a script, and `$mcRcon` is `admin`.
- `serverOnline`, `serverOffline` and `playerCountChange` events from a watcher that polls your servers.
- Scripts may only reach public addresses, like the rest of DefeatScript's network functions. Every socket has a timeout and every answer a size limit.
- No dependencies: `node:net`, `node:dgram`, `node:dns` and `fetch`. Works on Bun, Node 22.13+ and Deno 2.

## Install

```sh
bun add @bydefeat/defeatscript @bydefeat/defeat.minecraft
```

## Quick start

```ts
import { DefeatClient } from "@bydefeat/defeatscript"
import { defeatMinecraft } from "@bydefeat/defeat.minecraft"

const client = new DefeatClient({
  token: process.env.TOKEN!,
  prefixes: ["!"],
  extensions: [
    defeatMinecraft({
      servers: {
        survival: { host: "play.example.com", rcon: { port: 25575, password: process.env.RCON_PASSWORD! } },
        pe: { host: "pe.example.com", edition: "bedrock" },
      },
      watch: 60_000,
    }),
  ],
  commands: [
    {
      name: "status",
      code: "$if[$mcOnline;$mcStatus[;players.online]/$mcStatus[;players.max] online: $mcPlayers[;, ];The server is down]",
    },
    { name: "mc", code: "$mcStatus[$message;motd.text] ($mcStatus[$message;latency] ms)" },
    { name: "skin", code: "$mcSkin[$message]" },
    { name: "whitelist", code: "$mcRcon[survival;whitelist add $message]" },
    { type: "serverOffline", code: "$sendMessage[123456789012345678;$event.server went down]" },
  ],
})
await client.login()
```

## Servers

A server is either a name from the `servers` option or an address: `play.example.com`, `play.example.com:25566`, `mc.example.net` or `pe.example.net:19132`. An empty server means the first one in the options of that edition (Query uses the Java ones).

- Without a port, Java looks up the `_minecraft._tcp` SRV record and then uses 25565. Bedrock uses 19132, Query the server's port.
- An address from a script is resolved first, and a private or local IP (`127.0.0.1`, `10.x`, `192.168.x`, `::1`, ...) is refused, unless the client has `allowPrivateNetwork`. Servers in the options are yours, so they may be on your own network.
- An unreachable server is not an error: the status is `{ "online": false, "host", "port", "error" }`.

## Options

| Option | Default | Meaning |
| --- | --- | --- |
| `servers` | | Named servers: `{ host, port?, edition?, queryPort?, rcon? }`. `edition` is `java` (default) or `bedrock`. `rcon` is `{ password, port?, host? }`, port 25575 and the server's host by default. |
| `timeout` | `5000` | Milliseconds for each status, Query, RCON or Mojang request. |
| `statusTTL` | `10000` | How long a status is reused, in milliseconds. `0` turns it off. |
| `profileTTL` | `600000` | How long Mojang profiles and UUIDs are kept, unknown players included. `0` turns it off. |
| `head` | `https://mc-heads.net/avatar/{id}/{size}` | The head image URL. `{uuid}` is the UUID with dashes, `{id}` without, `{size}` the size. For Crafatar: `https://crafatar.com/avatars/{uuid}?size={size}&overlay`. |
| `body` | `https://mc-heads.net/body/{id}/{size}` | The body image URL, the same way. |
| `watch` | | Polls every server in `servers` this often (milliseconds, at least 10000) for the events. |

## Functions

Arguments with `?` are optional. `property` picks a value from the JSON, with dots: `players.online`, `motd.text`, `version.name`. Lists without a separator are arrays.

| Function | |
| --- | --- |
| `$mcStatus[server?;property?]` | Java status: `online`, `host`, `port`, `latency`, `version` (`name`, `protocol`), `players` (`online`, `max`, `sample` of `name` and `id`), `motd` (`text`, `raw`), `favicon` (a data URL or null), `mods` (`id`, `version`) |
| `$mcOnline[server?]` | whether the Java server answers |
| `$mcPlayers[server?;separator?]` | the names in the Java player sample. Servers send up to 12, use `$mcQuery` for all |
| `$mcBedrockStatus[server?;property?]` | Bedrock status: `online`, `latency`, `edition`, `motd`, `version`, `players` (`online`, `max`), `serverId`, `map`, `gamemode` |
| `$mcQuery[server?;property?]` | the Query stat, when `enable-query=true`: `online`, `latency`, `motd`, `gametype`, `version`, `software`, `plugins`, `map`, `players` (`online`, `max`, `list`) |
| `$mcUUID[name]` | the UUID with dashes, empty for an unknown name |
| `$mcUsername[uuid]` | the current name |
| `$mcProfile[player;property?]` | `uuid`, `id`, `name`, `skin`, `cape`, `model` (`classic` or `slim`), `head`, `body`. `player` is a name or a UUID |
| `$mcSkin[player]` | the skin texture URL, empty for the default skin |
| `$mcHead[player;size?]` | the head image URL, size 8 to 512 (64) |
| `$mcBody[player;size?]` | the body image URL, size 8 to 512 (128) |
| `$mcRcon[server;command]` | runs a command over RCON and returns its output, without `§` codes. An empty server is the first with `rcon`. **admin** |

`$mcHead` and `$mcBody` with a UUID make no request at all.

## Events

With `watch`, every server in `servers` is polled. The first poll only records the state.

| Event | When | `$event` |
| --- | --- | --- |
| `serverOnline` | a server answers again | `server` (its name) and the status |
| `serverOffline` | a server stops answering | `server`, `host`, `port`, `error` |
| `playerCountChange` | the number of players changed | `server`, the status, and `previous` |

The events have no channel: send the message yourself with `$sendMessage`.

## Development

```sh
bun test
bun run typecheck
bun run lint
bun run build && bun run smoke
```

## License

[LGPL-3.0-or-later](LICENSE): the GNU Lesser General Public License, version 3 or (at your option) any later version. It adds permissions to the GNU General Public License version 3, in [COPYING](COPYING).
