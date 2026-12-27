# Recipes

A recipe is a JSON file that tells the rig how to start one media server. The rig never builds a
server. The fields are those of `ServerRecipe` in `../types.ts`; a field it does not know is refused.

`livekit.json` is LiveKit 1.14.1 with its defaults, one UDP port, and TCP on 7881.

## A server that is a binary

Keep the recipe and its files in a folder of your own, for example `~/.cache/my-server/recipe.json`:

```json
{
  "name": "my-server 3f2a91c",
  "image": "debian:trixie-slim",
  "binary": "./my-server",
  "command": ["/server", "--config", "{config}"],
  "config": "port: 7880\nrtc:\n  node_ip: {ip}\n  tcp_port: 7881\n  udp_port: 7882\nkeys:\n  {key}: {secret}\n",
  "env": { "RUST_LOG": "info" },
  "seccomp": "./seccomp.json",
  "ulimits": ["memlock=-1"],
  "user": "65534:65534",
  "memory": "1g"
}
```

- `binary` is mounted read only at `/server`. It has to run in `image`, so a binary linked against
  glibc needs an image with a glibc that is not older. Docker pulls an `image` that is not on the
  machine, so have it there first.
- `seccomp` is a Docker profile. Without it the default profile of Docker applies. A path is
  relative to the recipe file, absolute, or starts with `~/`.
- In `command`, `{config}` becomes the path of the config file. In `config`, `{ip}` becomes the
  address of the server, and `{key}` and `{secret}` a pair made up for this one run. Without the pair
  in the config nobody can join.
- Signalling has to listen on port 7880, on all addresses, and answer any HTTP request on `/` once
  the server is ready. That is how the rig knows it can start the browsers.
- Put the commit or hash in `name`. It is printed with every result.
- The container has no capabilities, no new privileges, no internet, and `memory` without swap. A
  server that needs more does not start, and its log says why.
- In a comparison the server has one core for itself. So it has in a run with `--cores 0-3`: the last
  of those cores is the server's, and everything else uses the others. Without `--cores` nothing is
  pinned, and the server may use two CPUs.

## Try it

```sh
flock -o ~/.cache/achilles-heavy.lock timeout -k 20 4m \
  bun rig/media/stack/smoke.ts --recipe ~/.cache/my-server/recipe.json --browser chrome
```

from `apps/web`. It takes 30 to 45 seconds, ends with `smoke: PASS`, and prints the folder with the
server log and all events. After a run that was killed with `-9`, this shows what is left:
`docker ps -a --filter label=achilles.media-rig`.
