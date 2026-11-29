<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="frontend/assets/brand/logo-dark.png">
  <img src="frontend/assets/brand/logo-light.png" width="96" alt="ZeroShot logo">
</picture>

# ZeroShot

**You are the director. The agent is the producer.**

One product photo and a brief in, a multi-shot ad out, with the camera exactly where you put it.

fal x e2vc hackathon, Istanbul, November 2026

[Architecture](backend/docs/ARCHITECTURE.md) · [Call log](backend/calls.jsonl)

<a href="frontend/assets/video/billboard_demo.mp4?raw=true"><img src="frontend/assets/video/billboard_demo.webp" width="800" alt="ZeroShot demo film: wide on a cork board, then in to a close-up of a sticker sheet"></a>

Made with ZeroShot. [Download the film with sound](frontend/assets/video/billboard_demo.mp4?raw=true)

</div>

Video models don't follow a camera path, and they redraw the product at every cut. So we build a 3D room
first, in metres. You put the product, the cameras and the lights in it. The agent plans the shots from your
brief and runs the fal models. Every shot is rendered from that one room, which is why they match.

```
📝 brief -> 🏠 room -> 📦 product -> 🎥 shots -> 👁 preview (free) -> ✨ final video + 🔊 sound
```

<p align="center"><img src="frontend/assets/architecture_visual.jpeg" width="800" alt="The scene page: a generated office as a Gaussian splat, the sticker sheet placed on the bulletin board by words, and the three planned cameras with their paths"></p>

<p align="center"><em>One 3D room holds everything: the product, placed by saying "place the sticker sheet on the bulletin board", and every camera of the ad.</em></p>

## Pipeline

Every fal endpoint the app calls, in order, and why we picked it.

### 1. Room

There are two ways to build it. The 360 room is the default:

- [`fal-ai/flux-lora`](https://fal.ai/models/fal-ai/flux-lora/api) with a 360 LoRA turns the prompt into a panorama. One image covers the whole sphere, and we needed LoRA support to get that projection.
- [`fal-ai/seedvr/upscale/image/seamless`](https://fal.ai/models/fal-ai/seedvr/upscale/image/seamless/api) upscales it 2x. Seamless mode keeps the left and right edges matching, so the room has no seam.
- [`microsoft/moge-3`](https://fal.ai/models/microsoft/moge-3/api) gives depth for six views cut from the panorama, which we turn into a Gaussian splat. Its depth is in metres, so product size and camera moves are real numbers.

The stage view is sharper but only covers the front:

- [`google/nano-banana-2.1`](https://fal.ai/models/google/nano-banana-2.1/api) makes one wide still of the room.
- [`microsoft/moge-3`](https://fal.ai/models/microsoft/moge-3/api) gives the depth of that still in metres: the floor, the scale and the spot where the product will stand.
- [`minimax/h3-max/camera-controls`](https://fal.ai/models/minimax/h3-max/camera-controls/api) films a 10 s sweep of that still along our camera path, to see what the still couldn't. It came back within 10 cm and 2.4 degrees (median) of the path we sent.
- [`fal-ai/vggt-1b`](https://fal.ai/models/fal-ai/vggt-1b/api) recovers cameras and depth from the sweep. That tells us where the video model really went and gives us the geometry behind what the still saw. We fuse it into the splat locally, with no training step.

### 2. Product

- [`fal-ai/birefnet/v2`](https://fal.ai/models/fal-ai/birefnet/v2/api) cuts the product out of the photo, because image-to-3D wants one object on white. Takes about 1.5 s.
- [`fal-ai/hyper3d/rodin/v2.5`](https://fal.ai/models/fal-ai/hyper3d/rodin/v2.5/api) turns the cut-out into a PBR mesh. `texture_delight` strips the photo's lighting, so our lights work on it. $0.40 a model.
- [`google/nano-banana-2.1/edit`](https://fal.ai/models/google/nano-banana-2.1/edit/api) is used instead for a flat printed product, like the sticker sheet in the film. Image-to-3D repaints the print and garbles small text. So we find the sheet in the photo and flatten it ourselves, this model turns that into a clean, sharp 4K scan with every letter kept (one call, about 46 s), and the print goes on a flat card. The files are in [`backend/products/e2vc-sticker-sheet`](backend/products/e2vc-sticker-sheet).

### 3. Placing the product by words

- [`openrouter/router/openai/v1/chat/completions`](https://fal.ai/models/openrouter/router/openai/v1/chat/completions/api) (Claude Sonnet 5) reads "put it on the desk" and returns a noun to find and a relation. It gives JSON schema output and runs on the same key, queue, cache and log as everything else.
- [`fal-ai/sam-3/image`](https://fal.ai/models/fal-ai/sam-3/image/api) finds that noun in your current view. Open vocabulary, about 3 s and $0.005 a call. We raycast the mask into the room and drop the product there.

### 4. Shots

- [`openrouter/router/openai/v1/chat/completions`](https://fal.ai/models/openrouter/router/openai/v1/chat/completions/api) (Claude Sonnet 5) again, this time turning the brief into a shot list. It answers in fixed words (framing, move, seconds, cut or move) and never in coordinates. Our code turns the words into cameras, so the same plan always gives the same cameras. About a cent a plan. Gemini 3.8 Flash is the fallback if Sonnet fails.

### 5. Furniture you can move (optional)

- [`openrouter/router/vision`](https://fal.ai/models/openrouter/router/vision/api) (Gemini 3.8 Flash) checks the object names and marks fixtures. The detector called a sideboard a table, and it's cheaper to fix names before paying for 3D.
- [`fal-ai/sam-3/3d-objects`](https://fal.ai/models/fal-ai/sam-3/3d-objects/api) rebuilds each piece as a full 3D splat. It takes our masks and metric point map and returns the pose, so pieces go back where they stood, now with a back side.
- [`fal-ai/bria/eraser`](https://fal.ai/models/fal-ai/bria/eraser/api) removes the furniture from the room image to fill the holes it leaves. It only touches the mask, so the patch behind a moved sofa matches the wall around it.

### 6. Final video

- [`openrouter/router/openai/v1/chat/completions`](https://fal.ai/models/openrouter/router/openai/v1/chat/completions/api) (Claude Sonnet 5) lists the room's main objects from the room prompt. If you split the room into furniture, we use that checked list and skip this call.
- [`fal-ai/sam-3/image`](https://fal.ai/models/fal-ai/sam-3/image/api) finds those objects in colour stills of the preview, and we cut them out onto white as references. A room frame used as a reference gets copied as the opening view. Objects on white carry the look without a viewpoint.
- [`minimax/h3-max/3d-to-video`](https://fal.ai/models/minimax/h3-max/3d-to-video/api) turns our grey preview render into the final video. Camera and timing come from the render, the look from the references. One call per take, joined locally, because a single call landed cuts 8 to 14 frames late.

### 7. Sound

- [`mirelo-ai/sfx2.0/video-to-video`](https://fal.ai/models/mirelo-ai/sfx2.0/video-to-video/api) makes the sound from the joined video itself. Takes about 8 s, $0.01 per second of video.

### Outside the main path

Lights, moving furniture and the preview video run in the browser and cost nothing. Finding the furniture is
not fal: Grounding DINO and SAM 2 on a local GPU.

With your own room photo instead of a prompt (CLI only), [`microsoft/moge-3`](https://fal.ai/models/microsoft/moge-3/api) lifts the photo to a mesh, then
[`fal-ai/bria/eraser`](https://fal.ai/models/fal-ai/bria/eraser/api) and [`fal-ai/flux-2-pro/outpaint`](https://fal.ai/models/fal-ai/flux-2-pro/outpaint/api) make a clean, wider plate for the walls and floor behind
the furniture.

Tried, then dropped:

- [`fal-ai/hunyuan-3d/v3.1/pro/image-to-3d`](https://fal.ai/models/fal-ai/hunyuan-3d/v3.1/pro/image-to-3d/api) was run once for the product mesh before we settled on Rodin.
- [`fal-ai/flux-pro/v1/fill`](https://fal.ai/models/fal-ai/flux-pro/v1/fill/api) filled the room's holes by render, inpaint, lift back to 3D (14-30% empty down to 0.4%). It cost $0.40 and 9 minutes per scene for a preview, so it went.
- [`fal-ai/sam-3/video-rle`](https://fal.ai/models/fal-ai/sam-3/video-rle/api) was meant to give per-object masks on the preview video. It found objects in 112 of 360 frames.

## Numbers

- A cut at frame 72 in our render lands on frame 72 in the final video.
- 191 fal calls logged in [`calls.jsonl`](backend/calls.jsonl). Responses are cached by input hash, and `DEMO=1` replays the cache without spending.
- One scene, room to final video, costs about $8 to $10.

## Run

```bash
cd backend && npm install
cp .env.example .env          # add FAL_KEY, it stays on the server
cd ../frontend && npm install
npm run dev                   # http://localhost:5173
```

More in [backend/README.md](backend/README.md), [SCENE.md](backend/docs/SCENE.md), [LIGHTING.md](backend/docs/LIGHTING.md) and [local-gpu/README.md](backend/local-gpu/README.md).

## Authors

Batuhan Arda Bekar, Can Sarı, Hüseyin Can Gülkan
