# Raging Browser GP

A racing game for the browser. Bring your own Assetto Corsa cars and tracks, open a private lobby, send the link to your friends and race.

## Run it

Needs Node 22.18 or newer.

```sh
npm install
npm run build
npm start          # http://localhost:8080
```

For development, `npm run dev` starts the server and Vite with live reload (http://localhost:5173).

Friends on your network can open `http://<your-ip>:8080`. To play over the internet, run it on any host with Node behind an HTTPS proxy that passes WebSockets through.

### With the page on Vercel

Vercel can serve the game itself, but not the lobbies: they need one server that stays on, keeps rooms in memory and stores mods. Run that part on any host that keeps a Node process alive.

1. Deploy this repository to the Node host as a **single instance**. Build with `npm install && npm run build`, start with `npm start`. Set `ALLOWED_ORIGINS=https://<your-game>.vercel.app` and `TRUST_PROXY=1`.
2. Import the same repository in Vercel and set `VITE_SERVER_URL=https://<your-node-host>` before building. `vercel.json` covers the rest.

If you do not need Vercel, step 1 alone is enough: that server also serves the game.

## Driving

| Key | |
| --- | --- |
| Arrow keys or WASD | Steer, accelerate, brake (hold brake when stopped to reverse) |
| Space | Handbrake |
| R | Back onto the track |
| C | Change camera |
| B | Look back |
| Esc | Menu |

Steering lock follows what the tyres can use at your speed, gears are automatic, and slides are partly caught for you. Gamepads work too. If the car feels too nervous or too slow to turn, change **Steering sensitivity** in Settings or in the Esc menu.

Cars drive differently from each other. Weight shifts as you brake, accelerate and turn: brake in a straight line, lift to tighten the line, and go easy on the throttle out of slow corners in a powerful rear-driven car. Race cars gain grip with speed.

## Adding mods

Open **Change car** or **Change** (track) and drop in a `.zip`, `.7z`, `.rar`, a bare `.kn5`, or an unpacked mod folder. One archive can hold several cars and tracks. Your own Assetto Corsa installation works as well: drop a folder from `content/cars` or `content/tracks`.

Mods are stored in your browser. When you use one in a lobby it is sent to the server so the other drivers can fetch it. Only members of that lobby can download it, and it is deleted about an hour after the last lobby stops using it. Only share mods whose authors allow it.

What is read from a mod:

| | |
| --- | --- |
| Models | KN5 versions 4 to 6, with DDS, PNG and JPG textures |
| Tracks | Layouts (`models_*.ini`), surfaces, grid slots, timing gates, the AI line for laps and the minimap |
| Cars | Liveries, wheels, and power curve, weight, top speed and class from `ui_car.json`. From an unpacked `data` folder also gear ratios, drive layout, tyre grip, weight balance and centre of gravity |

Not supported: encrypted models, packed `data.acd` physics (the numbers in `ui_car.json` are used instead), FMOD sound (engine sound is synthesised), animations, and Custom Shaders Patch extras. Normal maps are ignored to keep things fast.

## Settings

Environment variables for the server:

| Variable | Default | |
| --- | --- | --- |
| `PORT` | 8080 | |
| `DATA_DIR` | `./data` | Temporary mod storage |
| `MAX_MOD_MB` | 1024 | Largest single mod |
| `MAX_STORE_MB` | 20480 | Total mod storage |
| `MOD_TTL_MINUTES` | 60 | How long unused mods are kept |
| `ALLOWED_ORIGINS` | none | Comma-separated addresses the game is served from, when not this server |
| `TRUST_PROXY` | off | Set to `1` behind a reverse proxy so join throttling sees real addresses |

## How it fits together

- `src/ac`: Assetto Corsa file formats, mod import, and turning models into merged geometry plus a collision tree
- `src/game`: car physics (fixed 120 Hz), lap tracking, cameras, HUD, sound, rendering with automatic resolution scaling
- `src/net`, `server`, `shared`: lobbies, 30 Hz car state relay, mod transfer
- `src/builtin.ts`: generates the starter car and track as real KN5 mods

Each browser simulates its own car and reports its own laps, so races are built for friends, not for strangers who might cheat.

## Tests

```sh
npm test                          # formats, physics, laps, lobby server
node test/bench.ts                # handling figures for three reference cars
npm run build && npm run test:e2e # two browsers run a whole race (needs Chrome)
```
