# Rect Tracker

Tracks a hand-drawn rectangle in a webcam feed in real time, with a built-in profiler.
Pure TypeScript, no OpenCV, no ML. The bundle is ~29 kB gzipped.

```bash
npm install
npm run dev        # http://localhost:5173  (camera needs localhost or HTTPS)
```

Two pages:
- `/` (index.html, src/app.ts): the app. The camera picture, the world, a bar with the title, a **?** help
  overlay and a settings overlay (camera device, resolution, capture, process width, calibrate camera,
  reset world). No overlays, profiling or recording on the frame path.
- `/debug.html` (src/main.ts): the debug page with every setting, the tracker overlays, the profiler, the
  debug recorder, the synthetic scene and video files. Everything below is about this page.

Both run the same camera → tracker → world path (src/pipeline.ts).

### Cloudflare (the default way to serve it)
It is all static files, so Cloudflare serves them as they are (Workers with static assets; `wrangler.jsonc`
points it at `dist/`, no Worker code). Connect the GitHub repository in the Cloudflare dashboard (Workers &
Pages → Create → Import a repository) with:
- Build command: `npm run build`
- Deploy command: `npx wrangler deploy`

Node comes from `.node-version` (22). The response headers (the camera for the site only, a content
security policy, assets cached for good) are in `public/_headers`. It is served over HTTPS, so the camera
works; `/debug` and `/world` reach the other pages. Cloudflare features that inject scripts (Web Analytics'
automatic beacon, Rocket Loader) would be blocked by the content security policy: leave them off, or add
their hosts to it.

### Docker (optional)
```bash
docker build -t paper-world .
docker run --rm -p 8080:8080 paper-world    # http://localhost:8080, /debug.html, /world.html
```
A two-stage build (Node builds, unprivileged nginx serves `dist/` on port 8080; config in `docker/nginx.conf`):
hashed assets cached for a year, pages revalidated, gzip, a `/healthz` for health checks, and headers that
allow the camera for the site itself only. Browsers only give a page the camera on `localhost` or over
HTTPS, so anywhere else put a TLS-terminating proxy in front of it. The debug page's recorder saves to the
dev server only (no saving from the container).

`?source=synthetic` opens the synthetic test scene instead of the camera.
`?source=file` plays `test-media/recording.mov`; `&video=/test-media/recording2.mov` plays the second clip (or any URL, or pick a file in the UI).
The test clips (~70 MB) are not in git and not in builds: put them in `test-media/` (served by the dev server only).

### Testing on recordings
Choose **Video file** and press **Analyze every frame**. It seeks through the clip at 30 fps, so every
frame is processed regardless of speed. It reports tracking / coasting / searching %, losses, detection-assist
snaps, jitter (max corner acceleration, px) and timings. In the console, `__rt.fileLog` has per-frame state,
inliers, edges and the reason a fit was rejected (`why`). `__rt.analyzeFile(30, from, to)` analyzes a
section, and `__rt.showFrame(t)` processes one frame.

## Pipeline (per camera frame, driven by `requestVideoFrameCallback`)

| Stage | File | Notes |
| --- | --- | --- |
| capture | `capture.ts` | 3 strategies to compare: GPU canvas + readback (default: on 1080p camera input 2.8 ms vs 7.1 ms for the CPU canvas), CPU canvas, `VideoFrame` Y-plane (no colour conversion). The colour frame read here is reused for the paper colour |
| pyramid | `tracker.ts` | 2×2 box downsample for coarse tracking and detection |
| track | `edgeTracker.ts` | **Main tracker.** Model = homography (4 corners). Searches along edge normals for a *dark ridge* (pen stroke: lighter on both sides) at two widths (sharp and motion-blurred), then a robust Gauss-Newton fit (Tukey IRLS) with a weak motion prior. Coarse → fine → refine; later stages anchor on the coarse result. When two opposite lines vanish in motion blur, the **endpoints** of the two sharp lines pin the corners along them. Occluded parts drop out as outliers, and corners never need to be visible. **Paper border**: 16 extra samples per edge search for the paper's step edge (learned polarity) and enter the same fit, since the paper lies in the same plane as the drawn rectangle. |
| paper-learn | `edgeTracker.ts` | Every 300 ms, from fits where all 4 drawn edges are well supported: walk outward from each drawn line over uniform paper to where the brightness leaves the paper level, map the exits into model space and fit a robust line per edge. Edges that are off-image, covered or not clean are left out, and are forgotten after 4 misses |
| validate | `tracker.ts` | Convex, no slivers, size and motion continuity. A fit supported by only two *parallel* edges is accepted (edges perpendicular to the motion blur away) |
| assist | `tracker.ts` | When the edge fit degrades (inliers < 85% or rejected), detection runs too, and a detected quad agreeing with the prediction replaces the fit if its own refit is clearly better supported |
| template | `template.ts` | 32×32 rectified appearance, slowly adapted from excellent fits; NCC used for re-acquisition and drift detection |
| detect | `detect.ts` | Runs only when not tracking. Adaptive threshold → close → (a) ink components → hull → max-area quad; (b) enclosed **holes** (the rectangle's interior, unaffected by fingers touching the outside) → photometric check (line darker than *similar* paper on both sides, which rejects monitors and window frames) |
| acquire | `tracker.ts` | Strict quad stable for 4 frames → new model. After a loss: relaxed quads matching the template; for 2 s they must also be near the last good pose, so a different rectangle can't steal the lock during a brief occlusion. Corner identity is kept |

State machine: `searching → tracking ⇄ coasting → searching`. Coasting covers ~0.6 s of full occlusion
using constant-velocity prediction.

## 3D content: the world that folds out of the card

When a rectangle is tracked, a small 3D world unfolds out of it: a slab of landscape (a log cabin, campfire,
storehouse on stilts, pines and rocks) lowers like a drawbridge from the rectangle's bottom edge, held by
chains from a frame of iron bars that rises out of the drawn rectangle's lines. It folds back when tracking is lost. The sun is fixed in the room
(the camera's frame), so tilting the card moves the shadows; sunrise and sunset are deep orange with a golden hour and a pink afterglow; the **time** slider in the toolbar sets the time
of day, and **cycle** runs a day in 90 s (night has moonlight, a lit window and the campfire). Smoke from
the chimney and the campfire rises against real gravity, so it bends when the card is tilted, and flows
around the paper, the ground and the buildings rather than through them. Trees and grass bend under gravity
(a quick tilt makes them sway and settle), and the **wind** slider adds a gusty breeze that bends them, carries
the smoke and leans the campfire flame. The **clouds** slider sets the cloud cover, from a few small clouds to a closed overcast; the **rain** slider
how rainy those clouds are, from white and dry to dark and pouring. Rain falls from them along real gravity, slants
with the wind and splashes on the ground and roofs; a closed dark deck turns the light overcast.

```bash
npm run world      # work on the world on its own: http://localhost:5173/world.html
```

| Layer | Where | Role |
| --- | --- | --- |
| world | `src/world/` | The scene itself. Depends only on `three`; knows nothing about tracking. See [src/world/README.md](src/world/README.md) |
| AR bridge | `src/ar/` | `poseTracker.ts` fits the camera pose to the four tracked corners each frame (same pinhole model as the tracker, `focalFrac`), steadily: see below. `pose.ts` (homography decomposition) only measures the aspect and seeds the fit. `arLayer.ts` draws the world in a transparent WebGL canvas over the stage |
| host | `src/content.ts` | `ContentHost`, called once per frame from `main.ts`. Lazy-loads the AR layer and Three.js, so the tracker bundle stays small |

- The rectangle's aspect ratio is averaged over the first ~0.7 s of unfolding (while the world is still a
  paper-coloured flap), then held until the world has folded away, so nothing at the edges pops in and out.
- The paper's on-screen colour is sampled inside the rectangle (`paperColor.ts`); the world starts out in
  exactly that colour and fades into its own as it folds out.
- **Pose.** Decomposing the homography each frame does not reproduce the tracked corners (the base slid
  2–13 px off them) and its tilt jitters and flips, which swings everything standing out of the card.
  `PoseTracker` instead runs Gauss-Newton on rotation, translation and a small width stretch so the model
  rectangle lands on the corners; it continues from the previous pose (no flips), pulls the rotation towards
  the previous one with a weight that fades for real rotations (steady when still, little lag when moving),
  and holds the rotation on frames whose corners fit no rectangle of this shape. On `recording2.mov` the
  bridge's front edge jitters half as much (median 4.2 → 1.9 px, p95 21 → 13) and the base sits on the
  corners (p95 error 12.7 → 3.6 px); on the harder `recording.mov` the worst jump drops from ~6000 px to ~280.
  Solutions that put the card behind the camera, absurdly far away, or facing away, are rejected.
- **Focal length.** Cameras differ a lot (a laptop webcam is near the old fixed 0.85 × width, an iPhone used
  as a webcam measured 1.18), and a wrong value makes the world lean wrongly and the pose fit break down at
  strong tilts. `focal.ts` learns it from the tracked rectangle (its edges must be perpendicular in 3D; the
  median over many tilted views) and stores it per camera in localStorage. It needs ~25 clearly tilted
  views; tilt the card around a bit at the start of a session with a new camera.
  Measure with `(await import('/src/ar/poseEval.ts')).comparePoses(__rt.fileLog, 640, 427)` after
  `__rt.analyzeFile()`. Tune via `__rt.content['layer'].poseTracker.params`.
- Shaders are compiled when the layer loads, so the first unfold doesn't stall.
- Cost: about 0.6 ms per frame on the main thread (`content` stage in the profiler).
- `__rt.content.world` in the console is the live world (`scrub(0.5)`, `setOpen(false)`, ...).
- `ContentTarget.homography` and `homographyToCssMatrix3d` still work for pinning flat DOM content.

## Debug recordings

**● Record debug** in the toolbar records a session; **■ Stop recording** saves it to `debug/rec-<time>/` in the
project (through the dev server; elsewhere the files download instead). Press <kbd>M</kbd> while recording to
mark a moment that looks wrong.

| File | |
| --- | --- |
| `camera.mp4` / `.webm` | The raw camera stream. Replay it through the tracker with `?source=file&video=/debug/rec-…/camera.mp4` |
| `view.mp4` / `.webm` | What was on screen: the processed frame, the tracking overlay and the 3D world (not mirrored) |
| `log.json` | `meta` (settings, tracker and pose parameters, camera) and one entry per processed frame: tracker state and raw corners, the smoothed corners and homography that drove the 3D, both pose estimates (decomposition and fitted), the pose solver's decisions, aspect, fold progress, paper colour, time of day, timings, and `mark` where M was pressed |

## Profiler

- Right-hand panel (press `P`). Shows per-stage mean/p95/max, a stacked per-frame timeline against the camera frame budget,
  processed vs source fps, dropped frames, and capture→result latency.
- **Copy report** puts a Markdown table on the clipboard.
- **DevTools marks** emits `performance.measure()` for each stage, so they appear in the DevTools Performance panel.
- **Benchmark 30 s** (synthetic source) replays the scene at a fixed frame step and reports tracking %,
  error vs ground truth, wrong-lock frames, corner-label flips and timings. Use it as a regression test when tuning.

## Tuning knobs

- `tracker.params`: `coastMs`, `reacquireMs`, `strictGateMs`, `initFrames`, `assistBelow`, `allowOpposite`, `minCompactness`, `minCornerDeg`, `priorWeight`, `focalFrac` / `aspectTol` (re-acquisition only)
- `tracker.edges`: `thrFrac`, `minThr` (ridge response threshold), `multiScale`, `usePaper`, `paperWeight` (0.7), `paperBackupOnly` (off)
- `detector.params`: threshold window/offset, strict angle tolerance, minimum size
- `edges.ridgeHalf` is set automatically from the measured stroke width

## Results on the recordings
| Clip | Tracking after first lock | Notes |
| --- | --- | --- |
| `recording2.mov` (23 s, shaking, rotating) | **100%** | no coasting or re-acquisitions; independent detection agrees within 11 px on every compared frame |
| `recording.mov` (54 s, walking around, flips, small and distant) | 80.2% (91.6% incl. coasting) | see limits below |
| `recording3.mov` (30 s, from the 3dsim project) | 99.8% | 2 frames coasting |

### Paper border: gain and cost (A/B with `tracker.edges.usePaper`)
| | ink only | ink + paper border |
| --- | --- | --- |
| recording 1, tracking after first lock (30 fps, 640 px) | 71.7% (+15.1% coasting) | **80.2%** (+11.4% coasting) |
| recording 1, same at 480 px / at 15 fps | 67.2% / 48.8% | **69.0% / 54.7%** |
| recording 1, frames contradicting independent detection | 3 | 3 |
| recording 2 | 100% | 100% |
| synthetic suite (normal / extreme / forced loss / 5 fps) | 97.0 / 96.1 / 92.7 / 91.5%, 0 wrong | 97.0 / 96.3 / 92.6 / 91.5%, 0 wrong |
| `track` stage, recording 1 / 2 (ms per frame) | 0.70 / 0.94 | 0.85 / 1.32 |
| `paper-learn` (0.16 ms per call, every 300 ms) | – | 0.02–0.05 ms per frame |
| whole pipeline, recording 1 (ms per frame) | 13.1 | 11.2 (less time searching → less detection) |

Using the paper only for edges whose drawn line has vanished (`paperBackupOnly`) was worse
(57% at 30 fps / 640 px), so the paper samples take part in every fit, weighted at 0.7.

### Ideas tried from the 3dsim tracker (removed)
`recording3.mov` is the test clip from that project (30 s, paper held close); the tracker gets 99.8% on it.
Two ideas from that tracker were prototyped and removed because neither improved the real recordings:

| | recording 1 | recording 2 | recording 3 | synthetic forced loss | synthetic extreme | cost |
| --- | --- | --- | --- | --- | --- | --- |
| current tracker | 80.2% | 100% | 99.8% | 92.4% | 96.3%, 0 wrong | – |
| per-edge RANSAC line check before the fit | 67.7% | 100% | 99.8% | 92.9% | 96.3%, 5 wrong-lock frames | +0.2 ms/frame |
| re-acquisition from the paper silhouette | 78.7% | 100% | 99.9% | 96.3% | 96.3%, 0 wrong | +0.16 ms/frame while lost |

- The line check rejects wobbly and motion-blurred strokes that the robust fit handles.
- Silhouette recovery helped only in the synthetic full-occlusion test; it needed a jump guard to avoid wrong jumps.

### Display lag
- The browser composites the `<video>` element on its own, so the live video ran ahead of the overlay
  by the processing time (often a full frame). **sync view** (on by default) hides the video and
  draws the exact processed frame into a canvas under the overlay, so they can't drift apart. It
  costs about 0.16 ms per frame; the whole picture is delayed by the processing time instead.
- The One Euro smoothing on the drawn corners lagged about 11 px while the paper moved (up to 45 px)
  on recording 1. It now runs in processing px with beta 0.3: about 3 px lag (max 18 px). Jitter
  when still is 0.74 px, against 0.49 px before and 0.99 px unsmoothed. The tracker output itself
  isn't smoothed and doesn't lag.

## Known limits (from the real recordings)
- Heavy motion blur across a line (shaking the paper) erases that line; the paper border and the
  line endpoints cover most of it, the rest coasts.
- Small, distant paper with thin lines tracks less reliably at 640 px processing.
