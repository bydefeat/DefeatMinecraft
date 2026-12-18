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
- The Minecraft Server Management Protocol of Java Edition 1.21.9 and later: the allowlist, bans, IP bans, operators, kicks, messages, saving, stopping, server settings and game rules, with no RCON and no plugin. Its notifications are events: `playerJoin`, `playerLeave`, `banAdd`, `serverStopping` and 17 more.
- `serverOnline`, `serverOffline` and `playerCountChange` events from a watcher that polls your servers.
- Scripts may only reach public addresses, like the rest of DefeatScript's network functions. Every socket has a timeout and every answer a size limit.
- No dependencies: `node:net`, `node:dgram`, `node:dns`, `fetch` and `WebSocket`. Works on Bun, Node 22.13+ and Deno 2.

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
        survival: {
          host: "play.example.com",
          management: { port: 25585, secret: process.env.MANAGEMENT_SECRET! },
        },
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
    { name: "allow", code: "$if[$mcAllow[survival;$message];$message can join now;No player called $message]" },
    { type: "playerJoin", code: "$sendMessage[123456789012345678;$event.player.name joined]" },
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

## Management protocol

Java Edition 1.21.9 and later can be managed over a WebSocket with JSON-RPC 2.0. Turn it on in `server.properties`:

```properties
management-server-enabled=true
management-server-host=0.0.0.0
management-server-port=25585
management-server-secret=
management-server-tls-enabled=false
```

Start the server once: it writes a secret of 40 letters and digits into `management-server-secret`. Put that secret and the port in the options, as `management: { port, secret }`.

- `management-server-port` is `0` by default, which picks a new port at every start. Give it a fixed one.
- The host is the server's `host` unless `management.host` is set. The default `management-server-host` is `localhost`, so a bot on another machine needs `0.0.0.0` (and a firewall that only lets the bot in).
- TLS is on by default and needs a PKCS12 keystore in `management-server-tls-keystore`. With TLS, set `tls: true`. The certificate must be trusted by the bot (`NODE_EXTRA_CA_CERTS` for one you made yourself). Without TLS the secret crosses the network in the clear, so keep it to localhost or a private network.
- The secret goes in the `Authorization` header, so `management-server-allowed-origins` is not needed: it is only for browsers.
- One connection is opened per server and shared by every call. When a client is running, it stays open for the events and comes back by itself after a restart (after 1 second, then up to a minute between tries).

A player is a name or a UUID, with or without dashes. A name the server cannot find is not added: the functions that add a player return `false` then.

## Options

| Option | Default | Meaning |
| --- | --- | --- |
| `servers` | | Named servers: `{ host, port?, edition?, queryPort?, rcon?, management? }`. `edition` is `java` (default) or `bedrock`. `rcon` is `{ password, port?, host? }`, port 25575 and the server's host by default. `management` is `{ port, secret, host?, tls? }`, see [Management protocol](#management-protocol). |
| `timeout` | `5000` | Milliseconds for each status, Query, RCON, management or Mojang request. |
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

Over the management protocol (an empty server is the first with `management`):

| Function | |
| --- | --- |
| `$mcServerState[server?;property?]` | `started`, `players` (`id`, `name`) and `version` (`name`, `protocol`) |
| `$mcList[server;list;separator?]` | the names in `allowlist`, `bans`, `operators` or `players` (every online player, not only a sample) |
| `$mcSetting[server;name]` | a server setting, see below |
| `$mcGamerule[server;key?]` | a game rule's value, or every rule (`key`, `value`, `type`) without a key. `keepInventory`, `keep_inventory` and `minecraft:keep_inventory` are the same rule |
| `$mcAllow[server;player]` | adds the player to the allowlist, `true` when they are on it. **admin** |
| `$mcDisallow[server;player]` | removes the player from the allowlist. **admin** |
| `$mcBan[server;player;reason?;duration?]` | bans the player, forever or for a duration like `30m`, `7d` or `1y`. **admin** |
| `$mcPardon[server;player]` | lifts the player's ban. **admin** |
| `$mcBanIp[server;ip or player;reason?;duration?]` | bans an IP, or the IP of an online player. **admin** |
| `$mcPardonIp[server;ip]` | lifts an IP ban. **admin** |
| `$mcOp[server;player;level?;bypass?]` | makes the player an operator, with a level from 1 to 4 and whether they may join a full server. **admin** |
| `$mcDeop[server;player]` | takes operator away. **admin** |
| `$mcKick[server;player;message?]` | kicks an online player, `false` when they are not online. **admin** |
| `$mcBroadcast[server;message;overlay?;players...]` | a system message to everyone, or to the players listed (names or UUIDs, also with commas). `overlay` shows it above the hotbar. **admin** |
| `$mcSave[server;flush?]` | saves the worlds, `flush` waits for the disk. **admin** |
| `$mcStop[server]` | stops the server. **admin** |
| `$mcSetSetting[server;name;value]` | changes a setting while the server runs, and returns the new value. **admin** |
| `$mcSetGamerule[server;key;value]` | changes a game rule, and returns the new value. **admin** |
| `$mcManage[server;method;parameter?]` | calls any method and returns its result as it is. `method` is `allowlist/add`, `minecraft:allowlist/add` or `rpc.discover`. The parameter is JSON and is sent as the method's one parameter: `$mcManage[main;allowlist/add;[{"name":"Steve"}]]`. **admin** |

The settings are `autosave`, `difficulty` (`peaceful`, `easy`, `normal`, `hard`), `enforce_allowlist`, `use_allowlist`, `max_players`, `pause_when_empty_seconds`, `player_idle_timeout` (in minutes, as in `server.properties`), `allow_flight`, `motd`, `spawn_protection_radius`, `force_game_mode`, `game_mode` (`survival`, `creative`, `adventure`, `spectator`), `view_distance`, `simulation_distance`, `accept_transfers`, `status_heartbeat_interval` (seconds between `serverHeartbeat` events, `0` for none), `operator_user_permission_level`, `hide_online_players`, `status_replies` and `entity_broadcast_range` (a percentage). `true` and `false` may also be `yes`, `no`, `on` and `off`.

An error from the server is an error of the function, with the server's message: `$mcManage: main: Method not found`.

## Events

With `watch`, every server in `servers` is polled. The first poll only records the state.

| Event | When | `$event` |
| --- | --- | --- |
| `serverOnline` | a server answers again | `server` (its name) and the status |
| `serverOffline` | a server stops answering | `server`, `host`, `port`, `error` |
| `playerCountChange` | the number of players changed | `server`, the status, and `previous` |

Every server with `management` also sends the protocol's notifications. `$event.server` is the server's name.

| Event | When | `$event` |
| --- | --- | --- |
| `serverStarted` | the server finished starting | `server` |
| `serverStopping` | the server is shutting down | `server` |
| `serverSaving`, `serverSaved` | a save started, finished | `server` |
| `serverActivity` | something happened, at most once in 30 seconds (1.21.11 and later) | `server` |
| `serverHeartbeat` | every `status_heartbeat_interval` seconds | `server`, `status` (`started`, `players`, `version`) |
| `playerJoin`, `playerLeave` | a player joined, left | `server`, `player` (`id`, `name`) |
| `operatorAdd`, `operatorRemove` | a player was opped, deopped | `server`, `operator` (`player`, `permissionLevel`, `bypassesPlayerLimit`) |
| `allowlistAdd`, `allowlistRemove` | the allowlist changed | `server`, `player` |
| `banAdd` | a player was banned | `server`, `ban` (`player`, `reason`, `source`, `expires`) |
| `banRemove` | a ban was lifted | `server`, `player` |
| `ipBanAdd` | an IP was banned | `server`, `ban` (`ip`, `reason`, `source`, `expires`) |
| `ipBanRemove` | an IP ban was lifted | `server`, `ip` |
| `gameruleChange` | a game rule changed | `server`, `gamerule` (`key`, `value`, `type`) |
| `worldUpgradeStart`, `worldUpgradeFinish` | a world upgrade started, finished (26.3 and later) | `server` |
| `worldUpgradeProgress` | at most once a second during the upgrade | `server`, `progress` |
| `worldUpgradeFail` | the upgrade failed | `server`, `reason` |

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
