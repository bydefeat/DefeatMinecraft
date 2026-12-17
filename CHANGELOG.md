# Changelog

## 1.0.1

- Statuses, UUIDs and profiles in progress are shared until they arrive, even past `statusTTL` or `profileTTL`, and expired entries are dropped instead of kept until 1000 newer ones push them out.
- An `$mcRcon` answer is limited to 1 MiB in all, not only per packet, and going over it is an error instead of a cut answer.
- The Bedrock and Query `latency` counts from the last packet sent, so a lost ping no longer adds a second.
- Bedrock and Query on an IPv4-mapped IPv6 address (`[::ffff:1.2.3.4]`) get their answer instead of timing out.
- A watcher poll still running at `destroy` no longer runs events.

## 1.0.0

First stable release. Needs `@bydefeat/defeatscript` 1.2.1 or later (a peer dependency).

- Java Edition status over the Server List Ping protocol with `$mcStatus`, `$mcOnline` and `$mcPlayers`: players and sample, version, MOTD as text and with `§` codes, favicon, Forge mods and latency from a ping. `_minecraft._tcp` SRV records are followed.
- Bedrock Edition status over a RakNet unconnected ping with `$mcBedrockStatus`, sent again when a packet is lost.
- The Query full stat with `$mcQuery`: software, plugins, map and every online player.
- Mojang profiles with `$mcUUID`, `$mcUsername`, `$mcProfile`, `$mcSkin`, `$mcHead` and `$mcBody`. Cached for `profileTTL`; a 429 is a clear error. The head and body renderer is an option.
- `$mcRcon` for the servers in the options, with answers split over several packets put back together. It is `admin`, and the password only comes from the options.
- Addresses from scripts are resolved first and refused when private or local, unless the client has `allowPrivateNetwork`. Servers in the options are allowed.
- A timeout on every socket (`timeout`, 5 seconds), a 1 MiB limit on answers, and statuses reused for `statusTTL`.
- With `watch`, the servers in the options are polled for the `serverOnline`, `serverOffline` and `playerCountChange` events.
