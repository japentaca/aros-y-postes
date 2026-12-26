# AGENTS.md - Architecture Guide

## Overview
This project has been refactored from a single `index.html` file into a modular JavaScript architecture using ES Modules. This structure ensures better maintainability and separation of concerns.

## Directory Structure
```
/js
  /effects        # Visual effects classes
    CyberFireflies.js
    FireSystem.js
    LightBeacon.js
    PortalMaterial.js  # Animated swirl inside the rings
    Shockwave.js
    TrailRibbon.js
  /entities       # Game entities
    DroneBall.js
  /Config.js      # Global configuration object (CONFIG)
  /Globals.js     # Shared Global State (Scene, Camera, Game Objects)
  /Main.js        # Entry point, Event Listeners, and Animation Loop
  /PostFX.js      # Night bloom post-processing (lazy EffectComposer)
  /Scenery.js     # Floating island, instanced props and orbiting islets
  /Sky.js         # Procedural fantasy sky, baked once per mode into a cubemap
  /Spline.js      # Curve and pathfinding logic
  /Theme.js       # Day/Night cycle and visual themes
  /Utils.js       # Helper functions
  /World.js       # World generation and Round logic
```

## Key Components

### 1. Global State (`js/Globals.js`)
Instead of global variables attached to `window`, all shared state is held in the `GameState` object exported from `Globals.js`.
- Access this to modify `scene`, `camera`, `postsData`, `ballsArray`, etc.
- Example: `import { GameState } from './Globals.js'; GameState.scene.add(...)`

### 2. Configuration (`js/Config.js`)
All tunable parameters (speed, counts, sizes) are in the `CONFIG` object.
- UI Controls in `index.html` modify `CONFIG` via listeners in `Main.js`.

### 3. Entry Point (`js/Main.js`)
- Initializes the Three.js scene, renderer, and lights.
- Sets up UI event listeners.
- Contains the main `animate()` loop.
- **Note**: If you need to change the game loop logic (movement, collision detection), check `animate()` here.

### 4. World Logic (`js/World.js`)
- `generateWorld()`: Rebuilds the scene (terrain, posts, enemies) based on current config.
- `startPlayerRound()`: Logic for starting a new player run.
- `resetFireflies()`: Helper to restart/update the fireflies effect without regenerating the whole world.

### 5. Render pipeline / Post-processing (`js/PostFX.js`)
- At the end of `animate()` (`js/Main.js`) the frame is rendered either directly
  (`renderer.render`, day or bloom off: zero cost, native canvas MSAA) or through
  `renderWithBloom(dt)` when `CONFIG.isNight && CONFIG.bloom` (toggle "Bloom (noche)").
- The `EffectComposer` is created lazily on the first bloom frame; `window.onresize`
  calls `resizePostFX()`.
- **Selective bloom**: only objects with `obj.layers.enable(BLOOM_LAYER)` (constant in
  `Globals.js`) feed the bloom: rings, halos, discs, fire/sparks, beacon, shockwave,
  drone trails (and the lights, so they are lit the same). Grid, stars, fireflies,
  posts and drone bodies are excluded on purpose (sub-pixel elements made the bloom
  flicker). A new glowing effect must enable that layer.
- Render targets store sRGB-encoded values (same blending as the canvas) via
  `isXRRenderTarget` + HalfFloat + MSAA×4; there is no `OutputPass`. Read the header
  of `PostFX.js` before touching color space, MSAA or pass order.
- Tunables (strength, radius, threshold, input clamp) are constants at the top of
  `PostFX.js`; `getBloomPass()` allows live tweaking from the console.

### 6. Fantasy look on a low GPU budget (`js/Sky.js`, `js/Scenery.js`)
- **Sky**: the expensive shader runs once per mode (day/night) into a cached cubemap;
  per frame the background is a single texture lookup. It is static by design.
- **Scenery**: one `InstancedMesh` per prop type, no textures, and a single shared
  `sceneryMaterial` (also used by the island; never dispose it on regenerate). Its
  geometries need the `color` and `aGlow` attributes (use `paint()`).
- Props keep clear of the ring corridors and are height-limited by the camera climb.
- `applyWorldTheme()` (`Theme.js`) themes world objects and runs at the end of
  `generateWorld()`; `updateTheme()` also switches sky and lights.

### 7. Camera path (`js/Spline.js`)
- Rings can be crossed through either face: `orientRing()` picks the one facing the
  previous ring's exit. Do not assume the camera travels along `+post.normal`.
- A new lap continues from the last ring's exit (`from` argument), without a jump.

## How to Evolve this Project

### Adding a New Visual Effect
1. Create a new class in `js/effects/MyNewEffect.js`.
2. Import it in `js/World.js`.
3. Instantiate it inside `generateWorld()` and attach it to relevant objects.
4. If it needs per-frame updates, call its `update()` method inside `animate()` in `js/Main.js`.
   If it should glow at night, enable `BLOOM_LAYER` on its mesh (see `js/PostFX.js`).
5. If it needs dynamic updates from UI (like resetting), expose a specific function in `World.js`.

### Modifying Game Rules
- **Movement/Splines**: Edit `js/Spline.js` for path generation or `js/Main.js` for player movement along the spline.
- **Level Generation**: Edit `generateWorld()` in `js/World.js`.

### Changing UI
- HTML/CSS changes go in `index.html`.
- Logic changes (event listeners) go in `js/Main.js`.

## Dependencies
- **Three.js**: Imported via CDN in `index.html` (ImportMap). Modules use `import * as THREE from 'three'`.
