Project "Coverage" (fal x e2vc hackathon, submit Sun 29 Nov 09:00). One product photo + a brief -> a
multi-shot ad. Every shot is rendered from ONE metric 3D scene with exact camera paths, then finished once.

Pipeline as built so far:
- Set: a room photo ("plate", attached, 1200x627) -> microsoft/moge-3 -> mesh. We level the floor to y=0,
  cull edge-on triangles, simplify 1.42M -> 150k tris, photo-textured, unlit. Rendered from the photo
  camera it matches the photo within 0.6 px.
- Subject: product photo -> fal-ai/sam-3/3d-objects (splat + GLB), or fal-ai/hunyuan-3d/v3.1/pro/image-to-3d.
  Not run yet; the product photo has not arrived.
- Raw render: three.js, all shots in ONE 1280x720 24 fps H.264 mp4 with hard cuts, <= 15 s.
- Finish: minimax/h3-max/3d-to-video, one call, video_url = raw render,
  reference_image_urls = [product photo, plate], prompt = what the proxies represent.
- Sound: mirelo-ai/sfx2.0/video-to-video on the finished clip.

Questions. Please answer each one in 2-4 lines, numbered, with a clear pick where I ask for one.

1. Holes. The set is single-view geometry, so when the camera moves off the photo viewpoint there are
   holes behind furniture and plants (shown as a flat dark colour), plus thin gaps along silhouettes. We
   clamp cameras to +-30 deg yaw / +-15 deg pitch of the photo direction. How does h3-max/3d-to-video treat
   such holes in the source video: does it fill them plausibly from the reference plate, or reproduce dark
   blobs? Should the hole colour be something specific (mid grey, average room colour, magenta)? Is it worth
   filling them before the finish, e.g. nano-banana "same room, furniture removed" clean plate -> second MoGe
   mesh layered behind the first?

2. Raw render look. Does 3d-to-video work better from a photo-textured proxy like ours, or from a clean
   grey-box previs? Do contact shadows and rough lighting in the raw render help or get in the way?

3. Raw render spec. Is 1280x720, 24 fps, H.264 the right input? Any requirement on how hard cuts must look
   for the model to count them as shots, a minimum shot length, or a minimum clip length?

4. Subject model. With one product photo and the finish repainting appearance from references anyway, which
   matters more in the proxy: accurate silhouette/geometry or good texture? Pick a default between SAM-3,
   Hunyuan 3D v3.1 Pro and Trellis 2. If the photo is cluttered, is "nano-banana cut-out on white -> Hunyuan"
   better than SAM-3's own segmentation?

5. References. Best order and count for reference_image_urls here? Our plate contains other furniture: will
   that confuse which object is the product? Would a third reference (product from behind, generated) help
   when shots orbit to the unseen side?

6. First test. For the first 5 s orbit test, is 480P representative of what 768P will do with camera
   adherence and identity, or should the test already be 768P?

7. Priorities. About 20 hours left, one developer. Still to build: shot compiler + frustum gizmos,
   deterministic mp4 export, subject placement, director LLM, hero render. What would you cut or simplify
   first, and what must not be cut for the two claims (exact camera control, cross-shot consistency)?
