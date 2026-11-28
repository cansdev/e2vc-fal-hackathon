// The preview video in COLOUR: every frame of the shot plan rendered from the room's Gaussian splat (what the
// scene page shows: walls, paintings, floor) with the product's own textured model, through the exact shot
// cameras, 1280x720, 24 fps, H.264. The grey-box preview (web/studio.ts) only has set.glb, which in a 360 room
// covers the panorama's front view alone, so cameras looking anywhere else saw nothing but grey.
// Runs in the scene page itself, on its renderer: the live view pauses while it renders.
import { ArrayBufferTarget, Muxer } from "mp4-muxer";
import * as THREE from "three";
import { sampleFrame } from "../backend/shared/compile";
import type { ShotList } from "../backend/shared/scene";

export interface ColourRenderHost {
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  /** Splat sorting runs in a worker; a frame is captured once the sort for its camera has finished. */
  sorting: () => boolean;
  /** Pause the live view and hide every helper (camera paths, rings, pins); returns how to undo it.
   *  grey: also draw the product plain light grey (the finish model reads it as "the product goes here"). */
  takeOver: (grey: boolean) => () => void;
  /** Draw one frame through `cam` (the scene page: with the user's lights, web/lighting.ts). Default: plain. */
  draw?: (cam: THREE.PerspectiveCamera) => void;
}

/** colour: the splat as it is. grey: the same frame made greyscale and softened, so the splat's colour noise
 *  (smears, blotches) is gone but every wall, painting and piece of furniture is still there as a grey shape. */
export type PreviewLook = "colour" | "grey";

const W = 1280, H = 720;
const nextFrame = () => new Promise<void>((r) => requestAnimationFrame(() => r()));

export async function renderColour(host: ColourRenderHost, list: ShotList, onProgress: (frame: number, total: number) => void, look: PreviewLook = "colour", still?: { frames: number[]; take: (frame: number, jpeg: string) => void }): Promise<Blob> {
  const { renderer, scene } = host;
  const draw = (cam: THREE.PerspectiveCamera) => (host.draw ? host.draw(cam) : renderer.render(scene, cam));
  const FPS = list.fps, total = Math.round(list.totalS * FPS);
  const base = { width: W, height: H, bitrate: 12_000_000, framerate: FPS };
  let config: VideoEncoderConfig | undefined;
  for (const codec of ["avc1.640028", "avc1.4d0028", "avc1.42001f"]) {
    if ((await VideoEncoder.isConfigSupported({ codec, ...base })).supported) { config = { codec, ...base }; break; }
  }
  if (!config) throw new Error("this browser has no H.264 video encoder");
  const muxer = new Muxer({ target: new ArrayBufferTarget(), video: { codec: "avc", width: W, height: H, frameRate: FPS }, fastStart: "in-memory" });
  let failure: unknown;
  const encoder = new VideoEncoder({ output: (chunk, meta) => muxer.addVideoChunk(chunk, meta), error: (e) => (failure = e) });
  encoder.configure(config);

  const restore = host.takeOver(look === "grey");
  // Grey: each frame goes through a 2D canvas with a greyscale + soften filter before it is encoded.
  const flat = Object.assign(document.createElement("canvas"), { width: W, height: H });
  const fx = flat.getContext("2d")!;
  fx.filter = "grayscale(1) blur(1.2px) contrast(0.9) brightness(1.02)";
  const size = renderer.getSize(new THREE.Vector2()), ratio = renderer.getPixelRatio();
  renderer.setPixelRatio(1);
  renderer.setSize(W, H, false);
  const cam = new THREE.PerspectiveCamera(50, W / H, 0.02, 200);
  try {
    for (let f = 0; f < total; f++) {
      const c = sampleFrame(list, f);
      cam.position.set(...c.position);
      cam.up.set(0, 1, 0);
      cam.lookAt(...c.target);
      cam.fov = c.fovY;
      cam.updateProjectionMatrix();
      // Render, let the splat sort for this camera finish (a cut is a big jump), render again and keep that.
      draw(cam);
      for (let k = 0; k < (c.firstFrameOfShot ? 30 : 8) && (host.sorting() || k < 1); k++) { await nextFrame(); draw(cam); }
      draw(cam);
      // A true-colour still of this frame, before it is made grey (for pictures of the room's objects).
      // Drawn without the user's lights: the pictures are for the objects' own colours.
      if (still?.frames.includes(f)) { renderer.render(scene, cam); still.take(f, renderer.domElement.toDataURL("image/jpeg", 0.92)); draw(cam); }
      let source: CanvasImageSource = renderer.domElement;
      if (look === "grey") { fx.clearRect(0, 0, W, H); fx.drawImage(renderer.domElement, 0, 0, W, H); source = flat; }
      const vf = new VideoFrame(source, { timestamp: Math.round((f * 1e6) / FPS), duration: Math.round(1e6 / FPS) });
      encoder.encode(vf, { keyFrame: c.firstFrameOfShot || f % FPS === 0 }); // a keyframe on every cut keeps cuts clean
      vf.close();
      while (encoder.encodeQueueSize > 2) await new Promise((r) => setTimeout(r, 1));
      if (failure) throw failure;
      if (f % 6 === 0) onProgress(f + 1, total);
    }
    await encoder.flush();
    if (failure) throw failure;
    muxer.finalize();
    onProgress(total, total);
    return new Blob([muxer.target.buffer], { type: "video/mp4" });
  } finally {
    renderer.setPixelRatio(ratio);
    renderer.setSize(size.x, size.y, false);
    restore();
  }
}
