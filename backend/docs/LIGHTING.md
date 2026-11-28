# Movable lights (28 Nov)

The user places lights in the room on the scene page: lamps (shine all round), spots (a cone you aim) and a sun
(parallel light). Each one can be dragged, lifted, coloured, dimmed and switched off, and the room's own light has
a dimmer. The lights change the live view, the grey preview video and what the finish model is told and shown.

    npm run web      # http://localhost:5173/scene.html?scene=pano-living  ->  "Light" in the bar above the view

Nothing here calls fal. With no lights and the room light at 100% every page behaves exactly as before.

## Using it

- **Light** (top bar) opens the panel. "+ Lamp / + Spot / + Sun" adds a light near the product; "Looks" are
  one-click setups (Evening lamp, Spotlight, Low sun, Neon, As captured).
- In the room: drag a light to slide it, Shift-drag to lift it. The small ring under it slides it too. The large
  ring is where a spot or the sun points; drag it to aim.
- Panel: room light 0 to 150%, shadow softness, and per light: name, on / off, colour (picker or swatches),
  brightness 0 to 400%, height, beam width (spot), shadows on / off. "show" unticked = the room as captured.
- Up to 6 lights. Saved on every change to `scenes/<name>/lights.json`.
- Links and checks: `&lights=open`, `&look=<name of a look>`, `&nosave=1`, `&shot=<url>&wait=<ms>` (posts a frame),
  `&lightonly=1` (the light by itself), `&proxy=1` (the mesh the lights shine on), `&lights=off` (as captured).
- The objects page has the same button: http://localhost:5173/objects.html?scene=pano-living

## The file: `scenes/<name>/lights.json` (`shared/lights.ts`)

    { "version": 1, "room": 0.2, "softness": 0.3,
      "lights": [ { "id", "name", "kind": "lamp" | "spot" | "sun", "on", "color": "#rrggbb", "intensity",
                    "position": [x,y,z], "target": [x,y,z], "coneDeg", "shadows" } ] }

`room`: the room's own light, 1 = as captured. `intensity` 1 = as much light again as the room's own, on a surface
that faces the light from 2 m (lamp, spot; it falls off with distance squared) or at any distance (sun).
A sun starts at its bulb: only what lies between the bulb and the target casts shadows, so keep the bulb inside
the room, in front of a window.

## How each stage uses the lights

| Stage | File | What |
|---|---|---|
| Live view | `web/lighting.ts` | A splat has no surfaces, so a plain white mesh of the room plus the product is lit with real shadow maps into an off-screen picture; the normal view is multiplied by `room + that picture`; handles and camera markers are drawn afterwards, undimmed |
| The room mesh | `web/roomProxy.ts` | Stage scene: `set.glb`. 360 scene: `set.glb` only covers the view ahead, so the mesh is built in the browser from `scene.ply`: nearest Gaussian in each of 768 x 384 directions from the capture point, cut where the distance jumps, floor fitted as one smooth surface |
| Objects page | `web/objects.ts` | The same `lights.json`. The lights shine on the room WITHOUT its furniture (mesh from the filled background splat) plus one shell per object, made from that object's splat as seen from the capture point and hung in the object's group: a moved object takes its shading and its shadow with it |
| The rig | `web/lightRig.ts` | lights.json -> three.js PointLight / SpotLight / DirectionalLight with shadows; shared by the live view and the studio |
| Grey preview video | `web/studio.ts` | The same rig, in WHITE, lights the grey-box render: cast shadows of the room and the product, falloff. The room's own flat light follows the dimmer but never drops below 35%. In a 360 scene with lights on, the whole-room mesh replaces `set.glb` (otherwise most of the frame is an empty hole and a shadow has nothing to fall on). `?lights=0` renders without, `?room=full` / `?room=set` forces the mesh |
| Preview name | `web/shotsApi.ts` | The lighting is part of the render's hash, so changing a light asks for a new preview; a scene without lights keeps its old name |
| Finish prompt | `shared/lights.ts` `lightWords` | "Match the room's light..." becomes "Match the room's materials... Lighting: ..." with each light in words: brightness, colour name, kind, height, distance from the product, the room dimmer. No left / right, no camera words |
| Finish room picture | `web/lighting.ts` -> `POST /api/lights/ref` -> `scenes/<name>/lights/<view>.png` | The room reference (a panorama side view, or the still) multiplied by the light on the room mesh seen from that picture's own camera, never darker than 28% of the original. Used only if it was rendered with the current lighting (`lights/refs.json`), else the plain picture |

Why white light in the grey video and colour only in words and picture: fal Agent advice
(`inputs/agent/16-movable-lights.md`): a tinted proxy can bleed into the product's colours, very dark areas give
the model less to follow, and references are what the model takes appearance from.

## Measured (RTX 4060 Laptop)

- Live view, 360 scene (2.0M Gaussians, room mesh of 768 x 384 cells, two lights with shadows, headless Chrome at
  1500 x 860): 79 frames a second as captured, 79 with the two lights standing still, 50 while one light moves
  every frame. Shadow maps are redrawn only when a light or the product moves.
- Building the 360 room mesh from the 102 MB `scene.ply`: about 1 to 2 s on page load.
- The fused 360 floor is not flat: its median height rises from 3 cm under the capture point to 13 cm at
  2.5 to 4 m, with a step where the look-down view meets the side views. Left as it is, that step casts a long
  shadow under any low lamp, hence the fitted floor.
- Grey preview, 10 s, with lights: 11 s to render for the 360 scene (6 s without), 7 s for the stage scene.
- Objects page, both test scenes: a sideboard moved 1.1 m and a sofa moved 1.7 m are lit where they now stand and
  cast their shadow from there (checked on screenshots).
- Dragging checked with real mouse input in headless Chrome: slide, Shift-lift and aim change the document; the
  view only orbits when the drag starts on empty space.

## Not measured yet

- **Whether the finish model follows the lighting.** Nothing has been sent to `minimax/h3-max/3d-to-video` with
  lights. The first test should be the existing 10 s, three-take plan of pano-living (unlit result already in
  `renders/pano-living/finish/`) with the Spotlight look, at 480P.
- The fal Agent expects the relit picture to steer the light most, the words to confirm it, and the grey video
  to carry shadow direction; all of that is its judgment, not a result.

## Known limits

- Light is multiplied onto a room that already has its own baked light and shadows: those stay.
- The room mesh is a shell seen from the capture point. Furniture has no back, so a light placed behind a sofa
  shines through where the back would be, and the cut edges around furniture let a little light through.
- Colour is multiplied: a red light on a blue sofa goes dark, as it would, but there is no glow in the air,
  no reflections and no bounce light.
- A lamp very close to a surface burns out in the grey video (the live view rolls off, the studio does not).
- Objects page: on the 360 test scene a patch of the sofa right beside the capture point comes out blocky under a
  lamp close to it (cell-sized light and dark squares). Not found yet: it is not holes in the shell, not the
  shell's roughness and not the background showing through.
- Moved furniture is still not in the grey video or the final video: the studio does not read `objects.json`.
