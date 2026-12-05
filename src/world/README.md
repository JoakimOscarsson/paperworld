# World

The 3D scene that unfolds out of the tracked card. It is independent of the tracker:

```bash
npm run world      # opens http://localhost:5173/world.html — the sandbox, no camera needed
```

The sandbox shows a virtual paper card with orbit controls, an open/fold toggle (<kbd>Space</kbd>), a
progress scrubber, an aspect slider, time of day (with a running day-night cycle), tilt and roll of the card,
an optional hand-held wobble, a top-down map of the villager (his walkable grid, route, goal, needs and
activity scores; click it to send him somewhere), a camera that follows him, and markers for where his hands touch
things and where limbs were pushed out of something. It runs exactly the same world code
as the AR view, so what looks right there looks right on the card.

## Rules

- `src/world/` imports only `three` (and `three/addons/...`) and its own files. `npm run typecheck`
  (also part of `npm run build`) fails otherwise (`scripts/check-world-imports.mjs`).
- The world brings its own lights and needs `setupRenderer(renderer)` (shadows, colour space, tone mapping).
- Never toggle `castShadow` (or add/remove lights) at runtime: it recompiles every shader, a stall of over a
  second. Fade intensities instead.
- Keep to the palette in `terrain.ts` (`PALETTE`) and the props' share of it in `scenery.ts`; textures add
  grain, colours come from materials.

## Contract (`types.ts`)

**Card space**: origin at the centre of the drawn rectangle, +X right, +Y up the rectangle, +Z out of the
paper towards the viewer. 1 unit = the rectangle's height; it spans x ∈ [−aspect/2, aspect/2], y ∈ [−0.5, 0.5].
"Up" and "right" are as the rectangle was first acquired (corner 0 = top-left).

| Member | |
| --- | --- |
| `root` | Group the host places at the card pose |
| `setAspect(a)` | Rectangle width / height; the world lays itself out to fit |
| `setOpen(bool)` | Unfold / fold back; the world animates itself |
| `update(dt)` | Advance animations (seconds) |
| `progress` | 0 = folded flat into the card, 1 = fully open |
| `scrub(p \| null)` | Pin the fold progress (sandbox) |
| `setOrientation(q)` | Rotation from the real world (y up, z towards the viewer) into card space; the AR host passes the inverse of the card's pose rotation every frame (camera assumed level). The world smooths it |
| `setPaperColor(rgb)` | The paper's on-screen colour (sRGB 0..1). While folded the world is drawn in exactly this colour (`paper.ts`), so it seems to fold out of the paper |
| `setWind(s)` / `windStrength` | Wind 0..1: a real-world breeze (gusts, slowly wandering direction) that bends the trees and grass, carries the smoke and leans the flame |
| `setClouds(c)` / `cloudCover` | Cloud cover 0..1: from a few small clouds, growing, until they close into an overcast deck |
| `setRain(a)` / `rainAmount` | How rainy the clouds are 0..1: from white and dry to dark and raining hard; rain falls from the clouds along real gravity, slanted by the wind, and stops on the ground, roofs and frame (no clouds, no rain). A closed dark deck makes it overcast |
| `setTimeOfDay(h)` / `timeOfDay` | Hours 0..24: sun or moon position and the light |

## Files

| File | |
| --- | --- |
| `index.ts` | `createWorld()`: lights (shadows fall only on the world itself; an invisible plane lets the paper block light from behind), the drawbridge, prop placement and the open/close timing |
| `bridge.ts` | `Drawbridge`: plank deck hinged on the rectangle's bottom edge; the drawn rectangle's lines become a frame of iron bars (`frame`, on the paper exactly over the line, ink-dark so at the start of the unfold it *is* the line, then rising out of it) and two chains (instanced links) hang from rings on its top bar. `apply(progress)` drives the fold and the hills rising |
| `terrain.ts` | The landscape: analytic height field, path, colours, landmarks (`SITES`), and `Land`, which builds the slab's terrain mesh and hatched soil sides. `View` picks which window of the landscape the slab shows |
| `sky.ts` | `Sky` (also the gravity source: `up` is real-world up in card space, smoothed; anything that should respond to gravity reads it): the sun's arc is fixed in the real world (rises left 6:00, high and in front at noon, sets right 18:00) and turned into card space with the orientation, so tilting the card moves the shadows. One shadow-casting light is the sun by day and the moon by night; hemisphere light and colours follow the time; `night` drives the window glow and fire | By day two cheap stand-ins for global illumination fill the shadows: a light bouncing up from the sunlit ground (eaves, walls under overhangs, undersides of crowns) and a soft ambient fill, both scaled by how high the sun is, so they fade out at dusk and are gone at night (midday shadows: darkest 5 % of pixels 18 → 35). Colours follow a ramp by the sun's elevation: deep orange sunrise and sunset, a golden hour, a pink-violet afterglow, blue night; plus a global colour grade (`grade`, applied in every material's last step by `paper.ts`) for the time of day's overall cast. A closed, dark cloud deck makes it overcast (dimmer sun and bounce, greyer sky, a flatter grade).
| `clouds.ts` | `CloudLayer`: one cloud layer fixed to the world (a set height above the slab, tilting with the card), drifting across the layer with the wind. Two controls: the **cover** (`setClouds`) brings clouds in one after another, grows them and flattens them from puffy cumulus, and above 0.6 an overcast deck of big flat puffs on a regular grid fades in under them so full cover is one closed grey sky (each cloud anywhere in its own cell of a coarse grid, so they never line up yet full cover really closes; a cloud carried off downwind comes back in from upwind at a new random place across the wind, while faded out); the **rain** (`setRain`) sets what they are like, from white and thin to slate grey, dense and opaque. Each cloud is a cluster of soft, overlapping puffs lit as one body by the actual sun or moon and the sky light, with the time of day's grade, dimmed at night. Nothing pops: clouds fade in at their own cover threshold and towards the layer's edges (it overhangs the ground on every side, behind the paper too, by ~30 % of its size and at least `REACH` = 0.38 — further than rain drifts on a full wind while it falls — so clouds come and go out near or past the frame), max visibility change 0.05 per frame. Their shadows are computed on the surfaces (`cloudShadow.ts`) |
| `cloudShadow.ts` | `CloudShadows`: cloud shade without the shadow map. Every standard material follows the ray towards the sun (or moon) up to each cloud's layer and reads a soft oval of density there (sized to the cloud, × its visibility and density); that dims the direct light (sun and ground bounce), not the sky light. So the shade has soft edges, rainy clouds shade deeper than white ones, and a fading cloud's shade fades where it lies instead of a hard shadow shrinking in mid-world. Up to 20 clouds; on a sunny day with scattered white clouds ~20 % of the ground is in noticeable shade, up to 60 % darker |
| `rain.ts` | `Rain`: every visible cloud rains its own share, scaled by how rainy the clouds are: a lone dark cloud is a local shower under it, a full dark deck rain everywhere (clouds 0.2/rain 1 ≈ 160 drops, 1/0.45 ≈ 400, 1/1 ≈ 1300). Drops start on a puff's underside relative to real gravity, but only those predicted (fall time × the wind there) to land on the ground or just past its edge, so a cloud arriving from upwind first rains onto the world's edge, never its middle (at full wind, from every direction, the first drops land within 0.06 of the upwind edge); fall along real gravity at terminal speed carried by the wind field; are drawn as streaks; and stop on anything solid (`solids.ts`) with a tiny splash. With the card tilted, rain that misses the slab vanishes once lower than its lowest corner. ≈ 1.1 ms per frame (world update) in the heaviest downpour |
| `smoke.ts` | `Smoke`: particles from the chimney and campfire (`userData.smokeFrom`). Buoyancy along real-world up (`Sky.up`, card space, from the orientation), fading as the puff cools, plus drag and turbulence; older puffs keep their momentum, so tilting the card bends the plume. It flows around solids (`solids.ts`) instead of through them. One `THREE.Points` draw, ~120 puffs, < 0.1 ms per frame |
| `solids.ts` | `WorldSolids`: what floating or falling things must not pass through: the frame's bars (capsules), the slab (terrain from the drawn height grid, sides, underside) and buildings with a `userData.solid` outline (walls + gable roof). The paper itself is not solid: smoke and light pass it. `collide` pushes a point out the shortest way and removes velocity into the surface, so things slide along it. Trees are left porous |
| `sway.ts` | `Sway`: trees (birches have their own, livelier settings) and grass bend in their vertex shader (tip most, base not at all; shadows too). Every plant has its own damped spring on the CPU (frequency from its height plus random variation, its own damping and stiffness), driven by gravity's sideways pull and the wind *at that plant*; the bend reaches the shader as a per-instance attribute. Neighbours meet a gust at different moments and answer at their own pace (pairwise correlation of tree motion: median −0.07, was 1.0 with one shared spring). ~500 springs ≈ 0.1 ms per frame |
| `wind.ts` | `Wind`: the breeze in the real-world frame (turned into card space with the orientation, like the sun and gravity), as a field: gust fronts travel downwind across the scene with some sideways eddies, so plants and smoke puffs each feel the wind at their own place and moment |
| `character.ts` | `Character`: the villager. A small utility AI picks what he does: needs grow over time (chores → chop wood, roaming → stroll in the meadow, warmth → sit by the fire; warmth grows faster in wind, rain and at night), night sends him home through the door, rain sends him running for the nearest dry spot (under the eaves of the cabin or storehouse, under a big tree). Every 0.5 s each activity is scored; he switches only when another beats the current one by a margin, and stands up / puts the axe down before walking off. Each activity: walk to its spot along a route from `nav.ts`, steering at a point a little ahead that must be in clear line of sight (pure pursuit: limited turn rate, slowing for sharp turns, so corners become curves; a step never takes him from walkable ground onto blocked), turn to face it, pose for it. Going home: hand on the handle, push the cabin door open (it is a separate hinged leaf, swinging into a dark entry behind a real doorway), walk in, fading into the dark and cut off by a clip plane a little behind the door (one plane always set on his materials, parked far away when unused, so no shader recompiles), the door swings shut. Coming out: the door opens, he steps out of the dark, turns round, pulls it shut by the handle and goes on. Sitting by the fire: he stands in front of the log with his back to it, then sits: hips back over the seat while the knees bend and the chest comes forward, hands on the knees, settling upright; getting up: chest forward over the feet first, push off the knees, then up (1.4 s / 1.5 s). The axe lives stuck in the chopping block and is in his hands while he chops (the stroke is aimed so the head lands on the block's top). `goTo(x, z)` sends him somewhere (debug) |
| `body.ts` | `Body`: his stand-in body, capsules on a skeleton of joint positions, posed procedurally every frame (no animation clips): feet planted on the terrain that step when they are too far from where they should be (walking alternates them every half stride with a lead, turning on the spot and shifting stance make small steps, so feet never slide); pelvis at hip height, dropped so both legs reach their feet, bobbing with the steps, into a seat or a crouch; torso leaning with speed; legs and arms by two-bone IK to the ankles and hand targets (knees forward, elbows back); pose changes blend through springs; planted feet lie on the ground from heel to toe. Then the limbs are kept out of solid things (`bodySolids.ts`): hands, forearms, elbows and knees that went into something are pushed out and the limb re-solved around them (a hand reaching into a wall ends on its surface with the elbow bent to suit). `reach(from, dir)` probes where a hand would come to rest on a surface: the behaviours use it to put a hand back on the log while sitting down and getting up, to crouch and touch the ground (or a rock) in the meadow, and on a tree's trunk when sheltering under it. `HEIGHT` 0.078 card units (about 30 px in the AR view) |
| (balance) | Step 3 of the villager. The signal is real-world up in slab space (`env.up`, from the smoothed card orientation): only tilt of the ground counts (turning the card with the ground level changes nothing, moving it up and down is not in it), shaking is ignored for now. His body axis (`Body.upright`) follows gravity through an under-damped spring: when the ground tips he first tips with it, then sways back to vertical, overshooting a little; on steady tilt he stands vertical (leaning uphill relative to the ground), head levelled, arms hanging along gravity. While his axis is off vertical his weight is off his feet (`imbalance`): it pushes him downhill in a stumbling shuffle, his feet step towards where the weight is going (quicker, more eager steps), and his arms fly out. By tilt: from 5° a wider stance and slower walking (70 % at 10°); from 14° crouching with the uphill hand down on the ground (probed along gravity) and the downhill arm out, chopping stops, nothing new is started; from 20° he stops walking and holds on; from 21–27° down on the uphill knee. Seated by the fire he stays seated. The sandbox's tilt and roll sliders drive it; the villager map shows the tilt, a downhill arrow and how far off balance he is |
| `bodySolids.ts` | `BodySolids`: what is solid for his body, as signed distance functions in slab space: the ground he stands on, props' `userData.blocks` (footprints extruded up: the cabin's walls with the doorway open, the woodpile, the log, the chopping block, the fire's stones, the storehouse and its posts and steps), trees as upright cylinders as wide as trunk and low branches are at his height, rocks as ellipsoids. `push` moves a ball out of anything it is in; `ray` sphere-traces where a ball moving along a ray first touches something. Only shapes near him are checked. Villager ≈ 0.02 ms per frame in all |
| `nav.ts` | `NavGrid`: where he can walk. A 0.01 grid over the slab: blocked under buildings, tree trunks (and the low branches of conifers), rocks, near the edges and on slopes over 45° (footprints from props' `userData.footprint`); otherwise a cost per distance, more on slopes, less on the footpath. Trees block whatever of trunk and crown is lower than his head, measured from their geometry (a spruce's low branches reach far out, a pine is bare up there). His feet stand on raised tops too (`userData.surfaces`: the cabin's footing, the step stone). Routes: A* over the grid, then string pulling (straight shortcuts at any angle when in clear line of sight and no more costly than the grid route), so no grid zig-zags: a 60-cell staircase becomes ~3 legs. ≈ 1 ms per route (130×96 grid) |
| `textures.ts` | Procedural tileable detail textures (wood, bark, shingle, stone, soil, grass), light grey so materials set the hue |
| `scenery.ts` | Log cabin, storehouse on stilts, campfire (flickering point light), woodpile; `Scatter` for instanced trees, rocks and grass tufts. The woods mix spruces in six shape variants (tier count, bare-trunk height, raggedness, a crooked axis, spire tops, sparse branches), a few Scots pines and birches at the meadow's edge; every tree also gets its own slight lean and shade of green |
| `build.ts` | `Builder` merges a prop's primitives per material (one draw call per material), plus small helpers and a seeded PRNG |
| `paper.ts` | `PaperTint`: patches every material to blend its final colour towards the paper's |
| `anim.ts` | Easing helpers and `segment()` for choreographing sub-steps within the 0..1 progress |
| `sandbox/main.ts` | The standalone page (`world.html`) |

Choreography over progress 0 → 1: at 0 the bridge is a flat flap lying just inside the drawn line, drawn in
the paper's colour, so nothing appears to spawn. Over 0–0.3 it gains its thickness, the frame of bars rises out
of the drawn lines and the chains grow out of it, and the paper tint fades out by 0.22. The bridge lowers 0–0.42 (accelerating, then caught by the chains with a
small rebound), the hills rise out of the flat slab 0.38–0.62, the cabin and other props pop in from 0.56 and
the trees grow from the cabin outwards. Opening takes 2.4 s, folding back 0.8 s.

The slab fills the rectangle inside its drawn line (`INSET` top and bottom, `SIDE_INSET` at the sides). It is
rebuilt when its width changes by a 0.02 step (about 6 ms); a wider card shows more of the landscape at the
sides rather than stretching it. Hosts should settle the aspect while the world is still folded and then hold
it (the AR layer does), since a relayout hides or shows things at the edges.

**Landscape and views.** Everything is placed in landscape coordinates (origin at the cabin, +z towards the
viewer). `HUT_VIEW` in `terrain.ts` is the close-up on the cabin; another `View` (centre + zoom) shows a
different part of the same landscape. Props whose footprint does not fit on the slab are hidden.

To add a prop: write a factory in `scenery.ts` returning `{ object, tick? }` with its base at y = 0 (front
facing +z), add a landmark to `SITES` (and a flat in `FLATS` if it needs level ground), then add it to `placed`
in `index.ts` with a footprint radius and `appearAt`. A prop's `tick` gets `{ night, up, wind }` in the bridge
surface's space for reacting to light, gravity and wind (the campfire's flame leans with them). Cabin and
campfire carry `userData.smokeFrom`; buildings carry `userData.solid` so smoke flows around them. Props the
villager should walk around carry `userData.footprint` (circles and boxes in their own coordinates), and
places he uses `userData.spots` (the cabin's door and eaves, the fire's seat, the chopping block).
