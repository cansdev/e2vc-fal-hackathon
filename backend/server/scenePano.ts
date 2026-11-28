// server/scenePano.ts: text prompt -> a 360 degree room you stand INSIDE and can look around in.
// The sweep capture (sceneBuild.ts) only knows what one image and a +-30 degree arc saw; behind the camera
// there is nothing. Here the scene starts from an equirectangular panorama, so every direction exists.
//   1. prompt -> 2:1 equirectangular panorama            (fal-ai/flux-lora + a public 360 LoRA)
//   2. six flat 100-degree views cut from it (the 90-degree cube faces plus a 5-degree overlap all round)
//   3. metric depth for each view, with the lens GIVEN    (microsoft/moge-3, fov_x = 100)
//   4. one scale per view from the overlaps, relative to the front view; fuse into Gaussians
import { NodeIO } from "@gltf-transform/core";
import { ALL_EXTENSIONS } from "@gltf-transform/extensions";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import sharp from "sharp";
import type { Vec3 } from "../shared/scene.js";
import { run, upload } from "./fal.js";
import { moge } from "./pipeline.js";
import { dropFlyers, emit, writeSplatPly, writeStatus, type Grid, type Surfels } from "./sceneBuild.js";
import { buildSet, fetchAsset, fitFloor, worldFromCamera } from "./set.js";

export interface PanoInput {
  name: string;
  prompt: string;
  seed?: number;
  lora?: { path: string; trigger: string; scale?: number };
  width?: number;                 // panorama width, height is half; default 2048
}

// Public FLUX.1-dev 360 LoRAs on Hugging Face (fal fetches the file; nothing is downloaded here).
export const PANO_LORAS = {
  akbartus: { path: "https://huggingface.co/Akbartus/Flux360-LORA/resolve/main/equirectangular_flux_lora_v3_000003072.safetensors", trigger: "equirectangular 360 degree panorama" },
  igorriti: { path: "https://huggingface.co/igorriti/flux-360/resolve/main/lora.safetensors", trigger: "TOK, equirectangular 360 degree panorama" },
} as const;

// A room that survives being turned into geometry: open floor, things against the walls, even light.
const STYLE =
  " Interior photographed from the middle of the room at eye level. The centre of the floor is completely empty; all furniture stands against the walls." +
  " Soft, even daylight, no harsh shadows, no strong reflections. Matte, visibly textured floor and walls. No glass tables, no mirrors, no people, no text.";

export const FACE_FOV = 100;
type M3 = number[];
const rad = (d: number) => (d * Math.PI) / 180;
const rotY = (a: number): M3 => [Math.cos(a), 0, Math.sin(a), 0, 1, 0, -Math.sin(a), 0, Math.cos(a)];
const rotX = (a: number): M3 => [1, 0, 0, 0, Math.cos(a), -Math.sin(a), 0, Math.sin(a), Math.cos(a)];
export const mv = (m: M3, v: Vec3): Vec3 => [m[0] * v[0] + m[1] * v[1] + m[2] * v[2], m[3] * v[0] + m[4] * v[1] + m[5] * v[2], m[6] * v[0] + m[7] * v[1] + m[8] * v[2]];
/** Each view's rotation: camera frame (looking -Z, Y up) -> panorama frame. Front looks at the panorama's centre. */
export const FACES: { name: string; R: M3 }[] = [
  { name: "front", R: rotY(0) },
  { name: "right", R: rotY(rad(-90)) },
  { name: "back", R: rotY(rad(180)) },
  { name: "left", R: rotY(rad(90)) },
  { name: "up", R: rotX(rad(90)) },
  { name: "down", R: rotX(rad(-90)) },
];

/** Cut one flat view out of an equirectangular image (bilinear, wraps around the seam). */
export function cutFace(pano: Buffer, pw: number, ph: number, R: M3, size: number, fovDeg = FACE_FOV) {
  const out = Buffer.alloc(size * size * 3), t = Math.tan(rad(fovDeg) / 2);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const d = mv(R, [((x + 0.5) / size - 0.5) * 2 * t, -((y + 0.5) / size - 0.5) * 2 * t, -1]);
    const lon = Math.atan2(d[0], -d[2]), lat = Math.asin(d[1] / Math.hypot(d[0], d[1], d[2]));
    const fx = (lon / (2 * Math.PI) + 0.5) * pw - 0.5, fy = (0.5 - lat / Math.PI) * ph - 0.5;
    const x0 = Math.floor(fx), y0 = Math.max(0, Math.min(ph - 1, Math.floor(fy))), y1 = Math.min(ph - 1, y0 + 1);
    const ax = fx - x0, ay = Math.max(0, Math.min(1, fy - y0));
    const xa = ((x0 % pw) + pw) % pw, xb = (xa + 1) % pw;
    for (let c = 0; c < 3; c++) {
      const top = pano[(y0 * pw + xa) * 3 + c] * (1 - ax) + pano[(y0 * pw + xb) * 3 + c] * ax;
      const bot = pano[(y1 * pw + xa) * 3 + c] * (1 - ax) + pano[(y1 * pw + xb) * 3 + c] * ax;
      out[(y * size + x) * 3 + c] = Math.round(top * (1 - ay) + bot * ay);
    }
  }
  return out;
}

/** A depth map is soft at silhouettes where the picture is sharp, so dropFlyers leaves an empty band around
 *  every plant, lamp and sofa edge: a halo of background colour. Hand each empty pixel back to one of the two
 *  surfaces beside it: the nearer one when the pixel's colour is clearly closer to it, otherwise the farther
 *  one, continued as a plane (1/depth is linear along an image line). From the centre the result is the
 *  panorama itself; no pixels are invented. Grid in the view's own frame: pixel (x, y) lies on the ray
 *  tanHalf * (u, v, -1). Returns how many pixels were filled. */
export function fillEdges(g: Grid, tanHalf: number, reach = 24) {
  const { W, H } = g, valid = Uint8Array.from(g.ok);
  const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, 1], [1, -1], [-1, -1]];
  const inside = (x: number, y: number) => x >= 0 && y >= 0 && x < W && y < H && valid[y * W + x] === 1;
  const depth = (x: number, y: number) => -g.P[(y * W + x) * 3 + 2];
  let filled = 0;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const p = y * W + x;
    if (valid[p]) continue;
    // The first surface met in each of eight directions.
    type Side = { z: number; plane: number; col: number };
    let near = null as Side | null, far = null as Side | null;
    for (const [dx, dy] of dirs) {
      for (let s = 1; s <= reach; s++) {
        const qx = x + dx * s, qy = y + dy * s;
        if (qx < 0 || qy < 0 || qx >= W || qy >= H) break;
        if (!valid[qy * W + qx]) continue;
        const z = depth(qx, qy);
        // Slope of 1/depth measured a little away from the edge, where the depth map is no longer bent.
        let plane = z;
        if (inside(qx + dx * 2, qy + dy * 2) && inside(qx + dx * 8, qy + dy * 8)) {
          const a = 1 / depth(qx + dx * 2, qy + dy * 2), b = 1 / depth(qx + dx * 8, qy + dy * 8);
          plane = 1 / Math.min(1.12 / z, Math.max(0.88 / z, 1 / z + ((a - b) / 6) * s));
        }
        const col = inside(qx + dx * 2, qy + dy * 2) ? (qy + dy * 2) * W + qx + dx * 2 : qy * W + qx;
        const cand = { z, plane, col };
        if (!near || z < near.z) near = cand;
        if (!far || z > far.z) far = cand;
        break;
      }
    }
    if (!near || !far) continue;
    let z = far.plane;
    if (near.z * 1.04 < far.z) {
      const d = (q: number) => Math.abs(g.C[p * 3] - g.C[q * 3]) + Math.abs(g.C[p * 3 + 1] - g.C[q * 3 + 1]) + Math.abs(g.C[p * 3 + 2] - g.C[q * 3 + 2]);
      if (d(near.col) < 0.6 * d(far.col)) z = near.z;
    }
    g.P[p * 3] = ((x + 0.5) / W - 0.5) * 2 * tanHalf * z;
    g.P[p * 3 + 1] = -((y + 0.5) / H - 0.5) * 2 * tanHalf * z;
    g.P[p * 3 + 2] = -z;
    g.ok[p] = 1;
    filled++;
  }
  return filled;
}

/** What the centre cannot see: the wall or floor BEHIND each object. Walking sideways uncovers it, and with
 *  nothing there the viewer shows a grey gap beside every piece of furniture. At each silhouette the farther
 *  surface is continued as a plane behind the nearer one, up to `reach` pixels in, coloured with the average
 *  of the surface next to the edge and slightly darkened (it reads as the shade behind an object, and is a
 *  guess, not a picture). No model call. Returns a second grid, same layout and frame as `g`. */
export function backing(g: Grid, tanHalf: number, reach = 80): Grid {
  const { W, H } = g, n = W * H;
  const out: Grid = { W, H, P: new Float32Array(n * 3), C: new Uint8Array(n * 3), ok: new Uint8Array(n) };
  const z = (p: number) => -g.P[p * 3 + 2];
  // Seeds: pixels of a far surface that touch a clearly nearer one. Each carries its surface as a plane in
  // 1/depth (linear across the image for a flat surface) and an average colour.
  const sx: number[] = [], sy: number[] = [], sIz: number[] = [], sGx: number[] = [], sGy: number[] = [], sCol: number[] = [];
  const owner = new Int32Array(n).fill(-1), steps = new Uint16Array(n);
  let queue: number[] = [];
  const hiddenDepth = (s: number, x: number, y: number) => {
    const iz = sIz[s] + sGx[s] * (x - sx[s]) + sGy[s] * (y - sy[s]);
    return 1 / Math.min(sIz[s] * 1.6, Math.max(sIz[s] * 0.6, iz));
  };
  const claim = (p: number, s: number, d: number) => {
    if (!g.ok[p] || owner[p] >= 0) return;
    const x = p % W, y = (p - x) / W, hz = hiddenDepth(s, x, y);
    if (hz < z(p) * 1.04) return; // must lie behind what is visible here
    owner[p] = s; steps[p] = d;
    out.P[p * 3] = ((x + 0.5) / W - 0.5) * 2 * tanHalf * hz;
    out.P[p * 3 + 1] = -((y + 0.5) / H - 0.5) * 2 * tanHalf * hz;
    out.P[p * 3 + 2] = -hz;
    for (let c = 0; c < 3; c++) out.C[p * 3 + c] = sCol[s * 3 + c];
    out.ok[p] = 1;
    queue.push(p);
  };
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const q = y * W + x;
    if (!g.ok[q]) continue;
    const zq = z(q), near = [x > 0 ? q - 1 : -1, x < W - 1 ? q + 1 : -1, y > 0 ? q - W : -1, y < H - 1 ? q + W : -1].filter((p) => p >= 0 && g.ok[p] && zq > z(p) * 1.1);
    if (!near.length) continue;
    // Plane fit iz = a + gx dx + gy dy over the same surface around the seed, and its mean colour.
    let s1 = 0, sxx = 0, sxy = 0, syy = 0, sdx = 0, sdy = 0, sz = 0, sxz = 0, syz = 0;
    const col = [0, 0, 0];
    for (let dy = -6; dy <= 6; dy += 2) for (let dx = -6; dx <= 6; dx += 2) {
      const X = x + dx, Y = y + dy;
      if (X < 0 || Y < 0 || X >= W || Y >= H) continue;
      const p = Y * W + X;
      if (!g.ok[p]) continue;
      const zp = z(p);
      if (zp < zq * 0.87 || zp > zq * 1.15) continue;
      const iz = 1 / zp;
      s1++; sdx += dx; sdy += dy; sxx += dx * dx; sxy += dx * dy; syy += dy * dy; sz += iz; sxz += dx * iz; syz += dy * iz;
      for (let c = 0; c < 3; c++) col[c] += g.C[p * 3 + c];
    }
    let gx = 0, gy = 0;
    if (s1 >= 8) {
      // Centre the sums, then solve the 2x2 system for the slope.
      const mx = sdx / s1, my = sdy / s1, mz = sz / s1;
      const a = sxx - s1 * mx * mx, b = sxy - s1 * mx * my, c = syy - s1 * my * my, e = sxz - s1 * mx * mz, f = syz - s1 * my * mz, det = a * c - b * b;
      if (det > 1e-6 * a * c && det > 0) { gx = (e * c - f * b) / det; gy = (a * f - b * e) / det; }
    }
    const s = sx.length;
    sx.push(x); sy.push(y); sIz.push(1 / zq); sGx.push(gx); sGy.push(gy);
    for (let c = 0; c < 3; c++) sCol.push(Math.round((s1 ? col[c] / s1 : g.C[q * 3 + c]) * 0.92));
    for (const p of near) claim(p, s, 1);
  }
  // Grow inwards, nearest seed first (breadth first), behind the visible surface only.
  while (queue.length) {
    const next = queue; queue = [];
    for (const p of next) {
      if (steps[p] >= reach) continue;
      const x = p % W, y = (p - x) / W, s = owner[p], d = steps[p] + 1;
      if (x > 0) claim(p - 1, s, d);
      if (x < W - 1) claim(p + 1, s, d);
      if (y > 0) claim(p - W, s, d);
      if (y < H - 1) claim(p + W, s, d);
    }
  }
  return out;
}

/** Step 1 + 2 only: the panorama, its six views, and how well its left and right edges meet. */
export async function panoGenerate(i: PanoInput) {
  const dir = join("scenes", i.name, "pano");
  mkdirSync(dir, { recursive: true });
  const lora: NonNullable<PanoInput["lora"]> = i.lora ?? PANO_LORAS.akbartus, pw = i.width ?? 2048, ph = pw / 2;
  const gen = await run<{ images: { url: string; width: number; height: number }[] }>("scene_pano", "fal-ai/flux-lora", {
    prompt: `${lora.trigger}. ${i.prompt.trim()}${STYLE}`,
    image_size: { width: pw, height: ph }, num_inference_steps: 28, guidance_scale: 3.5, output_format: "png", num_images: 1,
    seed: i.seed ?? 1, loras: [{ path: lora.path, scale: lora.scale ?? 1 }],
  });
  const url = gen.data.images[0].url;
  const pano = await sharp(await fetchAsset(url, ".png")).resize(pw, ph, { fit: "fill" }).removeAlpha().raw().toBuffer();
  // The generator does not guarantee that the left and right edges meet. Cross-fade both edges toward their
  // shared mean over a few columns: no hard line where the room wraps around. No inpainting.
  const BAND = 24;
  for (let y = 0; y < ph; y++) for (let c = 0; c < 3; c++) {
    const edge = (pano[(y * pw) * 3 + c] + pano[(y * pw + pw - 1) * 3 + c]) / 2;
    for (let k = 0; k < BAND; k++) {
      const wgt = (k + 0.5) / BAND, l = (y * pw + k) * 3 + c, r = (y * pw + pw - 1 - k) * 3 + c;
      pano[l] = Math.round(edge * (1 - wgt) + pano[l] * wgt);
      pano[r] = Math.round(edge * (1 - wgt) + pano[r] * wgt);
    }
  }
  await sharp(pano, { raw: { width: pw, height: ph, channels: 3 } }).png().toFile(join(dir, "pano.png"));

  // Seam: mean colour difference between the last and the first column, against the difference between two
  // neighbouring columns in the middle. About 1 means the edges meet as smoothly as any other place.
  const colDiff = (a: number, b: number) => { let s = 0; for (let y = 0; y < ph; y++) for (let c = 0; c < 3; c++) s += Math.abs(pano[(y * pw + a) * 3 + c] - pano[(y * pw + b) * 3 + c]); return s / (ph * 3); };
  const inner = [0.2, 0.35, 0.5, 0.65, 0.8].map((f) => colDiff(Math.floor(pw * f), Math.floor(pw * f) + 1));
  const seam = colDiff(pw - 1, 0), typical = inner.reduce((a, b) => a + b, 0) / inner.length;

  const size = 640, faces: Record<string, string> = {};
  for (const f of FACES) {
    const file = join(dir, `${f.name}.png`);
    await sharp(cutFace(pano, pw, ph, f.R, size), { raw: { width: size, height: size, channels: 3 } }).png().toFile(file);
    faces[f.name] = file;
  }
  // The seam is in the middle of the back view; a wrap-shifted panorama puts it in the middle of the picture.
  const shifted = Buffer.alloc(pano.length);
  for (let y = 0; y < ph; y++) for (let x = 0; x < pw; x++) pano.copy(shifted, (y * pw + x) * 3, (y * pw + ((x + pw / 2) % pw)) * 3, (y * pw + ((x + pw / 2) % pw)) * 3 + 3);
  await sharp(shifted, { raw: { width: pw, height: ph, channels: 3 } }).png().toFile(join(dir, "pano_seam_centred.png"));

  const report = { name: i.name, url, size: `${pw}x${ph}`, lora: lora.path, requestId: gen.requestId, seconds: Math.round(gen.seconds), seam: { edgeDifference: +seam.toFixed(1), typicalNeighbourDifference: +typical.toFixed(1), ratio: +(seam / typical).toFixed(1) }, faces, dir };
  writeFileSync(join(dir, "pano.report.json"), JSON.stringify(report, null, 2));
  return { report, pano, pw, ph, url, dir };
}

export const panoTest = async (i: PanoInput & { loraName?: keyof typeof PANO_LORAS }) =>
  (await panoGenerate({ ...i, lora: i.lora ?? (i.loraName ? PANO_LORAS[i.loraName] : undefined) })).report;

/** The whole build: panorama -> six views -> depth -> Gaussians. Writes scenes/<name>/scene.ply + scene.json. */
export async function scenePano(i: PanoInput) {
  const outDir = join("scenes", i.name);
  writeStatus(i.name, { name: i.name, prompt: i.prompt, kind: "panorama", done: false, error: null, startedAt: new Date().toISOString(), stage: "still", message: "Generating a 360 degree panorama of the room" });
  try {
    const { pano, pw, ph, url, dir, report: panoReport } = await panoGenerate(i);

    // Sharper colour for 2 cents: upscale the panorama with an upscaler that keeps it tileable, so the wrap-around
    // seam stays closed. Depth still comes from the original resolution; only the colours get finer.
    writeStatus(i.name, { stage: "depth", message: "Sharpening the panorama" });
    const K = 2;
    const up = await run<{ image: { url: string } }>("scene_pano_upscale", "fal-ai/seedvr/upscale/image/seamless", {
      image_url: await upload(join(dir, "pano.png"), "image/png"), upscale_mode: "factor", upscale_factor: K, output_format: "png", seed: 1,
    });
    const hi = await sharp(await fetchAsset(up.data.image.url, ".png")).resize(pw * K, ph * K, { fit: "fill" }).removeAlpha().raw().toBuffer();

    // Depth for six views, lens given. Size: about the panorama's own resolution over 100 degrees.
    writeStatus(i.name, { stage: "depth", message: "Measuring depth in six directions" });
    const F = Math.round(((pw / 360) * FACE_FOV) / 16) * 16, tanHalf = Math.tan(rad(FACE_FOV) / 2);
    const io = new NodeIO().registerExtensions(ALL_EXTENSIONS);
    const views = await Promise.all(FACES.map(async (f) => {
      const rgb = cutFace(pano, pw, ph, f.R, F);
      const file = join(dir, `${f.name}.png`);
      await sharp(rgb, { raw: { width: F, height: F, channels: 3 } }).png().toFile(file);
      const mogeInput = { image_url: await upload(file, "image/png"), fov_x: FACE_FOV, export_ply: false };
      const d = await moge(mogeInput);
      const prim = (await io.read(await fetchAsset(d.data.model_mesh!.url, ".glb"))).getRoot().listMeshes()[0].listPrimitives()[0];
      const pos = prim.getAttribute("POSITION")!.getArray()!, uv = prim.getAttribute("TEXCOORD_0")!.getArray()!;
      // Points on the view's pixel grid, in the view's own camera frame.
      const P = new Float32Array(F * F * 3), ok = new Uint8Array(F * F);
      for (let k = 0; k < pos.length / 3; k++) {
        const p = Math.min(F - 1, Math.floor(uv[k * 2 + 1] * F)) * F + Math.min(F - 1, Math.floor(uv[k * 2] * F));
        P[p * 3] = pos[k * 3]; P[p * 3 + 1] = pos[k * 3 + 1]; P[p * 3 + 2] = pos[k * 3 + 2]; ok[p] = 1;
      }
      return { ...f, rgb, hiRgb: cutFace(hi, pw * K, ph * K, f.R, F * K), P, ok, mogeInput, requestId: d.requestId, scale: 1, agreement: 1, samples: 0 };
    }));

    // One scale per view. MoGe is metric per image but each image gets its own guess; neighbouring views share
    // a 10-degree band of directions, and along a shared direction both must report the same distance.
    writeStatus(i.name, { stage: "splat", message: "Fitting the six views together and building the splat" });
    const tr = (m: number[]) => [m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], m[8]];
    const dist = (v: (typeof views)[number], p: number) => Math.hypot(v.P[p * 3], v.P[p * 3 + 1], v.P[p * 3 + 2]) * v.scale;
    const order = ["front", "right", "left", "up", "down", "back"], done: (typeof views)[number][] = [];
    for (const name of order) {
      const v = views.find((x) => x.name === name)!;
      if (done.length) {
        const ratios: number[] = [];
        for (let p = 0; p < F * F; p += 3) {
          if (!v.ok[p]) continue;
          const c: Vec3 = [v.P[p * 3], v.P[p * 3 + 1], v.P[p * 3 + 2]];
          if (Math.max(Math.abs(c[0]), Math.abs(c[1])) / -c[2] < 0.86) continue; // only the overlap band near the rim
          const world = mv(v.R, c);
          for (const a of done) {
            const q = mv(tr(a.R), world);
            if (-q[2] <= 0) continue;
            const ux = q[0] / -q[2] / tanHalf, uy = q[1] / -q[2] / tanHalf;
            if (Math.abs(ux) > 0.97 || Math.abs(uy) > 0.97) continue;
            const ap = Math.min(F - 1, Math.floor((0.5 - uy / 2) * F)) * F + Math.min(F - 1, Math.floor((0.5 + ux / 2) * F));
            if (a.ok[ap]) ratios.push(dist(a, ap) / Math.hypot(c[0], c[1], c[2]));
          }
        }
        ratios.sort((x, y) => x - y);
        if (ratios.length >= 200) {
          v.scale = ratios[Math.floor(ratios.length / 2)];
          v.agreement = ratios[Math.floor(ratios.length * 0.9)] / ratios[Math.floor(ratios.length * 0.1)];
          v.samples = ratios.length;
        }
      }
      done.push(v);
    }

    // Beyond one scale: the views also disagree in SHAPE (a floor a few degrees off in one of them), which no
    // scale can fix and which shows as a step at every view border once the camera leaves the centre. Give
    // each view except the front a smooth correction to its distances (log scale on a 5x5 grid of nodes,
    // bilinear in between) and solve all views together, so every shared direction gets one distance.
    // The front view is left alone: the world frame and set.glb come from it.
    const N = 5, nodes = N * N, U = (views.length - 1) * nodes;
    const basis = (u: number, w: number): [number, number][] => { // the four nodes around (u, w), both -1..1
      const tx = Math.max(0, Math.min(N - 1 - 1e-6, ((u + 1) / 2) * (N - 1))), ty = Math.max(0, Math.min(N - 1 - 1e-6, ((w + 1) / 2) * (N - 1)));
      const a = Math.floor(tx), b = Math.floor(ty), fa = tx - a, fb = ty - b;
      return [[b * N + a, (1 - fa) * (1 - fb)], [b * N + a + 1, fa * (1 - fb)], [(b + 1) * N + a, (1 - fa) * fb], [(b + 1) * N + a + 1, fa * fb]];
    };
    // One equation per shared direction: (correction of a) - (correction of v) = log(distance in v / distance in a).
    const rIdx: number[] = [], rW: number[] = [], rB: number[] = [], rV: number[] = [];
    views.forEach((v, vi) => {
      for (let p = 0; p < F * F; p += 3) {
        if (!v.ok[p]) continue;
        const c: Vec3 = [v.P[p * 3], v.P[p * 3 + 1], v.P[p * 3 + 2]];
        if (-c[2] <= 0) continue;
        const zu = c[0] / -c[2], zw = c[1] / -c[2];
        if (Math.max(Math.abs(zu), Math.abs(zw)) < 0.86) continue;
        const world = mv(v.R, c), dv = Math.hypot(c[0], c[1], c[2]) * v.scale;
        views.forEach((a, ai) => {
          if (ai === vi) return;
          const q = mv(tr(a.R), world);
          if (-q[2] <= 0) return;
          const ux = q[0] / -q[2] / tanHalf, uy = q[1] / -q[2] / tanHalf;
          if (Math.abs(ux) > 0.97 || Math.abs(uy) > 0.97) return;
          const ap = Math.min(F - 1, Math.floor((0.5 - uy / 2) * F)) * F + Math.min(F - 1, Math.floor((0.5 + ux / 2) * F));
          if (!a.ok[ap]) return;
          for (const [n, w] of basis(ux, uy)) { rIdx.push(ai === 0 ? -1 : (ai - 1) * nodes + n); rW.push(w); }
          for (const [n, w] of basis(zu / tanHalf, zw / tanHalf)) { rIdx.push(vi === 0 ? -1 : (vi - 1) * nodes + n); rW.push(-w); }
          rB.push(Math.log(dv / dist(a, ap))); rV.push(vi);
        });
      }
    });
    const field = new Float64Array(U);
    const resid = (r: number) => { let s = -rB[r]; for (let k = 0; k < 8; k++) { const n = rIdx[r * 8 + k]; if (n >= 0) s += rW[r * 8 + k] * field[n]; } return s; };
    const spread = (vi: number) => { // p90 / p10 of the distance ratio over this view's shared directions
      const e: number[] = [];
      for (let r = 0; r < rB.length; r++) if (rV[r] === vi) e.push(resid(r));
      e.sort((x, y) => x - y);
      return e.length < 200 ? 1 : Math.exp(e[Math.floor(e.length * 0.9)] - e[Math.floor(e.length * 0.1)]);
    };
    const spreadBefore = views.map((_, vi) => spread(vi));
    for (let it = 0; it < 5; it++) {
      const A = new Float64Array(U * U), b = new Float64Array(U);
      for (let r = 0; r < rB.length; r++) {
        const e = Math.abs(resid(r)), w = e < 0.03 ? 1 : 0.03 / e; // Huber: a silhouette a pixel off must not pull
        for (let k = 0; k < 8; k++) {
          const n = rIdx[r * 8 + k];
          if (n < 0) continue;
          b[n] += w * rW[r * 8 + k] * rB[r];
          for (let l = 0; l < 8; l++) { const m = rIdx[r * 8 + l]; if (m >= 0) A[n * U + m] += w * rW[r * 8 + k] * rW[r * 8 + l]; }
        }
      }
      // Prefer a plain scale: neighbouring nodes pulled together, every node pulled a little towards zero.
      const SMOOTH = 100, RIDGE = 1;
      for (let k = 0; k < views.length - 1; k++) for (let j = 0; j < N; j++) for (let i2 = 0; i2 < N; i2++) {
        const n = k * nodes + j * N + i2;
        A[n * U + n] += RIDGE;
        for (const m of [i2 < N - 1 ? n + 1 : -1, j < N - 1 ? n + N : -1]) {
          if (m < 0) continue;
          A[n * U + n] += SMOOTH; A[m * U + m] += SMOOTH; A[n * U + m] -= SMOOTH; A[m * U + n] -= SMOOTH;
        }
      }
      // Gaussian elimination with partial pivoting (125 unknowns).
      for (let col = 0; col < U; col++) {
        let piv = col;
        for (let r = col + 1; r < U; r++) if (Math.abs(A[r * U + col]) > Math.abs(A[piv * U + col])) piv = r;
        if (piv !== col) { for (let k = 0; k < U; k++) { const t = A[col * U + k]; A[col * U + k] = A[piv * U + k]; A[piv * U + k] = t; } const t = b[col]; b[col] = b[piv]; b[piv] = t; }
        const d = A[col * U + col];
        for (let r = col + 1; r < U; r++) {
          const f = A[r * U + col] / d;
          if (f === 0) continue;
          for (let k = col; k < U; k++) A[r * U + k] -= f * A[col * U + k];
          b[r] -= f * b[col];
        }
      }
      for (let r = U - 1; r >= 0; r--) { let s = b[r]; for (let k = r + 1; k < U; k++) s -= A[r * U + k] * field[k]; field[r] = s / A[r * U + r]; }
    }
    const spreadAfter = views.map((_, vi) => spread(vi));
    /** Factor on the distances of view `vi` at (u, w) = (x, y) / -z / tanHalf. */
    const correction = (vi: number, u: number, w: number) => {
      if (vi === 0) return 1;
      let s = 0;
      for (const [n, wt] of basis(u, w)) s += wt * field[(vi - 1) * nodes + n];
      return Math.exp(s);
    };

    // World frame from the FRONT view alone, exactly as buildSet does for it, so splat and mesh line up.
    const front = views[0];
    const frontPts: number[] = [];
    for (let p = 0; p < F * F; p++) if (front.ok[p]) frontPts.push(front.P[p * 3], front.P[p * 3 + 1], front.P[p * 3 + 2]);
    const floor = fitFloor(Float32Array.from(frontPts));
    const floorOf = (vi: number) => {
      const v = views[vi];
      if (vi === 0 || v.name === "up") return {};
      const pts: number[] = [];
      for (let p = 0; p < F * F; p++) {
        if (!v.ok[p] || -v.P[p * 3 + 2] <= 0) continue;
        const c: Vec3 = [v.P[p * 3], v.P[p * 3 + 1], v.P[p * 3 + 2]], k = v.scale * correction(vi, c[0] / -c[2] / tanHalf, c[1] / -c[2] / tanHalf);
        pts.push(...mv(v.R, [c[0] * k, c[1] * k, c[2] * k]));
      }
      try {
        const f = fitFloor(Float32Array.from(pts));
        return { floorHeightVsFront: Number((f.d / floor.d).toFixed(3)), floorTiltDeg: Number((Math.acos(Math.min(1, f.n[0] * floor.n[0] + f.n[1] * floor.n[1] + f.n[2] * floor.n[2])) * 180 / Math.PI).toFixed(1)) };
      } catch { return {}; }
    };
    const spotUv: [number, number] = [0.5, 0.75];
    const world = worldFromCamera(floor, FACE_FOV, 1, spotUv);
    const toWorld = (c: Vec3): Vec3 => [
      world.R[0] * c[0] + world.R[1] * c[1] + world.R[2] * c[2] + world.t[0],
      world.R[3] * c[0] + world.R[4] * c[1] + world.R[5] * c[2] + world.t[1],
      world.R[6] * c[0] + world.R[7] * c[1] + world.R[8] * c[2] + world.t[2],
    ];

    // Each direction belongs to exactly one view: the 90-degree core of its cube face.
    const out: Surfels = { pos: [], col: [], scale: [], quat: [] };
    const perView: Record<string, number> = {};
    let edgeFilled = 0, hidden = 0;
    for (const [vi, v] of views.entries()) {
      // Colour grid at K times the depth grid. A colour pixel takes its position from the four depth pixels around
      // it when they lie on one surface, else from the nearest one: detail in colour, no invented geometry.
      const G = F * K;
      const g: Grid = { W: G, H: G, P: new Float32Array(G * G * 3), C: new Uint8Array(v.hiRgb), ok: new Uint8Array(G * G) };
      const r = (p: number) => Math.hypot(v.P[p * 3], v.P[p * 3 + 1], v.P[p * 3 + 2]);
      for (let Y = 0; Y < G; Y++) for (let X = 0; X < G; X++) {
        const gx = (X + 0.5) / K - 0.5, gy = (Y + 0.5) / K - 0.5;
        const x0 = Math.max(0, Math.min(F - 2, Math.floor(gx))), y0 = Math.max(0, Math.min(F - 2, Math.floor(gy)));
        const ax = Math.max(0, Math.min(1, gx - x0)), ay = Math.max(0, Math.min(1, gy - y0));
        const p00 = y0 * F + x0, p10 = p00 + 1, p01 = p00 + F, p11 = p01 + 1;
        let c: Vec3 | null = null;
        if (v.ok[p00] && v.ok[p10] && v.ok[p01] && v.ok[p11]) {
          const r0 = r(p00), r1 = r(p10), r2 = r(p01), r3 = r(p11);
          if (Math.max(r0, r1, r2, r3) < 1.04 * Math.min(r0, r1, r2, r3)) {
            const w = [(1 - ax) * (1 - ay), ax * (1 - ay), (1 - ax) * ay, ax * ay], ps = [p00, p10, p01, p11];
            c = [0, 0, 0];
            for (let k = 0; k < 4; k++) for (let a = 0; a < 3; a++) c[a] += v.P[ps[k] * 3 + a] * w[k];
          }
        }
        if (!c) { const pn = (ay < 0.5 ? y0 : y0 + 1) * F + (ax < 0.5 ? x0 : x0 + 1); if (v.ok[pn]) c = [v.P[pn * 3], v.P[pn * 3 + 1], v.P[pn * 3 + 2]]; }
        if (!c || -c[2] <= 0) continue;
        const p = Y * G + X;
        g.P[p * 3] = c[0]; g.P[p * 3 + 1] = c[1]; g.P[p * 3 + 2] = c[2]; g.ok[p] = 1;
      }
      dropFlyers(g, 0.04);
      edgeFilled += fillEdges(g, tanHalf);
      const behind = backing(g, tanHalf);
      // Into the panorama frame (= the front view's frame), keeping only this view's own cube face.
      for (const grid of [g, behind]) for (let p = 0; p < G * G; p++) {
        if (!grid.ok[p]) continue;
        const c: Vec3 = [grid.P[p * 3], grid.P[p * 3 + 1], grid.P[p * 3 + 2]];
        if (Math.max(Math.abs(c[0]), Math.abs(c[1])) / -c[2] > 1.002) { grid.ok[p] = 0; continue; }
        const k = v.scale * correction(vi, c[0] / -c[2] / tanHalf, c[1] / -c[2] / tanHalf);
        const w = mv(v.R, [c[0] * k, c[1] * k, c[2] * k]);
        grid.P[p * 3] = w[0]; grid.P[p * 3 + 1] = w[1]; grid.P[p * 3 + 2] = w[2];
      }
      // Plain walls and ceilings: one Gaussian per block of evenly coloured pixels instead of one per pixel.
      perView[v.name] = emit(g, () => true, toWorld, 0.003, out, 6);
      hidden += emit(behind, () => true, toWorld, 0.003, out, 12);
    }
    const bytes = writeSplatPly(join(outDir, "scene.ply"), out);

    // The mesh set from the front view: grey-box render and floor contact for shots that look forward.
    writeStatus(i.name, { stage: "set", message: "Building the grey-box mesh and scene file" });
    const set = await buildSet({ name: i.name, moge: front.mogeInput, subjectUv: spotUv });
    const sceneFile = join(outDir, "scene.json");
    const scene = JSON.parse(readFileSync(sceneFile, "utf8"));
    scene.set.splatUrl = "scene.ply";
    scene.generated = { kind: "panorama", prompt: i.prompt, stillUrl: url, panorama: "pano/pano.png" };
    writeFileSync(sceneFile, JSON.stringify(scene, null, 2));

    const round = (x: number, d = 3) => Number(x.toFixed(d));
    const result = {
      name: i.name, prompt: i.prompt, kind: "panorama",
      splat: { file: join(outDir, "scene.ply"), gaussians: out.pos.length / 3, megabytes: round(bytes / 1e6, 1), perView, edgePixelsFilled: edgeFilled, behindObjects: hidden },
      // overlapAgreement: p90 / p10 of the distance ratio over the directions a view shares with the others,
      // with one scale per view (Before) and after the joint fit (After); 1 is perfect. floor*: the floor as
      // this view alone sees it after the fit, against the front view's (height ratio, angle between normals).
      views: views.map((v, vi) => ({
        name: v.name, scale: round(v.scale), overlapAgreementBefore: round(spreadBefore[vi]), overlapAgreementAfter: round(spreadAfter[vi]),
        overlapSamples: v.samples, ...floorOf(vi), requestId: v.requestId,
      })),
      viewSizePx: F, cameraHeightM: round(floor.d, 2), panorama: panoReport, set: { triangles: set.output.triangles },
    };
    writeFileSync(join(outDir, "build.report.json"), JSON.stringify(result, null, 2));
    writeStatus(i.name, { stage: "done", message: "Scene ready", done: true, gaussians: result.splat.gaussians });
    return result;
  } catch (e) {
    writeStatus(i.name, { stage: "error", message: String(e), error: String(e), done: true });
    throw e;
  }
}