# MyApp — Session Handoff

Paste this whole file as context into the new Claude Code session, then continue.

## What this project is
An **Expo SDK 55** iOS app. The active screen is a **3D endless tunnel runner** built with **three.js (r0.166) on expo-gl**. A soldier character runs through a wireframe octagonal tunnel, dodging obstacles, collecting coins, and choosing between forking paths.

> ⚠️ **AGENTS.md rule (must follow):** Expo has changed — read the exact versioned docs at https://docs.expo.dev/versions/v55.0.0/ before writing Expo/native code.

## CRITICAL: which game is active
- **Active = three.js/expo-gl runner**: `App.tsx` imports `./src/game/screens/TunnelRunnerScreen`.
- There are OLD unused Skia prototypes in `src/game/skia/` (`SubwayRunnerScreen.tsx`, `TunnelRushScreen.tsx`). **Do NOT wire those into App.tsx.** An earlier session's memory wrongly said "the game is Skia because expo-gl black-screens" — that is STALE. expo-gl renders fine here; the three.js runner is the real game.

## File map (`src/game/`)
- `screens/TunnelRunnerScreen.tsx` — React screen: GLView + HUD + swipe gestures.
- `engine/createRenderer.ts` — sets up three.js scene/camera/renderer (expo-three `Renderer` + stub canvas), builds tunnel/obstacles/coins/character, runs the rAF loop, has `scene.fog`. Returns `{ gameState (getter), dispose }`.
- `engine/tunnel.ts` — the octagonal wireframe tunnel along a CatmullRom curve, the **fork/branch system**, and **ceiling lights**.
- `engine/loop.ts` — `GameState`: per-frame update, steering, jump/roll, camera chase, collision scan, coin pickup, and **fork branch selection/visibility**.
- `engine/obstacles.ts` — 6 solid obstacle kinds + decorative water; InstancedMesh per kind; procedural geometry with baked vertex-color shading.
- `engine/collision.ts` — lane/arc collision per obstacle kind.
- `engine/coins.ts` — coin rows between obstacles.
- `engine/character.ts` — loads `assets/models/Soldier.glb`, applies a **procedural matcap** material.
- `hud/HUD.tsx` — Skia HUD (distance, coins, speed streaks). Speed streaks anchored to tunnel vanishing point (`cy = height*0.4`).
- `theme.ts` — colors/spacing.

## expo-gl rendering constraints (important)
- **Real lights (MeshStandard/Lambert/Phong) render black/white on expo-gl.** Everything uses `MeshBasicMaterial` / `MeshMatcapMaterial` (unlit).
- 3D shading is faked two ways: **vertex-color gradients** (`paintGradient` in obstacles.ts) and a **procedural matcap** (character.ts `makeMatcapTexture` — a baked shaded-sphere DataTexture: warm key, cool fill, AO, spec, cyan `#7ee3ff` fresnel rim). To restyle the character, edit `base`/`rim`/light dirs there.
- Soldier.glb's embedded texture fails to load (`GLTFLoader: Couldn't load texture`) — this warning is HARMLESS; the matcap replaces it. Do not chase it.

## Features implemented this session
1. **Real obstacles** (obstacles.ts): `log` & `firepit` (jump), `hurdle` (jump or roll), `pipe` (overhead — roll only), `crate` & `boulder` (dodge lane), plus `water` (river band — DECORATIVE, never a game over, excluded from collision).
2. **3D matcap character** — metallic soldier with cyan rim glow (character.ts).
3. **Fork / two-path system**:
   - `tunnel.ts` `buildForks` splits the trunk into `left`/`right` branch curves (offset ±`FORK_OFFSET`, `smoothstep` bump ramp so ends meet the trunk exactly). Each branch is its own toggleable `Object3D` mesh (`fork.leftMesh` / `fork.rightMesh`).
   - `loop.ts`: **only one branch tube is ever visible** — `updateForkVisibility(u)` shows the branch matching current steer for upcoming forks; `sampleActivePath` commits/locks on entry (`committedForks` set). Steer left (`targetLane < 0`) → left path. This eliminated a confusing "web of lines" and doubles as tunnel "turns".
   - Glowing chevron arrows (`buildForkArrow`) mark each split.
   - Obstacles/coins skip fork windows (`inFork`).
4. **Fog "cave" effect** (createRenderer.ts): `scene.fog = new THREE.Fog(colors.bg, 26, 78)`; all world materials have `fog: true`. Distant tunnel/paths fade into darkness → only what's ahead is visible.
5. **Tunnel ceiling lights** (tunnel.ts `buildLights`) — additive-glow warm lamp spheres along the ceiling every 15 units, fade with fog. **JUST ADDED — not yet verified on device** (Metro went down before confirming; see below).

## ⚠️ CURRENT STATE / IMMEDIATE ISSUE
- **Metro (the packager) is DOWN.** The app shows a red "No script URL provided… unsanitizedScriptURLString = (null)" error because it can't reach the dev server on port 8081.
- **First step in the new session:** restart Metro, then reload the app. Metro is normally already running in this environment; if not, start it. Prefer the Browser/preview tooling or ask the user to run `npx expo start` in a terminal (do NOT run long-lived dev servers via a blocking Bash call). After Metro is up, relaunch: `xcrun simctl launch booted com.karan.antrepriz.MyApp`.
- The **additive-glow lamp** change (tunnel.ts `buildLights`, additive blending) has NOT been visually confirmed. Verify it renders as glowing lamps and doesn't hurt perf; if additive blending misbehaves on expo-gl, fall back to plain bright `MeshBasicMaterial` spheres.

## How to run / verify (macOS simulator)
- Bundle id: `com.karan.antrepriz.MyApp`. Metro on port `8081`.
- It's a dev build loading JS from Metro. JS-only changes → just reload (no native rebuild). Native/plugin changes → `npx expo run:ios`.
- Verify visually: `xcrun simctl launch booted com.karan.antrepriz.MyApp`, wait ~6–8s (longer if Metro is rebundling — a white screen means it's still bundling), then `xcrun simctl io booted screenshot <path>` and inspect.
- The auto-run (no input) dies at the first obstacle (~distance 140). To see later features (forks at 220m+), temporarily lower `FORK_FIRST` in tunnel.ts, screenshot, then revert.
- Typecheck: `npx tsc --noEmit 2>&1 | grep "src/game/"` — should be clean. (Two pre-existing canvas-cast errors in createRenderer are expected/handled via `as unknown as HTMLCanvasElement`.)

## Key tuning knobs
- **Fog / cave depth**: `scene.fog` near/far in createRenderer.ts (`26, 78`). Lower far = darker/more claustrophobic; higher = see further.
- **Forks**: `FORK_FIRST` (220), `FORK_SPACING` (360), `FORK_LENGTH` (150), `FORK_OFFSET` (12) in tunnel.ts.
- **Lights**: `LIGHT_SPACING` (15) and the two `addRow` colors/radii in `buildLights`.
- **Obstacle mix**: `pickSolidKind` weights, `MIN_GAP`/`MAX_GAP`, `WATER_PROBABILITY` in obstacles.ts.
- **Character look**: `makeMatcapTexture` colors in character.ts.

## Recovery note
`src/game/` is **untracked in git** (never committed). It was wiped once this session and recovered from **Cursor local file history** (`~/Library/Application Support/Cursor/User/History` — match each dir's `entries.json` `resource`). `createRenderer.ts` and `tunnel.ts` weren't in history and were reconstructed. If it's wiped again, that history is the backup. **Consider committing `src/game/` early in the new session.**

## Likely next tasks (not yet done)
- Verify/adjust the new ceiling lamps.
- Make the two fork paths **meaningfully different** (e.g. one coin-heavy, one risky shortcut) — currently both branches are clear; content is skipped inside fork windows.
- Optional: a jump/roll tutorial hint, difficulty tuning, App Store prep.
