# Camera frustums and timeline

## 3D view
- One frustum per shot at its START pose (solid) and END pose (outline), colour from a fixed per-index palette, numbered label (1, 2, 3...). Near plane at 0.15 m, far drawn at the target distance so the tip touches what the camera looks at.
- Camera path: polyline from `sampleShot` at 24 fps per shot, same colour; cuts shown as a gap with a small scissors icon; continuous transitions shown joined.
- Target handle: small sphere per key; line from frustum to target.
- Locked shots: padlock badge, dashed outline when the Producer proposes a change it is not allowed to make.
- Producer activity: frustums it is editing pulse; new shots fade in as the stream arrives.

## Interaction
- Click frustum: select shot (timeline highlights). Double click: look through it.
- Drag frustum body: move position (TransformControls translate). Drag target sphere: re-aim. Scroll while selected: change fov (shown as lens mm). R + drag: roll.
- Each drag is a `frustum_drag` event -> command -> shot.intent = null, shot.locked = true.
- Click on the scene (not a frustum) with Alt: create a ClickPoint (raycast against set mesh and subject), show a pin, open a small input "what about this point?" -> `click` event.
- Ctrl+Z / Ctrl+Shift+Z: undo/redo (Producer turns undo as one step).

## Timeline strip
- Blocks per shot, width = duration, label = name + framing + move. Drag right edge to retime (snaps to 1/24 s, readout in s and frames). Drag block to reorder. Click the gap between blocks to toggle cut/continuous. Total vs 15 s shown; over-length turns red.
- Playhead scrubs `sampleDoc`; the main view can follow the playhead ("Program" view) or stay free ("Set" view).
- Validation issues appear as red/yellow ticks on blocks with the message on hover.

## Output
- `toTake(doc)` -> the take format for the Spark exporter (absolute times, `cutFrom` at hard cuts). Rendering stays in the existing Spark exporter.
- `sampleAllFrames(doc)` is the per-frame camera list if the exporter prefers explicit frames.
