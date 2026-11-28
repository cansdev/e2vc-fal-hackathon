// server/sceneCapture.ts: text prompt -> the footage a scene splat is trained from. Runs ONCE per scene, at
// the very start; nothing the user edits later (cameras, lights, product) calls it again.
//   1. prompt -> one wide still of the room                    (google/nano-banana-2.1)
//   2. metric depth of the still: floor, scale, product spot   (microsoft/moge-3)
//   3. an orbit video of that still along OUR camera path, one pose per frame, scene frozen
//                                                              (minimax/h3-max/camera-controls)
//   4. check: recover the cameras from the video and compare them with the path we asked for
//                                                              (fal-ai/vggt-1b)
// The capture path is a coverage sweep of the whole range the user may later move in, not a shot.
// Output: scenes/<name>/capture/{still.png, capture.mp4, poses.json, frames.png, report.json}
import { NodeIO } from "@gltf-transform/core";
import { ALL_EXTENSIONS } from "@gltf-transform/extensions";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Vec3 } from "../shared/scene.js";
import { run } from "./fal.js";
import { moge } from "./pipeline.js";
import { ffmpeg, probe } from "./postprocess/ffmpeg.js";
import { fetchAsset, fitFloor } from "./set.js";

export interface SceneCaptureInput {
  name: string;                 // scenes/<name>/
  prompt: string;               // the user's scene description
  seed?: number;
  spotUv?: [number, number];    // where the product will stand, as a pixel of the still (v down); default centre, 3/4 down
  arcDeg?: number;              // sweep to +-this many degrees around the product spot; default 30
  liftDeg?: number;             // extra elevation at the middle of the sweep; default 8
  durationS?: number;           // default 10 (max 15 per clip)
  resolution?: "480P" | "768P" | "1080P"; // default 768P
}

// What makes a generated room usable for capture (fal Agent): open floor, things against the walls, even
// light, nothing reflective, a wide lens, texture for the reconstruction to lock onto.
const STYLE =
  " Wide-angle eye-level interior photograph, 24mm lens, sharp focus throughout. The centre of the floor is completely empty; all furniture stands against the walls." +
  " Soft, even daylight, no harsh shadows, no strong reflections. Matte, visibly textured floor and walls. No glass tables, no mirrors, no people, no text.";

type M3 = number[];
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = (a: Vec3): Vec3 => { const l = Math.hypot(a[0], a[1], a[2]); return [a[0] / l, a[1] / l, a[2] / l]; };
const mv = (m: M3, v: Vec3): Vec3 => [m[0] * v[0] + m[1] * v[1] + m[2] * v[2], m[3] * v[0] + m[4] * v[1] + m[5] * v[2], m[6] * v[0] + m[7] * v[1] + m[8] * v[2]];
const mm = (a: M3, b: M3): M3 => { const o = new Array<number>(9); for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) o[r * 3 + c] = a[r * 3] * b[c] + a[r * 3 + 1] * b[3 + c] + a[r * 3 + 2] * b[6 + c]; return o; };
const tr = (m: M3): M3 => [m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], m[8]];
const rot = (axis: Vec3, rad: number): M3 => {
  const [x, y, z] = axis, c = Math.cos(rad), s = Math.sin(rad), C = 1 - c;
  return [c + x * x * C, x * y * C - z * s, x * z * C + y * s, y * x * C + z * s, c + y * y * C, y * z * C - x * s, z * x * C - y * s, z * y * C + x * s, c + z * z * C];
};
const round = (x: number, d = 3) => Number(x.toFixed(d));
const deg = (r: number) => (r * 180) / Math.PI, rad = (d: number) => (d * Math.PI) / 180;
const angleBetween = (a: M3, b: M3) => { const r = mm(tr(a), b); return deg(Math.acos(Math.min(1, Math.max(-1, (r[0] + r[4] + r[8] - 1) / 2)))); };

export type Stage = (stage: string, message: string) => void;

/** Runs the capture and also returns what the splat builder needs. */
export async function captureScene(i: SceneCaptureInput, stage: Stage = () => {}) {
  const dir = join("scenes", i.name, "capture");
  mkdirSync(dir, { recursive: true });
  const fps = 24, duration = i.durationS ?? 10, arc = i.arcDeg ?? 30, lift = i.liftDeg ?? 8;

  // 1. The still.
  stage("still", "Generating the room image from your prompt");
  const still = await run<{ images: { url: string; width?: number; height?: number }[] }>("scene_still", "google/nano-banana-2.1", {
    prompt: i.prompt.trim() + STYLE, aspect_ratio: "16:9", resolution: "1K", output_format: "png", num_images: 1, seed: i.seed ?? 1,
  });
  const stillUrl = still.data.images[0].url;
  copyFileSync(await fetchAsset(stillUrl, ".png"), join(dir, "still.png"));

  // 2. Metric depth in the still's own camera frame (camera at the origin, looking -Z, Y up).
  stage("depth", "Measuring the room: depth, floor and scale");
  const depth = await moge({ image_url: stillUrl, export_ply: false });
  const prim = (await new NodeIO().registerExtensions(ALL_EXTENSIONS).read(await fetchAsset(depth.data.model_mesh!.url, ".glb"))).getRoot().listMeshes()[0].listPrimitives()[0];
  const pos = prim.getAttribute("POSITION")!.getArray() as Float32Array;
  const [w, h] = prim.getMaterial()!.getBaseColorTexture()!.getSize()!;
  const floor = fitFloor(pos);
  const zs: number[] = [];
  for (let k = 2; k < pos.length; k += 3 * 23) zs.push(-pos[k]);
  zs.sort((a, b) => a - b);
  const nearest = zs[Math.floor(zs.length * 0.02)];
  const fyN = 0.5 / Math.tan(rad(depth.data.fov_y) / 2), fxN = fyN / (w / h);
  const uv = i.spotUv ?? [0.5, 0.75];
  const ray: Vec3 = [(uv[0] - 0.5) / fxN, -(uv[1] - 0.5) / fyN, -1];
  const tHit = -floor.d / dot(floor.n, ray);
  if (!(tHit > 0)) throw new Error(`spotUv ${uv} does not look at the floor of the generated still`);
  const spot: Vec3 = [ray[0] * tHit, ray[1] * tHit, ray[2] * tHit];

  // 3. Coverage sweep: the still's camera turned rigidly about the product spot. Azimuth about the floor
  //    normal 0 -> -arc -> 0 -> +arc -> 0, with the camera lifted most in the middle. Pose 0 is the still's own
  //    camera (identity), as the model requires. Blender camera axes = ours (looks down -Z, Y up).
  const N = Math.round(duration * fps);
  const toSpot: Vec3 = [-spot[0], -spot[1], -spot[2]];
  const liftAxis = unit(cross(toSpot, floor.n));
  const c2w: number[][][] = [], requested: { R: M3; t: Vec3 }[] = [];
  for (let k = 0; k < N; k++) {
    const u = k / (N - 1);
    const R = mm(rot(floor.n, rad(-arc * Math.sin(2 * Math.PI * u))), rot(liftAxis, rad(lift * Math.sin(Math.PI * u) ** 2)));
    const Rp = mv(R, spot), t: Vec3 = [spot[0] - Rp[0], spot[1] - Rp[1], spot[2] - Rp[2]];
    requested.push({ R, t });
    c2w.push([[R[0], R[1], R[2], t[0]], [R[3], R[4], R[5], t[1]], [R[6], R[7], R[8], t[2]], [0, 0, 0, 1]].map((row) => row.map((x) => round(x, 6))));
  }
  stage("video", "Filming the room along the capture path");
  const travel = Math.max(...requested.map((p) => Math.hypot(...p.t)));
  const video = await run<{ video: { url: string } }>("scene_capture", "minimax/h3-max/camera-controls", {
    image_url: stillUrl, camera_poses: { convention: "blender", c2w }, camera_poses_scale: round(1 / nearest, 6),
    duration, resolution: i.resolution ?? "768P", prompt_expansion_mode: "disabled", seed: i.seed ?? 1,
  });
  const videoFile = join(dir, "capture.mp4");
  copyFileSync(await fetchAsset(video.data.video.url, ".mp4"), videoFile);
  const info = await probe(videoFile);
  await ffmpeg(["-i", videoFile, "-vf", `select='not(mod(n,${Math.max(1, Math.round(info.frames / 12))}))',scale=320:-2,tile=6x2`, "-frames:v", "1", "-update", "1", join(dir, "frames.png")]);

  // 4. Did the model follow the path? Recover the cameras and compare, relative to the still's camera.
  stage("cameras", "Recovering the cameras and depth of every sampled frame");
  const STEP = 6;
  const rec = await run<{ num_frames: number; extrinsics: number[][][]; intrinsics: number[][][]; depth_maps: { url: string }[]; depth_range: [number, number] }>("scene_check", "fal-ai/vggt-1b", {
    image_urls: [stillUrl], video_url: video.data.video.url, frame_sampling_rate: STEP,
    export_prediction_data: false, export_depth_maps: true, export_point_cloud: false,
  });
  // VGGT: camera-from-world, OpenCV axes (y down, z forward). Ours: camera-to-world, y up, looking -Z.
  const flip = (m: M3): M3 => [m[0], -m[1], -m[2], -m[3], m[4], m[5], -m[6], m[7], m[8]]; // S m S, S = diag(1,-1,-1)
  const E = rec.data.extrinsics.map((e) => ({ R: [e[0][0], e[0][1], e[0][2], e[1][0], e[1][1], e[1][2], e[2][0], e[2][1], e[2][2]] as M3, t: [e[0][3], e[1][3], e[2][3]] as Vec3 }));
  const rel = E.map((e) => {
    // pose of camera k in camera 0's frame: X0 = R0 Rk^T (Xk - tk) + t0
    const R = mm(E[0].R, tr(e.R)), c = mv(R, [-e.t[0], -e.t[1], -e.t[2]]);
    return { R: flip(R), t: [c[0] + E[0].t[0], -(c[1] + E[0].t[1]), -(c[2] + E[0].t[2])] as Vec3 };
  });
  // Frame k of VGGT's list (after the still) is video frame min((k-1)*STEP, last); poses span the clip evenly.
  const pairs = rel.slice(1).map((r, k) => {
    const frame = Math.min(k * STEP, info.frames - 1);
    return { frame, got: r, want: requested[Math.round((frame / (info.frames - 1)) * (N - 1))] };
  });
  const scale = pairs.reduce((s, p) => s + dot(p.got.t, p.want.t), 0) / Math.max(1e-12, pairs.reduce((s, p) => s + dot(p.got.t, p.got.t), 0));
  const errs = pairs.map((p) => ({
    frame: p.frame,
    posCm: Math.hypot(p.got.t[0] * scale - p.want.t[0], p.got.t[1] * scale - p.want.t[1], p.got.t[2] * scale - p.want.t[2]) * 100,
    rotDeg: angleBetween(p.got.R, p.want.R),
    wantYawDeg: deg(Math.atan2(p.want.R[2], p.want.R[8])), gotYawDeg: deg(Math.atan2(p.got.R[2], p.got.R[8])),
  }));
  const med = (a: number[]) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];

  writeFileSync(join(dir, "poses.json"), JSON.stringify({ convention: "blender", fps, fovY: depth.data.fov_y, aspect: w / h, metresPerUnit: nearest, c2w }, null, 1));
  const report = {
    name: i.name, prompt: i.prompt,
    still: { url: stillUrl, size: `${w}x${h}`, fovX: depth.data.fov_x, fovY: depth.data.fov_y },
    floor: { cameraHeightM: round(floor.d, 2), pitchDownDeg: round(deg(Math.asin(floor.n[2])), 1), inlierShare: round(floor.inliers / floor.candidates, 2) },
    productSpot: { uv, distanceM: round(Math.hypot(...spot), 2) },
    nearestContentM: round(nearest, 2),
    path: { frames: N, arcDeg: arc, liftDeg: lift, maxCameraTravelM: round(travel, 2) },
    video: { url: video.data.video.url, file: videoFile, frames: info.frames, fps: info.fps, size: `${info.width}x${info.height}`, seconds: round(video.seconds, 0) },
    cameraCheck: {
      framesCompared: errs.length, fittedScale: round(scale, 4),
      positionErrorCm: { median: round(med(errs.map((e) => e.posCm)), 1), max: round(Math.max(...errs.map((e) => e.posCm)), 1) },
      rotationErrorDeg: { median: round(med(errs.map((e) => e.rotDeg)), 2), max: round(Math.max(...errs.map((e) => e.rotDeg)), 2) },
      yawRangeDeg: { wanted: [round(Math.min(...errs.map((e) => e.wantYawDeg)), 1), round(Math.max(...errs.map((e) => e.wantYawDeg)), 1)], recovered: [round(Math.min(...errs.map((e) => e.gotYawDeg)), 1), round(Math.max(...errs.map((e) => e.gotYawDeg)), 1)] },
    },
    requests: { still: still.requestId, depth: depth.requestId, video: video.requestId, check: rec.requestId },
    files: dir,
  };
  writeFileSync(join(dir, "report.json"), JSON.stringify(report, null, 2));
  const frameOf = (k: number) => Math.min(k * STEP, info.frames - 1); // VGGT frame k+1 is this video frame
  return {
    report,
    ctx: {
      dir, stillUrl, w, h, fovY: depth.data.fov_y, floor, uv, pos, uvs: prim.getAttribute("TEXCOORD_0")!.getArray() as Float32Array,
      videoFile, videoFrames: info.frames, frameOf, vggt: rec.data,
    },
  };
}

export const sceneCapture = async (i: SceneCaptureInput) => (await captureScene(i)).report;
