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

### On Vercel

`vercel.json` describes everything: the pages, and one function (`api/index.ts`) with the whole game server, lobbies included. Import this repository in Vercel, then:

1. **Redis for the lobbies.** In the project, open **Storage** and create a Redis database, in Frankfurt if you can choose. Connected to the project it sets `REDIS_URL`. Vercel runs several copies of the server and ends each connection after 5 minutes, so lobbies cannot live in its memory. Without Redis everything but lobbies works.
2. **A bucket for mods**, see [Keeping them in a bucket](#keeping-them-in-a-bucket). Vercel has no disk. Mods that players bring to a lobby go there too, under `lobby/`, and are deleted some time after the lobby has ended, when somebody next uploads one.
3. Under **Settings**, **Environment Variables**, set `ADMIN_PASSWORD`, the four `S3_` values and `FIREBASE_SERVICE_ACCOUNT` (see [Accounts and leaderboards](#accounts-and-leaderboards)). Remove `VITE_SERVER_URL` if it is there from when the server lived elsewhere.
4. Deploy again: variables only count for deployments made after they were set.

The server runs in Frankfurt; `regions` in `vercel.json` changes that. Keep Redis in the same place.

Good to know:

- Before a connection reaches its limit the game opens the next one and moves over, also in the middle of a race.
- A mod can have up to 400 MB, and sending it must not take longer than 5 minutes.
- The free plan includes a certain amount of server time each month. Lobbies use it while somebody is in them; solo driving does not.
- With a paid plan you can raise `maxDuration` in `vercel.json`. Set `CONNECTION_SECONDS` to the same number.

### The page and the server apart

The page can also be served from one place and the server run in another. Build the page with `VITE_SERVER_URL=https://<your-server>` and set `ALLOWED_ORIGINS=https://<your-page>` on the server, together with `TRUST_PROXY` (see [Settings](#settings)). A server without Redis keeps lobbies in memory, so run a **single instance** of it. `render.yaml` is a description of such a server for Render.

## Driving

| Key | |
| --- | --- |
| Arrow keys or WASD | Steer, accelerate, brake (hold brake when stopped to reverse) |
| Space | Handbrake |
| R | Back onto the track |
| C | Change camera |
| L | Racing line on or off |
| G | Next ghost: off, my best lap, world record, world record with my car |
| B | Look back |
| Esc | Menu |

Steering lock follows what the tyres can use at your speed, gears are automatic, and slides are partly caught for you. If the car feels too nervous or too slow to turn, change **Steering sensitivity** in Settings or in the Esc menu.

### Gamepads and wheels

**Xbox, PlayStation and similar gamepads** work once you press a button on them. The left stick steers and the triggers are throttle (right) and brake (left), by how far you press.

| Xbox | PlayStation | |
| --- | --- | --- |
| A | Cross | Handbrake |
| B | Circle | Look back |
| X | Square | Back onto the track |
| Y | Triangle | Change camera |
| View | Create | Racing line on or off |
| Menu | Options | Open or close the menu |

**Racing wheels** (Moza, Fanatec, Logitech, Thrustmaster and others) and pedals, also with their own USB cable, need setting up once: **Settings**, **Controllers**, **Set up a wheel**. The game asks you to turn the wheel, press each pedal and choose buttons, and this browser remembers it. A handbrake lever works by how far you pull it, a button is fully on or off. **Wheel travel for full steering** sets how far you have to turn. Any other controller that is not recognised can be set up the same way.

Browsers cannot send force feedback to a wheel. Set a centring spring in the wheel's own software, or it will feel loose. Gears stay automatic, so paddles and shifters can only be used as buttons.

### On a phone or tablet

Touch screens get a joystick for steering and buttons for throttle, brake and handbrake, with reset, camera and menu at the top. Hold the phone sideways. In Settings, **On-screen layout** puts the joystick on the right and the pedals on the left, and **On-screen controls** switches them on everywhere or off. In automatic they make way when you use a keyboard or controller.

### How cars behave

Cars drive differently from each other. Weight shifts as you brake, accelerate and turn: brake in a straight line, lift to tighten the line, and go easy on the throttle out of slow corners in a powerful rear-driven car.

The driven wheels matter too. On full throttle out of a corner **front-wheel drive** pushes wide, **rear-wheel drive** steps out a little and comes back by itself, and **all-wheel drive** just pulls. With a trigger or pedal a powerful rear-driven car slides further than with keys, which only know full throttle.

Every car belongs to one of five types, which decide its character wherever the mod does not say:

- **Road cars** lean, let go gently and have next to no downforce.
- **Sports cars** grip a little better and lean less. Rally cars and race cars from before 1968, which had no wings, count as these.
- **GT and touring race cars** run on slicks with some downforce. Their weight makes them take their time in fast changes of direction.
- **Prototypes** are lighter, turn in quicker and corner much harder the faster they go.
- **Formula cars** react quickest, hardly lean, and are glued to the road at speed.

The type also sets how hard the brakes bite, how much the engine slows the car when you lift, and how long a gear change takes: a formula car stops from 100 km/h in about half the distance of a road car. ABS always helps.

Within a type, a heavier car feels lazier and gains less from its wings. The type comes from the mod's tags, class and name, and otherwise from weight and power. If it is wrong, change it on the [admin page](#for-everyone-from-the-admin-page).

The **handbrake** locks the rear wheels and takes the drive off them. Steer and tap it to swing the tail out, let go and the car gathers itself up; hold both from about 60 km/h and it comes right round. Without steering it stops the car in a straight line, but slowly.

Gravel, dirt and grass that a mod marks as part of the track, such as the road of a rally stage, let you drive at speed on about half the grip of tarmac. Many mods list them as nearly as grippy as tarmac, so the game takes the mod's figure only as a hint of how slippery they are. Beside the track they slow you down a lot.

On such **loose roads** the tyres let go later and more gently, so the car keeps steering while it slides. Start a slide with the handbrake, or by staying on the throttle while you steer, then keep both the throttle and the steering pressed to hold it at 15 to 35 degrees. Tap the steering for less angle. Let go of the keys, or steer the other way, and the car straightens up. Front-wheel drive needs the handbrake and pulls itself straight again after a moment. **With a racing wheel** the car leaves countersteering to you: stay on the throttle and steer against the slide to hold it, and lift to end it.

**Setup**, next to your car in the menu, turns on the **new sliding physics** for that car. It is on trial, so it is off until you do, and each car remembers it. With it, power beyond what the rear tyres can hold, a differential that locks and plenty of steering angle let a car keep a slide and its speed on the throttle alone, without more handbrake. Nothing has to be marked as a drift car: a weak or front-driven one will not do it, and a GT car on slicks drives as it always did. Road and sports cars can be set up as well, with two drift setups to start from or your own rear grip, differential, steering angle, power, camber and toe. Mods imported before this, or before the game could read a packed `data.acd` and a car's wings and springs, lack those figures and get usual ones until you import them again. Lobbies show who has it on, and such laps do not go on the leaderboards.

The **time difference** at the top compares you all the way round with your best lap here with this car, also from earlier days: green and minus when you are faster, red and plus when slower. That lap is kept in your browser. After the line the difference of the whole lap stays for a moment.

A **ghost** is a see-through car that drives a recorded lap again beside you, in practice and qualifying: your own best lap with this car, the world record of the track, or the world record with your car. Choose it in Settings or with G. It fades when you are close, and nothing can hit it. Records set before laps were kept have no ghost until somebody beats them. If you do not have the car of a record on this computer, the ghost looks like yours.

The **racing line** runs along the road ahead: green means your speed is fine, amber lift, red brake. The speeds suit your car and the surface the line runs over. It uses the track's own AI line where that is a real racing line, and works one out where it is not. Switch it off with L or in Settings.

Follow another car closely and its **slipstream** cuts your drag, so you gain on the straights. In corners the same disturbed air costs downforce, mostly at the front of race cars. Turbo engines take a moment to build boost, big ones longer. Tyres do not wear.

In laps and endurance races the board shows the gap to every driver in seconds: − is ahead of you, + is behind.

Barriers, posts and other cars are solid. Glancing hits scrape along, and catching something off centre turns the car. After a reset, other cars pass through you for two seconds.

### Types of race

The host picks one of four types of race in the lobby:

- **Laps**: a set number of laps, everyone starting together, as in GT or Formula racing. First over the line wins.
- **Endurance**: a set time, from 5 minutes to 24 hours. The most laps wins. When time is up, everyone finishes the lap they are on. Cars that finish the same number of laps are ranked by when they crossed the line.
- **Rally stage**: one run from start to finish against the clock. Drivers set off from the same spot 10 seconds apart and cannot touch each other. The board compares times at the same point of the stage, so − means they are faster than you there.
- **Drift**: points for sliding instead of time. Everyone gets the same number of runs, drives at once and cannot touch each other. The best run counts, and the highest score wins. See [Drifting](#drifting).

On a point-to-point road, a race of any type is one run to the end, so use a circuit for the first two. On a circuit, a rally stage is one lap. In a drift event a run is a lap of a circuit or the whole road, which starts again from the beginning for the next run.

For laps and endurance the host can add **qualifying**, 1 to 10 laps. Everyone drives at the same time, without contact or slipstream, and gets a run-up so that the first lap is a flying one too. Your fastest valid lap decides where you start; without one you start behind those who have one. The host then starts the race. Changing your car in between puts you at the back.

### Time of day and weather

Pick day or sunset, and clear, overcast or rain: under **Practice alone** for yourself, in the lobby as the host for everyone. The choice is remembered. It works on every track and only changes how things look and sound. Grip, lap times and leaderboards are the same in the rain as in the dry.

### Drifting

A slide counts when the car points at least 12 degrees away from where it is going, above about 32 km/h, on the road. More angle earns more, up to 40 degrees, and so does more speed, up to 90 km/h. Hard cornering alone earns nothing, and neither does sliding over the same piece of road twice in a run, so donuts do not pay.

- **Zones**: purple stripes on the outside of corners. While the rear wheels are over them, points count double. They come from the edges in the track's AI line. Tracks without those have no zones and work the same otherwise.
- **Multiplier**: slide the other way within 1.2 seconds and it goes up by one, to ×5 at most. Each slide has to last at least 0.4 seconds.
- **Banking**: points are safe once the car has been straight for 1.2 seconds, or crosses the line. Spinning, stopping, hitting something hard, all four wheels off the road or a reset before that loses them. What is banked stays.

If two drivers have the same best run, the second best decides. After the first driver has finished, the others get 90 seconds, or one and a half average laps where that is longer; runs they have completed by then still count. Lap times from a drift event never go on the leaderboards.

To slide on tarmac, arrive at 80 to 110 km/h, steer in and hold the handbrake for about half a second. Then stay on the throttle and keep steering into the corner, with another tap of the handbrake when the car straightens. Power or lifting alone does not bring the tail out far enough. Sports and road cars with rear-wheel drive slide longest, front-wheel drive shortest.

Pick **Drift** and press **Drive** under Practice alone to drive run after run against your own best on that track, which is kept in this browser.

### Track limits

Keep at least one wheel on the road or kerb. With all four off, the lap no longer counts as your best. In a race you get three warnings, then 5 seconds are added each time. You are not warned if another car touched you just before, if you reset with R, or if you lost a third of your speed without cutting the corner. A long shortcut does not count at all: press R to go back to where you left the track. The host can turn track limits off in the lobby.

## Accounts and leaderboards

Drivers can create an account with a name and a password. While they are signed in, their best valid lap on each track goes on its leaderboard, from practice and from races, along with the car they drove. Races with track limits switched off do not count. Every layout has its own board. Behind it is a board for each car, by the car's name, and the server keeps where the car went on a lap that sets a record. In practice and in qualifying the world record of the track, and the one with your car, stand below your own times. Driving without an account works as before.

`/leaderboard` lists the record of every track, and can be narrowed to a track, a car or both. The address keeps the choice, so you can share it. It shows up to 200 tracks, in alphabetical order. The server remembers what it read and only reads again where a time changed; changes made by hand in the Firebase console show after an hour, or a restart (on Vercel after two minutes).

While you drive, the lap is split into sectors: at the timing lines the track brings along, or else into three equal parts. Each turns purple (REC) when it is faster than anyone's on the leaderboard, green (PB) when it is your own best with that car, and yellow, with the time lost, when it is slower. Sectors of an invalid lap have no colour, and neither laps with a setup nor races without track limits are compared with the leaderboard.

Accounts and times are kept in Firestore. To turn them on:

1. In the [Firebase console](https://console.firebase.google.com) create a project. Analytics is not needed.
2. Open **Firestore Database** and choose **Create database**. Name it `raging-browser-gp`, pick a location near your players and start in **production mode**. Only the game server talks to the database, so its rules can stay closed.
3. Under **Project settings**, **Service accounts**, choose **Generate new private key**. This downloads a JSON file. It gives full access to the project: do not commit or share it.
4. Set `FIREBASE_SERVICE_ACCOUNT` on the game server to the whole contents of that file, then restart it. In `.env`, put it between single quotes. It never belongs in a variable that starts with `VITE_`.

Passwords are stored as salted scrypt hashes. No e-mail address is asked for, so there is no reset link: on the admin page, under **Drivers**, you can set a new password, remove someone's times or delete an account. Drivers can delete their own account too.

A track is recognised by the contents of the mod, so everyone needs the same version of it to share a board. The safest way is to add it on the admin page.

## Adding mods

Open **Change car** or **Change** (track) and drop in a `.zip`, `.7z`, `.rar`, a bare `.kn5`, or an unpacked mod folder. One archive can hold several cars and tracks. Your own Assetto Corsa installation works as well: drop a folder from `content/cars` or `content/tracks`.

Mods are stored in your browser. Those that come from the server or from other players are deleted a week after you last used them, except the last five cars and five tracks. When you use one in a lobby it is sent to the server so the other drivers can fetch it. Only members of that lobby can download it, and it is deleted about an hour after the last lobby stops using it. Only share mods whose authors allow it.

### For everyone, from the admin page

Set `ADMIN_PASSWORD` (8 characters or more) on the server and open `/admin`. Cars and tracks added there appear for every player, marked **From this server**, and are downloaded the first time someone uses them. You can also:

- rename cars, tracks and layouts
- change a car's power, weight, top speed, tyre grip, driven wheels, type (road, sports, GT, prototype or formula) and engine sound
- hide something without losing it, or delete it
- compress mods that were added before the game did that by itself: the page says so if there are any. It downloads each one and sends it back, which takes a while

Mods are compressed before they are sent and unpacked while they download. The track you chose starts downloading before you press Drive, unless the browser asks to save data.

The files and changes live in a bucket if you set one up (below), otherwise in `DATA_DIR/catalog`. Without a bucket, `DATA_DIR` must be on a disk that survives restarts and deployments, and many hosts wipe theirs. Use HTTPS, or the password travels in the clear. Everything visible there can be downloaded by anyone who can open the game, so only add mods whose authors allow it.

```sh
ADMIN_PASSWORD='something long' npm start
```

### Keeping them in a bucket

Any S3-compatible storage works: Backblaze B2, Cloudflare R2, Amazon S3. The server then needs no lasting disk, which makes a free host enough. With Backblaze B2:

1. Create a **private** bucket. Under **Lifecycle Settings** choose **Keep only the last version of the file**, or deleted mods keep taking up space.
2. Under **CORS Rules**, allow sharing with HTTPS origins, for downloads through the S3-compatible API. Players then fetch mods straight from the bucket. Without this the game still works, but everything passes through your server, and the admin page tells you so.
3. Create an application key limited to that bucket, with read and write access.
4. On the server set `S3_ENDPOINT` (such as `s3.eu-central-003.backblazeb2.com`), `S3_BUCKET`, `S3_KEY_ID` and `S3_SECRET`.

Mods that players bring to a lobby themselves stay on the server's disk while the lobby needs them. Only on Vercel, which has none, do they go to the bucket.

What is read from a mod:

| | |
| --- | --- |
| Models | KN5 versions 4 to 6, with DDS, PNG and JPG textures |
| Tracks | Layouts (`models_*.ini`), surfaces (including which count as track), grid slots, timing gates, the AI line for laps and the minimap |
| Cars | Liveries, wheels, and power curve, weight, top speed and class from `ui_car.json`. From an unpacked `data` folder also gear ratios, shift time, drive layout and split, tyre grip, weight balance, centre of gravity, brake balance, engine braking and turbo pressure, all kept within what suits the type of car. The engine type (cylinders, layout, turbo) comes from its text and `engine.ini`, and shapes its sound |

As in Assetto Corsa, only track meshes whose name starts with a digit can be hit.

A car's figures come from its `data` folder or, without one, from its packed `data.acd`. That is read while importing and not kept or sent on. From it come weight, gearing, tyres and brakes, but also wings, springs, anti-roll bars, dampers and turbo lag, so two cars of one type drive differently. Racing cars only differ a little, to keep them level. For such a car the help that keeps it from turning by itself steps back in a corner you hold, until it starts to slide; each car is tried out when it loads, and one that would be hard to drive with keys keeps more help. A mod's own scripts are never run. Where an author has locked it some other way, only the numbers in `ui_car.json` are used, and the import says so.

Not supported: encrypted models, animations, and Custom Shaders Patch extras.

**Relief and shine** come from the materials in the model:

- Normal maps (`txNormal`), detail normal maps (`txNormalDetail`, `txDetailNM`) and, for the multimap shaders, `txMaps` (red: specular, green: gloss, blue: reflection). They are loaded at half the size of colour textures. Flat dummies, ordinary pictures and object-space maps in their place are ignored.
- Beside the road a surface is matt unless its shader and values (`ksSpecular`, `ksSpecularEXP`, `fresnelMaxLevel`, `fresnelC`) say otherwise. Names such as `armco`, `window` or `concrete` then decide whether it shines like metal, glass or neither, and nothing becomes a mirror. Kerbs always have a dull gloss.

### Engine sound

A car uses the recordings from its own sound bank (`sfx/<car>.bank`): the game reads which clip belongs to which revs and throttle, and keeps only those, a few MB. When there is none, the sound is synthesised from the engine type. That also happens when:

- the bank is encrypted or its samples are compressed (only plain PCM can be read; the game tells you when you add the car)
- the mod has no bank of its own, only a `GUIDs.txt` that borrows the sound of another car

Only the engine itself is taken from the bank; tyres, wind and hits are always synthesised. Cars added before this feature need adding again. You can also supply plain loops as `sfx/engine_<rpm>.wav` (or `.ogg`, `.mp3`), up to 8 files and 6 MB; they win over the bank.

## Graphics

| Setting | |
| --- | --- |
| Low | Plain lighting and only a little dust and tyre smoke, for weak graphics chips |
| Medium | Sun shadows, soft shade beside and under walls, buildings, bridges and trees, sunlight through leaves that sway a little, clouds, sky reflections, asphalt that catches the sun, blades of grass near the car, detail and natural variation on grass, gravel and asphalt, a darker band of rubber along the racing line, relief from the mod's normal maps on roads, kerbs, walls and buildings |
| High | Adds normal maps everywhere, cars included, shine on whatever the mod marks as metal, glass or gloss, lacquered paint, denser grass that reaches further, sharper shadows and shadows of far trees and buildings, finer shade where things meet, glow, and blurred edges at speed |

If the frame rate drops, the game first thins out rain and spray, then thins out the grass and removes it, then lowers the resolution and then switches off the finer shade, glow and blur. The blur also stays off when the system asks for reduced motion, grass and trees stand still, there is half as much dust and spray, and a fifth of the rain.

**3D grass** can be switched off in Settings; Low never has it. Blades grow on every surface that looks like grass and can be seen, on the collision mesh or not, and take their colour from its texture. A material counts as grass by its name (`grass`, `turf`, `rasen` and so on), or, with vague names such as `terrain` and for whatever the collision mesh calls grass, when its texture is green or straw-coloured. The band of rubber needs an AI line, and is fainter where the road texture already has one.

**Shade** is worked out from the track's own models while it loads: for the ground up to about 50 m beside the AI line (around the start when there is none) and for what stands on it, how much of the sky is hidden. Loading spends 1.2 seconds on it at most; on a long track the rest follows in small steps while you drive, nearest to the start first, and fades in. It dims only light from the sky, never the sun. Trees are told by their shader or name (`tree`, `bush`, `pine` and so on) and lit as round crowns, also where the mod's normals are those of flat cards.

Tyres smoke when they are locked, spinning at a start or well sideways, and wheels trail dust on gravel, dirt and sand. The colour goes by the kind of surface the mod gives, not by its texture. For rivals it is worked out from how they move, up to 150 m away on High.

**Weather** needs nothing from a mod. In the rain asphalt gets darker and shines, with puddles in dips, along the edges and where the road is level, and less water where cars have driven the racing line dry; without an AI line the puddles go by the ground alone. Kerbs, walls and grass get darker too. On Medium and High places under bridges and roofs stay dry, no rain falls there, and High also darkens reflections where something beside the road hides the sky. Fast wheels throw up spray, and wet gravel gives no dust. Low has a darker road without puddles and only a few streaks of rain.

## Settings

Environment variables for the server. `npm start` also reads them from a `.env` file: copy `.env.example` to get going.

| Variable | Default | |
| --- | --- | --- |
| `PORT` | 8080 | |
| `ADMIN_PASSWORD` | none | Turns on `/admin`. At least 8 characters |
| `DATA_DIR` | `./data` | Admin catalogue and temporary mod storage |
| `MAX_MOD_MB` | 1024, on Vercel 400 | Largest single mod |
| `MAX_STORE_MB` | 20480 | Total for mods shared in lobbies |
| `MAX_CATALOG_MB` | 20480 | Total for mods added on the admin page |
| `MOD_TTL_MINUTES` | 60 | How long unused mods are kept |
| `S3_ENDPOINT`, `S3_BUCKET`, `S3_KEY_ID`, `S3_SECRET` | none | Bucket for the admin catalogue. Set all four or none |
| `FIREBASE_SERVICE_ACCOUNT` | none | Turns on accounts and leaderboards. The service account key, as JSON |
| `FIRESTORE_DATABASE` | `raging-browser-gp` | Name of the Firestore database, if yours is called something else |
| `S3_REGION` | from the endpoint | Only if your provider asks for one |
| `CATALOG_CACHE_MB` | 1024 | Disk used to cache mods from the bucket |
| `REDIS_URL` | none | Keeps lobbies in Redis, so that several servers can share them. Needed on Vercel |
| `CONNECTION_SECONDS` | 300 | Vercel only: how long a connection may last, as in `maxDuration` |
| `ALLOWED_ORIGINS` | none | Comma-separated addresses the game is served from, when not this server |
| `TRUST_PROXY` | off | Not needed on Vercel. Behind a reverse proxy, so join and sign-in throttling sees real addresses. `1` reads `X-Forwarded-For`; behind Cloudflare, Render included, use `cf-connecting-ip` |

## How it fits together

- `src/ac`: Assetto Corsa file formats, mod import, and turning models into merged geometry plus a collision tree
- `src/game`: car physics (fixed 120 Hz), lap tracking, cameras, HUD, sound, rendering with automatic resolution scaling. Each browser works out its own half of a crash between two cars, and rivals are drawn where they are predicted to be right now
- `src/admin.tsx`, `server/catalog.ts`: the admin page and the cars and tracks it manages
- `server/accounts.ts`, `server/records.ts`, `server/firestore.ts`: accounts, leaderboards and the database behind them
- `src/leaderboard.tsx`: the page with the records of every track
- `src/net`, `server`, `shared`: lobbies, 30 Hz car state relay, mod transfer
- `server/rooms.ts`, `server/redis.ts`: who is connected to which server, and lobbies that several servers share
- `api/index.ts`: the server as a Vercel function; `server/index.ts` runs the same one on your own machine
- `src/builtin.ts`: generates the starter car and track as real KN5 mods

Each browser simulates its own car and reports its own laps, so races and leaderboards are built for friends, not for strangers who might cheat.

## Tests

```sh
npm test                          # formats, physics, laps, lobby server
node test/bench.ts                # handling figures for three reference cars
node test/slides.ts               # how far and how long each kind of car slides on tarmac
npm run build && npm run test:e2e # whole races of every type in two browsers, the admin page, accounts and normal maps (needs Chrome)
npm run test:vercel               # lobbies and the admin page on a stand-in for Vercel (needs Chrome and redis-server)
npm run test:sound # renders and measures the sound, and writes samples to test/output (needs Chrome)
```
