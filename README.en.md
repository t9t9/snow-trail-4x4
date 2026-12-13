# Snow Trail 4×4

[한국어](README.md) | **English**

A 3D off-road driving game for the browser: take a four-wheel-drive jeep down a snow-covered dirt trail through the mountains.
Built with nothing but Three.js and Vite. Every model, texture and sound is generated in code — there are no external assets.

![A 4×4 jeep on a snowy forest trail](docs/screenshots/01-hero.jpg)

## Gameplay clips

| | |
|---|---|
| ![Daytime chase camera](docs/gifs/01-day-chase.gif) | ![Passing a checkpoint](docs/gifs/02-checkpoint.gif) |
| **Daytime** — chase camera through the forest. | **Checkpoint** — an ice patch right after the gate. |
| ![Hood camera](docs/gifs/03-hood-cam.gif) | ![Dusk drive](docs/gifs/04-dusk.gif) |
| **Hood camera** — across a long stretch of ice. | **Dusk** — headlights on, taking a bend. |
| ![Night drive](docs/gifs/05-night.gif) | ![Far chase camera](docs/gifs/06-far-chase.gif) |
| **Night** — driving by headlight. | **Far chase camera** — past the second checkpoint. |

Each clip is 10 seconds of play shown at 2× speed as a 5-second GIF (640×480, "High" graphics, HUD not included).

## Screenshots

| | |
|---|---|
| ![Chase camera](docs/screenshots/02-chase.jpg) | ![Checkpoint gate](docs/screenshots/03-checkpoint.jpg) |
| **Chase camera** — kicking up snow along the forest trail. | **Checkpoint** — a gate every 500 m, with an ice patch just beyond it. |
| ![Dusk](docs/screenshots/04-dusk.jpg) | ![Night](docs/screenshots/05-night.jpg) |
| **Dusk** — low orange light and long tree shadows. | **Night** — under the stars you see only as far as the headlights reach. |
| ![Hood camera](docs/screenshots/06-hood-cam.jpg) | ![Jeep close-up](docs/screenshots/01-hero.jpg) |
| **Hood camera** — tyre marks left on the ice. | **The jeep** — snow spatter on the lower body, mud tyres, roof rack. |

The screenshots were captured at the "High" graphics setting and show the 3D view only (the HUD is not included).

## Features

- **An endless mountain trail** — winding road, climbs and descents, ruts, potholes and ice patches, all generated procedurally.
- **Custom vehicle physics** — suspension and tyre slip for each of the four wheels, simulated 240 times per second. Grip changes between deep snow, packed snow and ice.
- **Selectable drive modes** — 2H (rear-wheel), 4H (four-wheel) and 4L (four-wheel low range). Use 4L for steep grades and go easy on the throttle on ice.
- **Handbrake turns, reverse and a 5-speed automatic**, plus collisions with trees, rocks and gate posts.
- **Three times of day** — day, dusk and night — with working headlights.
- **Graphics** — a sky with clouds and stars, sparkling snow crystals and glossy ice, snow-laden conifers and birches, ambient occlusion and bloom, and three quality levels.
- **HUD** — speedometer, gear, RPM, inclinometers, per-wheel grip and checkpoint times.
- **Synthesized audio** — engine, wind, snow crunch and horn, all made with Web Audio.

## Controls

| Key | Action |
|---|---|
| `W` / `↑` | Accelerate |
| `S` / `↓` | Brake / reverse |
| `A` `D` / `←` `→` | Steer |
| `Space` | Handbrake |
| `T` | Cycle drive mode (2H → 4H → 4L) |
| `C` | Cycle camera (chase near · chase far · hood) |
| `L` | Headlights |
| `N` | Cycle time of day (day → dusk → night) |
| `G` | Cycle graphics quality (High → Low → Medium) |
| `R` | Reset onto the road |
| `H` | Horn |
| `M` | Mute / unmute |
| `P` / `Esc` | Pause |

The in-game text is in Korean.

## Getting started

Requires Node.js 20.19+ or 22.12+ (developed on Node 24).

```bash
npm install
npm run dev
```

Open the address printed in the terminal (`http://localhost:5173` by default) in your browser.

For a production build run `npm run build`; the output goes to `dist/`.

## Performance

On an RTX 3060 at 1600×1000, one frame takes about 7 ms to render on High, 4 ms on Medium and 3 ms on Low.
If the game stutters, press `G` to lower the quality.

## Project layout

| File | Contents |
|---|---|
| `src/main.js` | Renderer, post-processing, input, cameras, game flow, HUD |
| `src/terrain.js` | Terrain height function, chunk streaming, snow shader, trees, rocks and grass |
| `src/vehicle.js` | Vehicle physics and the jeep model |
| `src/sky.js` | Sky shader and environment lighting |
| `src/effects.js` | Snowfall, wheel spray and tyre tracks |
| `src/audio.js` | Synthesized audio |
| `src/noise.js` | Noise and random-number utilities |

## Built with

- [Three.js](https://threejs.org/) 0.187
- [Vite](https://vite.dev/) 8
