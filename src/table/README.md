# Table World: tracking (branch `table`)

A phone app: markers drawn by hand lie on a table, you walk round it with the phone, and a world is drawn
on the table. This first step is tracking only. A grid, the axes and a wire cube on the main marker stand
in for content. If tracking is right, they stay fixed to the table.

A **tracking-quality dot** sits in the top-left corner: green, yellow, orange or red (`quality.ts`,
`qualityDot.ts`). Tap it for tips on what would help:
- the light: too dark, or glare;
- a marker that is too faint, has wobbly sides, a thin outline, or an unclear filled corner;
- something else in view that looks like a marker;
- too far, or moving too fast;
- the main marker not seen yet, or a helper not placed yet.

**Calibration walk** (`calibrationWalk.ts`): the first time, or with new markers, a line at the bottom
guides one slow walk round the table. A ring is drawn on the table round the markers, in 12 sectors that
fill in green as the table is seen from each side (the camera's own sector is outlined). The line asks, in
turn, for whatever is still missing:
- a helper seen only on its own: "Show the marker with n dots together with one already found";
- a marker whose look is not learned yet: "Pass close to …";
- a helper whose place has not been settled from two views a little apart: "Look at … from another side";
- otherwise: "Walk slowly round the table, to your left / right", towards the nearest side not seen.

A new line shows only once it has been wanted for 0.6 s, so it does not flicker at a sector's edge. It
ends by itself with 11 of the 12 sectors seen and every marker done. **Finish** appears from 6 sectors
on, for a table against a wall; **Later** skips it. The map, each marker's look and the lens are then saved
(localStorage), and the next start can begin from **any** saved marker, not only the main one (its saved place
says where the origin is), and puts every saved helper on the map at once, so a helper seen alone later is
already known. Only helpers settled by the map's refinement are saved:
one placed through a single grazing view can be off by a few sides. A marker the saved calibration does
not know (new), or one forgotten for missing its saved place (moved), opens the walk again after 2 s;
it then ends after 3 sectors. A finished walk's calibration is used at once, as if loaded: the lens stops
learning.
Settings → **Calibrate again** forgets the saved calibration. The debug page has the walk too (live
camera only), as a line over the picture, and logs its state in recordings.

```bash
npm run table      # http://localhost:5173/table.html (laptop webcam; ?source=synthetic for the made-up table)
npm run phone      # https on the local network for a phone: open its "Network" address + /table.html on the phone
```
`npm run phone` uses a self-signed certificate: the phone warns once, and you accept it. Browsers only
let a page use the camera over https or on localhost.

## Debug page: `/table-debug.html`

The same tracker with everything visible. It works on a phone: the picture is on top and the controls are below it.
- **Source:** the camera, the synthetic table, or a video file (pick one, or `?source=file&video=/debug/rec-…/camera.mp4`).
  **Pause** / **Step** (<kbd>Space</kbd> / <kbd>→</kbd>). **Analyze every frame** seeks through a file at 30 fps
  and reports tracking %, the gaps, fit error, jitter of the drawn content (raw and smoothed), timings and
  the map (per frame: `__tblDebug.fileLog`). **Benchmark** replays the synthetic table at a fixed frame
  step against the truth: error, jitter, timings, and the map's error.
- **View:** grid + cube, marker outlines, the map's idea of each marker, the full search's quads, the
  **threshold view** (what the search sees as dark, <kbd>T</kbd>), and content drawn with the raw pose.
- **Map:** each marker's place, turn, weight and misses. **Reset map** (<kbd>R</kbd>), **Copy map**.
- **Tracker / Camera / Synthetic table:** every parameter, live. Stored per browser.
- **Profiler:** the card app's profiler panel, with this tracker's numbers.

### Recordings from the phone
**● Record debug** records the camera, what is on screen, and a per-frame log (`log.ndjson`: meta, then one
line per frame with every marker's corners, the poses, the fit, timings; the map whenever it changes;
`{"mark": n}` for each **Mark** press). The files are uploaded in parts every 4 s while recording, so a
dead tab loses only the last seconds. They go to `/api/rec` on the same site:
- **Deployed (Cloudflare):** the Worker `worker/index.ts` stores them in the R2 bucket `paperworld-recordings`.
  Each call needs the token. Enter it once in **Upload token** on the phone.
- **Dev server** (`npm run dev` / `npm run phone`): the same API writes into `debug/<rec>/`.
- If the upload is refused, the files are downloaded on the phone at the end instead.

Fetching them on the Mac (into `debug/<rec>/`, then replay with the printed link):
```bash
npm run rec -- list
npm run rec -- get latest
npm run rec -- rm rec-20261208-181626
```
Configure where with `.recordings.json` in the project (git-ignored): `{ "url": "https://<your site>", "token": "<token>" }`.

**One-time Cloudflare setup** (before deploying this branch, since the deploy fails without the bucket):
```bash
npx wrangler r2 bucket create paperworld-recordings
npx wrangler secret put REC_TOKEN
```
Use a long random token. Until it is set, the API answers 503 and nothing can be uploaded or read.

**Markers:** `/markers.html` shows how to draw them, with good and bad examples (`drawnMarker.ts`):
- **The outline:** a thick square outline, about an eighth of the side.
- **The filled corner:** one inner corner filled in, which shows the turn.
- **The dots:** 0 to 4 dots in the middle. No dots is the **main** marker: the origin, and its mean side is
  the world's unit, so its size on screen sets the scale content is drawn at. 1 to 4 dots are **helpers**:
  they keep the tracking going when the main marker is out of view.

Nothing has to be exact. Each marker's real shape and size is learned.

## Pipeline (src/table/)

| Stage | File | |
| --- | --- | --- |
| capture | `../capture.ts` | The camera frame as grey, at **Process size** on its long side (640 by default). Same code as the card app |
| follow | `markerDetect.ts` `follow` | For each marker seen last frame (moved on by its speed), and each mapped marker the last pose puts in view: search across its 4 outer edges for the dark-to-light step, fit lines to ~20 sub-pixel edge points per edge, intersect them. Then read it again to confirm the id |
| search | `markerDetect.ts` `detect` | Runs when nothing could be followed, and every 6th frame for new markers. Block-wise adaptive threshold → dark runs per row, joined into components → convex hull → largest quad → the same sub-pixel edges → read |
| read | `drawnMarker.ts` | Samples the inside on a 24 × 24 grid through the outline's homography, split halfway between the paper and the ink. Checks, in order: <ul><li>the outline is dark all round;</li><li>its stroke width;</li><li>exactly one inner corner is filled (the turn);</li><li>the dots, counted as separate blobs that touch nothing else.</li></ul>A marker found by the search is read only if its dots are at least ~2.4 px on screen: seen edge-on, two dots merge into one, and that would be a wrong id. A followed marker keeps its id |
| pose | `poseSolve.ts` | Robust (Huber) Gauss-Newton fit of the camera pose to the corners of **all** mapped markers in view at once, each with its own learned shape. Starts from the pose the last two frames predict and from the largest marker's outline (both of its two possible tilts). It keeps the predicted solution unless another is clearly better. A lone marker smaller than 30 px does not settle its tilt: its pose counts only if the edges below or the motion so far back it up |
| edges | `edgeModel.ts`, `poseSolve.ts` `fitPoseEdges` | Refines the pose on the **edges of every mapped marker in view**: each outline's outer edge and, when the stroke is 3 px or more, its inner edge too. Each predicted edge is searched across for the step, and the pose is fitted to the distance along that search. This keeps tracking a marker that the frame cuts, a hand partly covers, or that is too small to read, and it steadies the pose. A fit must have edges in both directions. One that only a small lone marker, or nothing, vouches for must also find 60 % of the edges it expects |
| relocate | `tableTracker.ts` `relocate` | When lost, with two or more markers mapped: the outlines the search found but could not read are each tried as each mapped marker, in every turn and both tilts. A guess must put the other mapped markers on found outlines, and then pass the edge check above |
| pick up | `markerDetect.ts` `cutCorners`, `tableTracker.ts` `pickUp` | When lost (up to 6 s) and the next marker comes into view cut by the frame's edge: the search keeps outlines that touch the border, and takes their corners in view where their straight sides meet. The phone is taken to be held at the tilt it last had, so two corners fix its height, heading and place. Each mapped marker in each turn is tried; a guess must keep the camera within walking reach of where it was (1 + 4 marker sides a second), at a similar height and tilt, and leave the marker's other corners out of view. It is refined on the map's edges, and the part of the marker in view must fit that marker's learned look closely (0.88), clearly better than any other marker or turn, and the learned looks must differ in that part: half a marker without its dots looks like the main marker, which has none. Used once two frames in a row agree. Debug page: **pick up cut markers** |
| map | `tableMap.ts` | Starts when the main marker is seen clearly enough to settle its tilt (from about 30 px on screen; the dot says "come closer" until then). The main marker is the origin and the unit. Helpers are placed by cutting their corners' rays with the table, z = 0, and averaging the readings, weighted by size and viewing angle. After 6 readings a helper takes part in the pose, or after 7 in a row that agree (at a grazing angle each weighs little). Only poses that are confirmed (two markers, or one followed for a second) or trusted place a new helper. A helper that keeps missing its mapped place (it was moved, or placed wrong) is forgotten, with its views in the refinement, and learned again; one whose clear, steep views (through a pose the other markers settle) agree with each other 6 times on another place is moved there at once. A marker read where the map has a different one (on the table, under the predicted pose) is that one misread, and is dropped Markers that will not fit together: the pose comes from the most trusted one alone, so the odd one out is judged |
| refine | `shapeLearner.ts` | Keeps up to 14 views from places some way apart: the corners of the mapped markers seen in each, and its pose. With each new one, it fits every marker's four corners, every view's pose and, once the views are spread out enough, the focal length, to all of them at once (bundle adjustment, Levenberg–Marquardt). Views that still do not fit are dropped. A soft prior that a drawn marker is roughly square (σ 5 % of its side) rules out a slight projective warp of the whole map that views from similar places cannot. The map moves at most 0.15 of a side towards each result, so a big correction is spread over a few views and nothing jumps |
| looks | `appearance.ts` | Each marker's look, learned from clear views where the pose expects it: its picture straightened to its own square, 20 × 20, averaged. A reading that does not look like the marker it reads as is a misread. A followed marker whose dots cannot be read is kept if it still looks like itself, and an unreadable outline is known by its look, if it is also where the motion expects that marker |
| coast | `tableTracker.ts` | Up to ~140 ms with nothing to fit right after steady tracking (motion blur): the pose carries on at the last frames' speed. A coasted pose is never learned from |
| table edges | `sceneEdges.ts` | Straight edges on the table that are not markers: the paper sheets, the table's own edge, tape. Every 6th frame with a pose from two markers or more, a line detector finds straight dark-to-light steps away from the markers; each is put on the table plane and merged with one already known on the same line. An edge is measured where the pose puts it on every other good frame, and trusted once found there (within 2.5 px, along most of its length) 8 times, from views at least 7° apart: an edge above the table, or placed slightly off, misses from some of them. With no marker in view, for up to 1.5 s, the trusted edges correct the pose the motion predicts, held softly to it, because one or two lines cannot fix a pose alone. They never teach the map, and they are saved with a calibration only as candidates, to be found again (sheets get moved). Debug page: **table edges**; learned edges are drawn in orange (dashed: not yet trusted) |
| texture | `texture.ts` | While the markers give the pose: small patches of the table's own texture (grain, weave, an edge) are picked around them, placed on the table plane, followed and checked from frame to frame; ones that do not move as the table does (a wall, a cable) are dropped. With no marker to fit, the pose is fitted to the patches, for up to 1.5 s |
| calibration | `calibrationWalk.ts` | The walk above. Saved: the main marker's drawn shape, every settled helper's corners and stroke, the looks, the lens. While a saved calibration is used the lens is not learned again (the saved map was fitted with it), and the main marker alone may start a fit by the looser tilt test the map starts with, so helpers the map has wrong cannot stop the start |
| smooth | `tableTracker.ts` | The drawn pose follows the fitted one fully once they differ by about 1 px on screen. Below that it closes half the gap per frame |
| focal | `focal.ts`, `shapeLearner.ts` | The lens comes from the refinement above (drawn markers are not exact squares, so it cannot come from one view). Stored per camera, as a fraction of the long side |
| quality | `quality.ts` | The dot's level comes from the last 1.5 s: share of frames tracked, fit error, how many markers, how big. The tips come from per-marker averages of contrast, straightness, stroke and filled corner, the picture's brightness and clipped share, things the search took for a marker but could not read, and how fast the view turns |

## Measurements

Headless runs of the synthetic table at 360 × 640 (= the default process size), with hand-drawn markers:
- **The markers:** each a little off square and of its own size (0.85–1.25 × the main one), a stroke of
  uneven width with slightly wavy sides, grey marker-pen ink.
- **Conditions:** uneven light, noise 4, a hand passing over.
- **Priming:** the map is learned first, by starting 25 cm from the main marker, backing away, then walking
  round once.

Error is that of the drawn pose against the truth over points on the table, in px, after one best-fit
similarity between the learned world and the true one. The learned world is the main marker's own frame
as the tracker sees it: it may sit turned by about half a degree, which no one can see. What counts is
that content stays put. Jitter is how much that error moves from one frame to the next.

| camera path | tracked | while a marker is ≥ ¾ in view | error mean / p95 / max | jitter | ms per frame | map error (sides) |
| --- | --- | --- | --- | --- | --- | --- |
| round the table at arm's length | 100 % | 100 % | 3.4 / 4.8 / 6.0 | 0.09 | (see below) | 0.07 |
| 2.5× faster, 16 ms blur | 100 % | 100 % | 4.0 / 5.6 / 6.5 | 0.13 | | 0.02 |
| far: 1.5–2 m, markers 11–18 px | 33 % | 21 % | 3.8 / 14 / 59 | 0.88 | | 0.06 |
| close → far → close | 99 % | 99 % | 3.6 / 8.6 / 75 | 0.37 | | 0.06 |
| close: 7–17 cm over the table | 53 % | 66 % | 15 / 31 / 156 | (a few jumps) | | 0.12 |

Time per frame: in the browser, replaying a phone recording, 6.6 ms mean and 12 ms p95 for the whole
pipeline (capture 2.2, track 4.2) on a laptop.

### The phone recordings

Replayed headless (the grey frames, dumped once from the debug page), with the lens learned as it goes.
Tracked = frames with a pose; none of them are calibrated beforehand, so the first sight of each helper
has to place it.

| recording | frames | tracked | what is left |
| --- | --- | --- | --- |
| rec-20261209-125252 (the walk, guide on screen) | 3117 | 94 % | 4 s at the start on a helper alone before anything is placed, the end where the phone is put down |
| rec-20261209-125553 (the walk, reopened) | 813 | 84 % | pans across bare table: 1–1.5 s each with no marker, or only one that is cut by the frame's edge |
| rec-20261209-075631 (a walk round) | 1523 | 97 % | 1.2 s right up against one marker on a plain white table: nothing else to go by |
| rec-20261208-225808 | 1057 | 97 % | blurred whip-pans with no marker in view |
| rec-20261208-225931 | 1128 | 98 % | the same |
| rec-20261208-230342 | 210 | 96 % | the first 0.3 s (the map's start) |
| rec-20261208-230401 | 302 | 93 % | the first 0.3 s, and 0.4 s of a helper alone |
| rec-20261209-172228 (carpet floor) | 2070 | 80 % | the lens: this clip fits about 1.25 of the long side best (held there: 89 %; the phone tracked 91 %), but starting from 0.8 the map refinement cannot pin it, so helper 4 is placed with the wrong lens |
| rec-20261209-172351 (carpet floor) | 2495 | 80 % | 3.8 s at the start (the phone was already tracking when it began recording: 89 %); 0.5–1.5 s pans with no marker |

**What the guided walk clips changed** (rec-20261209-125252 and -125553; the phone itself tracked 90 % and
65 %):
- **Search missed large, turned markers.** A thin outline seen turned and foreshortened fills only about a
  tenth of its bounding box, and the search dropped anything under a fifth. A 3-dot helper 110 px across
  went unfound for 4 s. Lowered to 8 %. This alone took 230401 from 64 % to 93 %: its "helper never seen
  with a placed marker" was really this.
- **Small gaps in a drawn outline** (a stroke that stops short of the next one) are bridged: dark runs up
  to 2 px apart, in a row or from two rows up, are joined. It also leaves fewer, cleaner candidates, so the
  search costs no more.
- **A marker's only view was dropped** from the map refinement's keyframes as soon as better-spread ones came
  in, so the 2-dot helper could never be settled ("Look at … from another side" for 27 s). Now a marker's
  last two views are kept, and a view close to a kept one still counts if it shows a marker that one does not.
- **A small far helper seen only as an outline** was forgotten in 0.4 s for corners 2.7 px off, leaving the
  next frames with nothing placed in view. Outline-only views now need to be 4 px or a fifth of a side off.
- **The lens kept learning after the walk** and drifted from 0.77 to 0.99 of the long side, pulling the map
  apart and reopening the walk at 101 s. Finishing the walk now uses its calibration at once, as if loaded
  (the lens stops), and **Calibrate again** forgets the learned lens too.
- **A reopened walk** (a new or moved marker) asks for 3 sectors, not 11: only that marker is new.

On 075631 the walk now finishes at 25.6 s (31.7 s before).

**Picking up cut markers** (rec-20261209-125553): 79.5 % → 83 %, the picked-up poses carrying straight on
into normal tracking. It is careful on purpose: a cut main marker shows no dots and could be any marker,
and a lone marker's other tilt fits its outline too; early versions took both wrongly (one put the camera
9 sides from where it was a third of a second before, and on the synthetic close path cut helpers were taken
for the main marker). The synthetic benchmark is unchanged by it. Of the other clips only the walk (125252) used it,
3 times. What is left in 125553: the first 0.5 s of each gap (the agreement over two frames, and corners
not yet clear), and 11.2–12.3 s, where the last pose before the gap was already wrong.

**The carpet clips** (172228, 172351; markers on small sheets on a patterned carpet, seen from standing
height):
- **The start waited 11.6 s** in 172351. The map starts from the main marker once its tilt is clear for
  10 frames in a row. Seen nearly face-on, the two possible tilts often refine to the same pose, which is
  not ambiguous at all, yet it counted as unclear; and a drawn marker never fits the square model better
  than about 1.4 px, so the clear-tilt test flickered. Now, at the start only, two tilts that refine to
  the same pose count as clear. The start drops to 3.8 s and the clip goes from 69 % to 80 %. Used while
  tracking too, the same rule cost 075631 four jumps, so it is left out there.
- **The lens** in 172228: see "Not done yet".

**Table edges** (paper sheets, the table's edge; `sceneEdges.ts`). In the walk clip the trusted edges sit
on the sheets' outlines and the table's edge. Results so far are small:
- **Used as extra edges in every pose fit,** they added suspect frames and gained nothing, so that is off
  (`tracker.sceneInFit`).
- **As a fallback with no marker in view,** 125553 averages about 1.5 points better over five starting
  lenses (+0.6 to +2.6 each). The other clips stay within ±1, and only 0–3 frames of a clip are carried this way.
- **Why it is little:** in 125553's gaps the camera looks at table it never saw with two markers in view.
- **Edges from another session** (the walk's, loaded into 125553) were mostly off: the sheets had moved.
  They now come back only as candidates.
- **Cost:** 0.2–0.7 ms a frame.
- **A fix found on the way:** frames carried by the texture or the edges counted as unbroken tracking, so a
  lone marker right after them was taken as long followed and allowed to refine the map. Now only marker
  frames count. This alone took 125553 from 83.1 % to 84.3 %, and the walk's suspect frames from 169 to 110.
- **Outline-only views** can no longer count against a marker's place, only for it.

**What these show:**
- **The map** is learned to 0.02–0.1 of a marker side, against 0.01 with the old printed, exactly square
  markers. Close up, near a single helper, its error is magnified: up to 10–25 px at 15 cm.
- **Better map accuracy** will come from views from all round at arm's length; the synthetic priming sees
  most markers small (20–35 px).
- **Far away**, drawn markers must be about 22 px across to read their dots, against 14 px for the printed
  ones. So the far path (markers 11–18 px) tracks only part of the time. Bigger markers help: 10 cm
  markers read from about 2 m.

**The walk on rec-20261209-075631** (recorded on the debug page before it had the walk, but walked all
round): the walk finishes at 31.7 s, with all four markers placed, looked at close and settled. Before
two fixes it never finished: the 2-dot helper was placed 0.3 sides and 8° off from far, grazing views and
every close view then counted as a miss (now: moved), and the 3-dot helper read as the 2-dot one put it
on the wrong side twice (now: dropped as a misread).

**Reloading with that calibration** (a new tracker part-way through the clip, as after closing the app):

| reloaded at | tracked after, saved calibration | fresh, no calibration |
| --- | --- | --- |
| 32 s | 92 % | 76 % |
| 37 s | 85 % | 44 % |
| 43 s | 77 % | 58 % |

What is left there: the 0.3 s of a clear tilt before the map starts, and the 1.2 s up against a marker.

**With a saved calibration:** one clip's calibration loaded before another clip of the same layout.

| calibrated on → played | tracked | without | suspect frames (without) |
| --- | --- | --- | --- |
| 225808 → 225931 | 96.5 % | 96.3 % | 55 (97) |
| 225931 → 225808 | 97.8 % | 97.4 % | 15 (37) |

None of the clips is a real walk round, so they cannot show the walk's main gain: 230401's helper 3 is
never seen with another marker, and only a walk that shows it with one places it. 230342 shows why only
settled helpers are saved: it put helper 1 about 2.5 sides from its real place, and loading that map made
230401 worse (57 % instead of 64 %); that helper is not settled, so it is no longer saved.

Console: `__tbl.tracker` (params, map, detector), `__tbl.prof`, `__tbl.walk`.

## Not done yet / next
- Real-phone check: jitter, rolling shutter, focus hunting, low light.
- Calibration walk: the synthetic paths never come close enough to learn the far helpers' looks, so they
  never finish it. The lens learned during the walk still wanders (0.72–0.85 of the long side); a clip with
  a ruler or a known-size marker would show which is right.
- Texture: it bridges short gaps, but whip-pans blur it as much as the markers.
- The lens, when it is far from the start value (172228). The map refinement does not pin it there: at
  any value from 0.8 to 1.28, each solve asks for about 20 % more, so taking bigger steps only made it drift
  faster (tried: 82 % → 79 %). One view of the main marker alone cannot give it either, because a drawn
  marker is not square enough (single views put it anywhere from 0.35 to 0.6). Ideas: choose the lens by
  how well the edges fit over a stretch of frames, or measure it once with a printed square.
- Table edges: learned only with two markers in view, so new ground in a pan has none; learning them from a
  single well-followed marker, or across sessions once they are found again, would reach further.
- Gyro (DeviceOrientation) to predict fast turns and bridge frames with no marker in view.
- Lens distortion (wide phone lenses bend straight edges near the frame's edge).
- Map accuracy: a better-spread choice of views for the refinement, and edge points in it, not only corners.
- Far: relocation from unread outlines should carry the far path; it does not yet with drawn markers.
- Content: the Three.js world from `src/world`, posed with the tracked camera.
