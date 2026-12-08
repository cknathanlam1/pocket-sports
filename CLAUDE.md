# Pocket Sports: phone-as-paddle table tennis

Browser game: the laptop renders a 3D table tennis match (Three.js); a phone joins by QR
code (no install) and becomes a motion-controlled paddle. Built milestone by milestone
(M0 scaffold → M5 deploy); see the build spec for the full plan. Current: **M5 built + online 2-player + beach volleyball (split-screen first person, body-motion controls) + local 2-player (two phones)** (Render deploy config, production server hardening, error states, performance pass) on top of M4 audio/practice/tutorial, M3 phone swings and the Claude Design reskin. First deploy and real-phone verification are pending.

## Commands
- Windows PowerShell blocks `npm.ps1`: use `npm.cmd ...` there (or Git Bash / cmd).
- `npm run dev`: ws server (:8787, `node --watch`) + Vite (:5173, proxies `/ws`). Open http://localhost:5173
- `npm run tunnel`: public HTTPS URL for phone testing (needs `cloudflared`, see below)
- `npm test` / `npm run test:watch`: Vitest (`tests/**/*.test.ts`)
- `npm run fixtures`: regenerate the synthetic sensor recordings in `tests/fixtures/recordings/`
- `npm run typecheck`: `tsc --noEmit` (strict)
- `npm run build && npm start`: production. One Node process serves `dist/` + `/ws` on `$PORT` (default 8787). `/healthz` reports room and socket counts.

## Architecture
- `/design`: Claude Design reference, read-only: `tokens/` (design-system CSS, verbatim) and `SPEC.md` (a digest of every screen, game token, hit tier, motion/sound rule and the 3D asset list). **Visuals: /design wins. Behavior: the spec wins.**
  The raw `.dc.html` lives in Claude Design (link in `design/README.md`). Reading it from here needs `/design-login`, or Claude in Chrome with your claude.ai session.
- `/shared`: protocol types (`protocol.ts`), constants, net (`ServerConn`, `PeerLink`), `quat.ts`, `clock.ts`.
  `styles/`: `tokens.css` (DS tokens in `ds/` + game tokens like `--p1`/`--p2`/`--ball`/`--table`), `fonts.css`, and `game.css` (chunky buttons, chips, keyframes).
  Fonts: Poppins + Caveat from Google Fonts, Open Sauce One from Fontsource on jsDelivr (pinned 5.3.0).
  `art/`: React ports of the design components (`Char` with poses and looks, `Paddle`, `HandPhone`, `Wordmark`/`BigLogo`/`Sunburst`/`StampWord`).
- `/engine`: pure TS (rules, physics, shot model, CPU). **No DOM/Three.js imports** so it is testable and can run server-side.
  All tuning values are in `engine/config.ts` (the dev panel exposes them).
- `/display`: laptop app at `/` (`index.html` → `display/main.tsx`). Three.js scene with an explicit rAF loop; React only for menus/overlays.
- `/controller`: phone app at `/p/:room` (`controller.html` → `controller/main.tsx`)
- `/server`: Node `http` + `ws`. `rooms.ts` holds one display + one phone per 4-letter code (10 min idle expiry), forwards WebRTC signaling, and relays peer messages. A ws ping every 5 s drops dead sockets. In dev it only does ws, and Vite serves pages.
- `/tests`: Vitest

### Engine (`/engine`)
- `config.ts`: every tuning value (physics, shot model, assist, CPU table, serve, movement). `Game` reads it live, so the dev panel (M3) can mutate it.
- `physics.ts`: ball step at 240 Hz in *sim* time (RK2), gravity + drag + Magnus, swept collision vs table/net/floor, spin-coupled table bounce (Coulomb friction, hollow-sphere inertia).
  Deviation from the spec: Magnus lift saturates above spin ratio r|ω|/|v| = `magnusMaxSpinRatio` (0.5). The spec's linear formula lets heavy backspin out-lift gravity, so some shots couldn't land.
- `solver.ts`: simulate-and-correct launch solver (2×2 Broyden on the aim point). It searches outward from the intended pace when no trajectory at that pace lands and clears the net. `solveServe` targets the 2nd bounce.
- `shot.ts`: swing features → intent (timing → lateral, face → depth/arc, peak → pace, path → top/back, roll → side) → `resolveShot` (scatter, assist pull-back, injected borderline errors).
- `rules.ts` (score/serve rotation/deuce/match), `referee.ts` (lets, faults, point reasons from ball events), `cpu.ts` (shot choice per level).
- `game.ts`: orchestrator. `update(realDt)` accumulates realDt × `gameSpeed` into fixed steps. `swing(side, ageRealSec, features)` is lag-compensated:
  it looks up the ball at the swing moment in a ring buffer, judges timing against the predicted ideal contact (apex after the bounce, or 0.3 m past the end line),
  then re-simulates the struck ball forward to now. Players auto-move to the predicted contact (CPU after its reaction delay).
- Coordinates: x lateral (+x = near player's right), y up, z along the table (+z = near/human end), net at z = 0. Side 0 = near, side 1 = far.

### Display (`/display`)
- `runtime.ts` owns renderer, `World` (scene/World.ts: primitives venue, table, avatars, paddle, ball, blob shadow, trail, camera), input, and the current `Game`.
  The menu shows a CPU-vs-CPU attract match. In dev, `window.pocket` exposes the runtime for scripted playtests.
- `input/PaddleInput.ts` is the swappable input interface. `MouseInput`: mouse Y = face, click / sideways flick = swing (pace from mouse speed), W/S = top/backspin, A/D = sidespin, Space = toss.
- `store.ts` + `ui/`: React screens on a 1440×900 stage scaled to the window (`ui/Stage.tsx`), named after the design ids:
  title 7a → pairing 2a/2b → calibrate 2c (live tilt/roll mirror) → menu 2g (+ settings) → setup 2i → match HUD 2j–2o (score cards, rally pill, phone pill, banners, coach hint,
  hit tiers 7c/7d, POINT! 7e, match-point glow) → paused 2p / connection lost 2r → results 2q. Customize 2h saves a look to localStorage.
  Between matches the phone mirrors the laptop menu, setup and results (`controller/PhoneMenu.tsx`, `st.menu` → `act` messages back). The laptop stays the source of truth.
  Phone taps still work on the laptop screens too (menu → setup → start); the pause button toggles pause.
  The near player is rendered see-through (`ghost()` in `scene/World.ts`) so the ball stays visible behind them. Hit tiers: Nice < 35 km/h, Great 35–55, SMASH 55+ or |timing| < 20 ms
  (hit-stop 40/80 ms, camera shake, flash). In dev, `window.pocketStore` exposes the UI store.
### M4: audio, practice, tutorial, feedback
- `display/audio/Sfx.ts`: Web Audio, fully procedural (oscillators + filtered noise, no sample files). The context unlocks on the first click/key.
  Sounds follow design/SPEC.md: hit layers by speed (tock/tick/crack, pitch rises with power), bounce "pok" panned by ball x, net thud/tick, ball machine,
  crowd ambience + claps on a won point + "ooh" at rally 8 + cheer on a win, marimba UI blips (any `#ui button`), connect/disconnect two-notes, deuce drumroll, match-point pulse, win jingle.
  Added later: swing whoosh (pitch/loudness by swing speed, on hits and misses), serve toss flick, deck bounce (once per point), "your serve" bell, game won/lost stingers,
  a soft "wah-wah" for a lost match, pause/resume blips.
- `display/audio/Music.ts`: procedural soundtrack (step sequencer with lookahead scheduling; marimba, steel pan, bass, pads, kick/rim/shaker). Tracks: menu (F major, 100 BPM, steel melody),
  match (B♭, 112 BPM, sparse offbeat stabs; ducked to 50% while the ball is live; busier hats/kick + steel riff at match point or deuce), win (bright, with melody), lose (D minor, slow, no drums).
  `runtime.syncMusic()` picks the track from the screen (crossfade ~0.8 s); paused muffles it through a lowpass. Audio suspends while the tab is hidden.
- Mix: effects bus (`audio.volume`) + music bus (`audio.music`, ×1.4) → master (mute). Settings has Effects and Music sliders (persisted).
- Practice (`Game` with `mode: 'practice'`, controllers `['human', 'machine']`): the machine feeds rally balls from the far end (speed, spin none/top/back/side/mix,
  placement BH/Mid/FH/random, pace). Feeds count as rally balls, not serves. No score: `practice` events give a good/miss/out/net result plus streak and best.
  `ui/screens/Practice.tsx` has the streak card and live machine controls (`rt.setMachine`, persisted). Start it from the laptop menu or the phone menu.
- Tutorial 2d–2f (`ui/screens/Tutorial.tsx`): shown once after the first calibration (`store.tutorialDone`), replayable from Settings. Steps: timing (swing as a sweeping
  ball crosses the green zone, 2×), tilt (live face angle, swing with an open face), spin (brush-up swing → path in the topspin zone). Uses `rt.tapSwings` so swings bypass the game; works with the mouse too.
- 3D feedback (`scene/World.ts`): cheer/sad poses on every point (held 1.4 s), bounce rings, hit sparks (star on Great/SMASH), ball squash on bounce, pool shimmer, ball-machine model in practice.
- Toasts: weak connection (phone RTT > 150 ms, once per session), phone disconnected.

### Pairing + transport (M2)
- `shared/protocol.ts`: peer messages (`PhoneMsg`/`DisplayMsg`, short keys) and client↔server messages (create/resume/join/sig/relay).
- `shared/net/ServerConn.ts`: reconnecting WebSocket. `shared/net/PeerLink.ts`: relay through the server carries traffic as soon as the peer is present. WebRTC (display offers; channels `o` unordered with maxRetransmits 0, and `r` reliable) takes over once open.
  It reports `relay` if P2P isn't up in 3 s, but still upgrades if P2P connects later. Lossy kinds (`o`, `ping`, `pong`) use `o`. Add `?relay` to either page's URL to force relay.
- `shared/clock.ts`: phone pings, laptop pongs (t0,t1,t2), and the lowest-RTT sample of 10 wins. Rounds run on connect, on transport change, and every 10 s. The phone reports `{sync: off, rtt}` and the laptop converts phone timestamps with `off`.
- Laptop: `display/net/PhoneHost.ts` owns the room (it survives reloads via sessionStorage + token) and feeds `display/input/PhoneInput.ts` (paddle = q0⁻¹·q).
  `runtime.ts`: a phone tap starts a match / resumes / tosses. Losing the phone mid-match auto-pauses and shows the reconnect QR. `st` UI state and `hit` feedback go to the phone.
- Phone (`/controller`): `orientation.ts` (W3C alpha/beta/gamma → quaternion, pure), `sensors.ts` (iOS permission from the tap, orientation stream, wake lock, portrait lock, vibrate), `session.ts` (join, link, clock sync, 60 Hz `o` stream, calibration), `main.tsx` (screens 3a–3l, plus the 7f SMASH flood with tier-based vibration).
  Calibration pose: phone upright, screen toward the player. In that pose the device axes equal the paddle axes, so q0⁻¹·q drives the on-screen paddle directly. Motion is judged by events arriving, not by the permission answer.

### Swings (M3)
- `controller/motion.ts` (pure, replayable): `RateAdapter` → `SwingDetector` → `MotionPipeline`. Browsers disagree on rotationRate axis labels and units, so the adapter starts with the
  W3C mapping and **auto-calibrates**: it compares rotationRate against the ω derived from successive orientation quaternions, then locks the best of 96 signed permutation × unit candidates.
- Detector: |ω| ≥ `swing.onsetDegPerSec` starts tracking. The swing is emitted once |ω| < peak × `peakDropRatio`, stamped at the parabolic-refined peak; refractory `refractoryMs`.
  Features: peak |ω|; face = paddle pitch vs calibration (+ = open: the phone's back tilts up); path = −mean ω_x (+ = upward brush/topspin); roll = mean ω about `swing.rollAxis`.
  **Deviation:** the spec says roll is about the phone's long axis (y), but with the phone held upright the main swing rotates about y, so every swing would get sidespin.
  The default is `z` (screen normal, steering-wheel twist). Switch in the dev panel.
- Phone sends `s` (reliable channel, phone clock) and |ω| inside `o`. The laptop converts with the clock offset; `Game.swing` judges at the swing moment
  (ring buffer = `hit.ringBufferMs` of real time) and re-simulates forward.
- Dev panel on the laptop (backtick key): link/RTT/clock offset, a |ω| graph with swing markers, last swing features + delivery lag, last hit timing, and sliders for every numeric
  config value (saved to localStorage via `display/devConfig.ts`; "Copy config"). Swing params are pushed to the phone live (`cfg` message).
- Phone dev mode `/p/CODE?dev`: Record button → raw sensor JSON (share sheet or download). Add `expected.peaks` (ms) and drop it into `tests/fixtures/recordings/`.
  `tests/swing.test.ts` replays every file there; the current iPhone/Android files are synthetic (60 Hz / 100 Hz + jitter), so replace them with real ones.

Routing: `/p/:room` → `controller.html`, via a Vite middleware in dev (`vite.config.ts`) and `server/static.ts` in prod. Both use `CONTROLLER_PATH_RE`.

Conventions: TS strict + `erasableSyntaxOnly` (no enums or parameter properties) because the server runs `.ts`
directly on Node ≥22.18 type stripping. Import local files with explicit `.ts`/`.tsx` extensions and use `import type` for types.
Quaternions on the wire are `[x,y,z,w]`. Ask before adding dependencies beyond: vite, typescript, three, react, ws, vitest, qrcode-generator.

### M5: deploy, error states, performance
- **Hosting: Render free web service, Virginia (US East)**, defined in `render.yaml` (Blueprint). Render terminates HTTPS and proxies WebSockets.
  Build `npm ci && npm run build`, start `node server/index.ts` (not `npm start`, so SIGTERM reaches the server), health check `/healthz`, `NODE_VERSION=24`, auto-deploy on push to `main`.
  Free-plan behavior: the service sleeps after 15 min with no HTTP requests or WebSocket messages, and the next visit waits ~30–60 s while it wakes. An active match keeps it awake. Upgrading to Starter ($7/mo) removes the sleep.
- **Live: https://pocket-sports-2nve.onrender.com** (Render Blueprint from GitHub repo `cknathanlam1/pocket-sports`; every push to `main` redeploys).
- `server/static.ts`: serves `dist/` from memory, brotli/gzip precompressed on first request, ETag/304, immutable cache for hashed `/assets/`, `no-cache` for pages, GET/HEAD only,
  security headers (nosniff, referrer policy, `X-Frame-Options: DENY`, COOP). No CSP yet: fonts come from Google Fonts and jsDelivr. `server/index.ts`: ws `maxPayload` 64 KB, graceful shutdown on SIGTERM (closes sockets with 1012 so clients reconnect).
- Restarts are survivable: rooms live in memory, so a redeploy or wake-up loses them, but `resume` re-creates the display's room under the same code and token if the code is free, and the phone retries `join` every 3 s (20 tries) after a not-found. Pairing survives a restart without rescanning.
- Error states. Laptop: WebGL 2 missing or renderer failure → full-page message (`display/main.tsx`), server unreachable for 4 s → top banner with Retry now (`ServerBanner` in `Overlays.tsx`; play continues with the mouse), room expired → toast with the new code.
  Phone: Room not found (with retry), motion blocked/unsupported/insecure, a "still trying… server may be waking up" hint after 8 s of joining.
- Performance: `World.sync` allocates nothing per frame (scratch vectors and quaternions, a ring buffer for the trail, shared FX geometry; FX materials are now disposed, which was a leak).
  Rendering is skipped on opaque screens (setup, customize, calibrate, tutorial). Adaptive resolution: pixel ratio starts at min(dpr, `render.maxPixelRatio`) and steps down 0.25 while 2 s windows average over `render.slowFrameMs`. It is one-way per session.
  Vendor chunks `three` (133 KB gz) and `react` (68 KB gz) are split out so they stay cached across deploys. The phone page loads about 80 KB gz of JS. Fonts get preconnect hints.

### Online 2-player ("Play a friend")
Each player uses their own laptop (and optionally their own phone; the mouse works too). Menu → Play a friend creates a match and shows an invite link `/?vs=CODE` (QR + copy). The friend opens it, or types the code in the lobby.
- **Transport:** each laptop opens a second socket and a `'match'` room (`server/rooms.ts`: host in the display slot, guest in the phone slot, one guest seat, codes can't be joined across kinds).
  `PeerLink` is generic now (`PeerLink<Out, In>(conn, offerer)`), so the laptop↔laptop link is the same WebRTC-with-relay link as the phone. `display/net/VersusLink.ts` runs the lobby and the RTT median (4 pings/s).
- **Netcode (`engine/game.ts` net mode, `engine/net.ts`):** each laptop runs its own `Game` with its own player as side 0 (near end) and the other as `'remote'`. Only events cross the wire, rotated 180° about y (x→−x, z→−z, sides swap):
  toss, hit (the full launch state, resolved by the hitter), and verdict (host only). Times travel as ages, so no clock sync is needed: the receiver places an event at now − (age + RTT/2) and rewinds/re-simulates (ring buffer + a referee-state log).
  Your own swings are judged locally against your own ball, so internet latency never touches your timing. The opponent's hits arrive RTT/2 late, and the ball skips ahead by that much (`World.nudgeBall` eases the jump over ~70 ms).
  **The host is the referee:** the guest never calls points; it applies the host's verdict to the host's pre-point score. While the remote player could still hit, the host holds a ruling for `netGraceMs` = RTT + 150 ms so a late return isn't thrown away.
- Pausing (either side, or a phone drop) pauses both; resuming replays the rally from the serve. A dropped opponent pauses the match; when the link returns, the host re-sends `vgo` with the score, so a guest who reloaded rejoins mid-match. Hit-stop is off online (it would stall one laptop's sim).
  The opponent's paddle tilt streams at ~30 Hz (`vpq`). The far player's name/look come from `vhi`. Each player's own assist level applies to their own swings. The host picks best-of and starts and rematches.
- Tests: `tests/net.test.ts` plays whole matches between two `Game`s over a fake network at 0/40/90 ms one-way (identical results, ball views within 5 cm). It also shows the grace window keeps returns at 300 ms one-way. `tests/rooms.test.ts` covers match rooms.
- Latency allowance: your timing window grows by the measured one-way delay (`net.windowBonusScale` × RTT/2, capped at `net.windowBonusMaxMs` = 90 ms; `Game.netWindowBonusMs`, set in `versusFrame`), because the opponent's shot reaches you that much late.
- Known limits: if the host reloads, the match ends (the guest can leave from the pause card). The host decides close calls (tiny cross-browser float drift could disagree on an edge ball). Clients are trusted (fine for friends, not for strangers).

### Beach volleyball (second sport)
Pick it on the menu's SPORTS card (`store.sport`, persisted; the menu's background match switches too). Practice and Play a friend stay table tennis (picking them switches back).
- `engine/volley/physics.ts`: gravity + drag (no spin), swept net (mesh = block, top = clip), sand landing with in/out (line counts in). Solvers: `lobTo` (passes/sets to a point with a given apex,
  drag-corrected) and `driveTo` (spikes/serves: bisect the flat-branch pitch to land on target, then raise it until the net is cleared).
- `engine/volley/game.ts` `VolleyGame`: 2 v 2. Each side has a **main player** (you or the CPU), who takes the 1st touch (dig) and the 3rd (attack), and an **AI setter** who always sets.
  Same public surface as `Game` (update/swing/toss/events/score/contact…) so the runtime drives either; `hit` events carry `touch` (serve/dig/set/spike/tip).
  Controls match table tennis: timing (window = assist window × `volley.windowScale`) → quality, and early/late = cross-court/line; swing speed → spike/serve power; hand tilt → depth;
  an upward brush (path > 250°/s) = soft tip; a chopping swing on a dig = shank. Borderline timing injects net/long errors (attacks/serves) or a sprayed pass (digs). Lag-compensated like TT (ring buffer).
  Scoring: rally scoring to 21 (`volley.pointsToWin`), deciding set to 15, win by 2 (`Score.target`; `rules.ts` takes the target). The rally winner serves. Landed in on side S → S loses; out → last toucher loses.
  CPU: dig success by level and incoming speed (else a shank); it lets balls it predicts are out go. Serves/attacks go to random spots with level aim error and fault rate. All tuning in `config.volley` (dev panel).
  Deviations: the human always serves for their team (no partner serve rotation); only people block (the CPU never does), no net-touch faults; a ball the net drops on your side ends the rally.
- `display/scene/VolleyWorld.ts`: sand, sea, palms, umbrellas, spectators, 16 × 8 m court, net + antennas, four players (dig platform, overhead set, jump-and-swing attacks/serves; the main player's arm mirrors the phone between touches).
  Shared art moved to `display/scene/kit.ts` (palette, toon/outline, ghost/unghost, sky/lights, palm, character, pose animation); `World.ts` uses it too.
- Sounds: `sfx.volleyHit` (forearm thump, set pats, palm slap by power) and `sfx.sand`. The runtime picks the world from the game type (`this.game instanceof VolleyGame`).
- **Kinect-style cues and jumping:** a timing circle (`VolleyWorld.syncCue`) appears under the next ball a person must play, `volley.timingRingSec` ahead, and shrinks onto a fixed target ring exactly at the moment to swing (blue = player 1, orange = player 2, yellow = now).
  Jumping is optional and adds power: the phone's `JumpDetector` (controller/motion.ts, accelerometer incl. gravity: a takeoff push above `jump.pushMs2`, then ≥ `jump.minAirMs` of free fall; a dropped phone or an arm swing doesn't count) sends `{k:'j', t}` (the phone buzzes), and J does the same on the keyboard.
  `VolleyGame.jump(side, age)`; a spike or serve counts as jumping if the take-off was within `volley.jumpLeadMaxMs` before (or `jumpLagMaxMs` after) the swing, and its speed is multiplied by `volley.jumpBoost` (a jump serve gets the `jump-serve` call-out). Without a jump it's a normal standing hit (`hit.standing`; a one-time toast suggests jumping). Easy assist jumps automatically.
  **Blocking:** after a team's attack, its human main player stays at the net (`blocker`), lined up with the other team's attacker, and the AI teammate (or player 2 as setter in same-team) defends behind and digs; the blocker then takes the set (roles swap: digger → other player sets → digger's partner attacks). The other team's attack is tracked to its net crossing (`attackX`). A jump, or any swing, by the blocker (`tryBlock`) is judged against the crossing (assist window × `windowScale`; a late input rewinds to the crossing). Good timing: `stuffChance` stuff (straight down on their side, unplayable, point) else mostly a block touch (soft, up on our side = first touch); borderline: mostly touch or through; out of `blockReachM` or above `blockTopY` (tips): no block. `VolleyGame.blockCue` drives the ring and the "Ready to block… / BLOCK! ↑" cue. Serve receive is always the main player's.
  The HUD cue (`runtime.updateCue`, `store.cue`) says "Jump for power!" in the run-up (until you've jumped), then "Spike!" or "Serve!" at the moment; "JUMP ↑" flashes when a jump registers.
- **Same-team two-player** (Setup → 2 players → Same team, volleyball only, `settings.teamPlay`): player 2's phone is side 0's setter (`humanSetter: [true, false]`, `store.coop`). Their timing places the set along the net (early = toward the left), and borderline timing sprays it.
  Player 1 digs, serves and spikes. Split-screen first person (see below); HUD "P1 + P2". `runtime.slot(player)` maps each phone to { side, who }; `VolleyGame.swing(side, age, f, who)`.
- **Body-motion controls (Kinect-style):** the phone sends extra swing features (`controller/motion.ts` `poseOf`, at the swing peak, relative to calibration): `yaw` (heading, + = the player's right; blends the phone's back and top so upright or flat both work), `tilt` (steering-wheel, + = right edge down) and `sweep` (0..1, share of the swing's rotation about the vertical/forward axes = across the body).
  - Receive: each dig contact has `reach` (−1/+1), the side of the body the ball arrives on (the receiver stops `volley.reachOffsetM` short of it). The phone's heading must be on that side (beyond `reachSideDeg`): opposite side = shank, not moved = sloppy pass (Easy assist: only sloppy). The tilt aims the pass: within `passDeadDeg` it goes to the setter, beyond it drifts sideways (`passAimMPerDeg`). A pass off the setter's spot gives the set contact a `difficulty` (0..1): the AI setter sprays the set, a human setter's window shrinks (up to half).
  - Attack: a swing slower than `tipMaxDegPerSec` = tip, `sweep ≥ crossSweep` = cross-court, otherwise down the line; timing only nudges the aim. Mouse: no sweep (timing decides), W = tip, mouse X = body side, A/D = pass angle.
  - Hit events carry `note` (wrong-side / no-reach / wide-pass / line / cross), shown briefly as that player's call-out.
- **Split screen** (volleyball, 2 players on one laptop, versus or same team): `VolleyWorld.setSplit(viewers)` renders two first-person halves with scissored viewports (`renderTo`), P1 left, P2 right (the setter in same-team).
  Each camera sits at the player's eyes (`EYE_BACK` behind, riding the jump), looks downcourt and turns toward the ball and its own contact point. A player's own avatar is on a layer only the other camera draws; teammates are see-through. The timing rings float at the contact point facing the player's camera. HUD: `store.split`, `cue` (left half) / `cue2` (right half): "◀ Left"/"Right ▶" → "Bump!", "Set!", "Jump for power!" → "Spike!", "Ready to block…" → "BLOCK! ↑".
- Tests: `tests/volley-controls.test.ts` (pose maths, reach side, shank, wide pass → harder set, jump power, line/cross/tip); `tests/volley-block.test.ts` (blocker at the net, stuff → point, touch → our set, teammate digs when you don't block, late jump, serve receive); `tests/volley.test.ts` (solver accuracy, 21/15 targets, side-out, full CPU set with dig/set/spike, a scripted human, a mistimed swing); `tests/jump.test.ts` (jump detector, jump boost on spikes and serves, Easy auto-jump, human setter, online window bonus).

### Local two-player (two phones, one laptop)
Setup → Players: 2. The laptop opens a second pairing room (`PhoneHost('pocket-sports.room2')`, `runtime.host2`) and shows its QR; player 2's phone calibrates on the phone. Start waits for it.
Player 2 is side 1 (`controllers: ['human', 'human']`); their swings and taps go through the same lag-compensated `game.swing(1, …)`. No internet hop, so latency is just phone → laptop.
Works for both sports. Table tennis switches to a side view (`setView('side')`, nobody see-through); volleyball goes split screen, first person. HUD, banners and results say Player 1/Player 2. Each phone gets its own UI state (`publishUiState2` from side 1) and its own hit feedback.
A dropped phone pauses the match. Settings `players` is persisted.

## Phone testing over HTTPS
iOS only exposes motion sensors in a secure context, so plain `http://<lan-ip>:5173` won't do.

**Option A: Cloudflare Tunnel (recommended; also works when the phone is on cellular or campus Wi-Fi isolates devices)**
1. Install once: `winget install --id Cloudflare.cloudflared` (macOS: `brew install cloudflared`)
2. `npm run dev`, then in a second terminal `npm run tunnel`
3. Open the printed `https://<random>.trycloudflare.com` on the laptop *and* use it for phone links. Vite already allows `*.trycloudflare.com`.
   Adds roughly 20–60 ms RTT, because traffic goes through Cloudflare. Use option B to measure true LAN latency.

**Option B: mkcert on the LAN**
1. Install mkcert (`winget install FiloSottile.mkcert`), then run `mkcert -install`
2. `mkdir certs && mkcert -cert-file certs/cert.pem -key-file certs/key.pem localhost <lan-ip>`
3. Install the root CA on the phone (`mkcert -CAROOT` → `rootCA.pem`). On iOS, install the profile, then enable full trust under
   Settings → General → About → Certificate Trust Settings. Android: Settings → Security → Install certificate → CA.
4. `npm run dev` now serves HTTPS automatically when `certs/cert.pem` exists. Open `https://<lan-ip>:5173`.

The laptop QR encodes `location.origin`, so open the laptop page via the tunnel URL (not localhost) before scanning. The menu warns when it is on localhost.
Desktop testing without a phone: open `/p/CODE` in a mobile-sized tab and dispatch `DeviceOrientationEvent`s from the console. The tap on Enable motion must be a real click.

## Status / known gaps
- Mouse swings still work alongside the phone (useful for testing).
- Testing in the hidden Claude browser pane throttles rAF, and with the 0.1 s frame clamp the game then runs slower than real time. Judge timing feel on a real, visible screen.
- Deployed and smoke-tested (health, headers, compression, pairing, online lobby over P2P). Not yet verified on a real iPhone/Android, or on cellular. The WebGL fallback screen hasn't been seen in a browser. No TURN server: symmetric NATs fall back to the relay by design.
- Still primitives, not GLTF: characters, venue and props are toon-shaded Three.js primitives (design/SPEC.md has the asset list for real models).
- The repo lives in OneDrive. Consider excluding `node_modules` from sync.
