// server/sceneBuild.ts: text prompt -> scenes/<name>/scene.ply, a Gaussian splat of a generated room.
// Runs once per scene. After it, the scene is a frozen asset: editing cameras, lights or the product never
// regenerates it.
//   capture (sceneCapture.ts): still -> metric depth -> orbit video on our camera path -> cameras + depth
//   fuse (here):  BASE  = every pixel of the still, lifted with MoGe's metric depth (sharp, exact)
//                 FILL  = what the other frames saw that the still could not: behind furniture, past the
//                         frame edges. Kept only where it is consistent across views.
//   every point becomes a flat, oriented Gaussian (a surfel) sized to its neighbours, so surfaces stay
//   closed when the camera moves. No training step, no local GPU needed.
//   set (set.ts): the same still also gives set.glb, the mesh used for the grey-box render and floor contact.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import sharp from "sharp";
import type { Vec3 } from "../shared/scene.js";
import { ffmpeg } from "./postprocess/ffmpeg.js";
import { captureScene, type SceneCaptureInput } from "./sceneCapture.js";
import { buildSet, fetchAsset, worldFromCamera } from "./set.js";

const round = (x: number, d = 3) => Number(x.toFixed(d));
const median = (a: number[]) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };

/** scenes/<name>/status.json: what the UI polls while a scene is being built. */
export function writeStatus(name: string, s: Record<string, unknown>) {
  const dir = join("scenes", name);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "status.json");
  const prev = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  writeFileSync(file, JSON.stringify({ ...prev, ...s, updatedAt: new Date().toISOString() }, null, 2));
}

export interface Grid { W: number; H: number; P: Float32Array; C: Uint8Array; ok: Uint8Array } // camera-space points on a pixel grid
export interface Surfels { pos: number[]; col: number[]; scale: number[]; quat: number[] }

/** Drop points on depth edges ("flyers" hanging between a near and a far surface), judged by their distance
 *  from the camera at the origin of the grid's frame. */
export function dropFlyers(g: Grid, tol: number) {
  const z = (p: number) => Math.hypot(g.P[p * 3], g.P[p * 3 + 1], g.P[p * 3 + 2]);
  const keep = Uint8Array.from(g.ok);
  for (let y = 0; y < g.H; y++) for (let x = 0; x < g.W; x++) {
    const p = y * g.W + x;
    if (!g.ok[p]) continue;
    for (const q of [x > 0 ? p - 1 : -1, x < g.W - 1 ? p + 1 : -1, y > 0 ? p - g.W : -1, y < g.H - 1 ? p + g.W : -1]) {
      if (q >= 0 && g.ok[q] && Math.abs(z(q) - z(p)) > tol * Math.min(z(p), z(q))) { keep[p] = 0; break; }
    }
  }
  g.ok = keep;
}

/** Turn grid points into oriented flat Gaussians. toWorld maps a grid-frame point to the world frame.
 *  With `mergeTol` set, a 4x4 or 2x2 block of pixels whose colours stay within that many levels becomes ONE
 *  Gaussian the size of the block: plain walls and ceilings need far fewer than one per pixel. Only use it
 *  when `select` has no side effects. */
export function emit(g: Grid, select: (p: number) => boolean, toWorld: (v: Vec3) => Vec3, minSpacing: number, out: Surfels, mergeTol?: number) {
  const at = (p: number): Vec3 => toWorld([g.P[p * 3], g.P[p * 3 + 1], g.P[p * 3 + 2]]);
  const push = (c: Vec3, e1: Vec3, e2: Vec3, cap: number, rgb: [number, number, number]) => {
    let l1 = Math.hypot(...e1), l2 = Math.hypot(...e2);
    if (l1 < 1e-6) { e1 = [minSpacing, 0, 0]; l1 = minSpacing; }
    const u1: Vec3 = [e1[0] / l1, e1[1] / l1, e1[2] / l1];
    const d = e2[0] * u1[0] + e2[1] * u1[1] + e2[2] * u1[2];
    let v2: Vec3 = [e2[0] - d * u1[0], e2[1] - d * u1[1], e2[2] - d * u1[2]];
    let lv = Math.hypot(...v2);
    if (lv < 1e-6) { v2 = Math.abs(u1[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0]; const dd = v2[0] * u1[0] + v2[1] * u1[1] + v2[2] * u1[2]; v2 = [v2[0] - dd * u1[0], v2[1] - dd * u1[1], v2[2] - dd * u1[2]]; lv = Math.hypot(...v2); l2 = minSpacing; }
    const u2: Vec3 = [v2[0] / lv, v2[1] / lv, v2[2] / lv];
    const u3: Vec3 = [u1[1] * u2[2] - u1[2] * u2[1], u1[2] * u2[0] - u1[0] * u2[2], u1[0] * u2[1] - u1[1] * u2[0]];
    // Rotation matrix with columns u1,u2,u3 -> quaternion (w,x,y,z).
    const m00 = u1[0], m10 = u1[1], m20 = u1[2], m01 = u2[0], m11 = u2[1], m21 = u2[2], m02 = u3[0], m12 = u3[1], m22 = u3[2];
    const tr = m00 + m11 + m22;
    let qw, qx, qy, qz;
    if (tr > 0) { const s = Math.sqrt(tr + 1) * 2; qw = s / 4; qx = (m21 - m12) / s; qy = (m02 - m20) / s; qz = (m10 - m01) / s; }
    else if (m00 > m11 && m00 > m22) { const s = Math.sqrt(1 + m00 - m11 - m22) * 2; qw = (m21 - m12) / s; qx = s / 4; qy = (m01 + m10) / s; qz = (m02 + m20) / s; }
    else if (m11 > m22) { const s = Math.sqrt(1 + m11 - m00 - m22) * 2; qw = (m02 - m20) / s; qx = (m01 + m10) / s; qy = s / 4; qz = (m12 + m21) / s; }
    else { const s = Math.sqrt(1 + m22 - m00 - m11) * 2; qw = (m10 - m01) / s; qx = (m02 + m20) / s; qy = (m12 + m21) / s; qz = s / 4; }
    // Std dev ~0.6 of the spacing closes the surface without blurring it; capped so a stray pair cannot smear.
    const s1 = 0.6 * Math.min(Math.max(l1, minSpacing), cap), s2 = 0.6 * Math.min(Math.max(l2, minSpacing), cap);
    out.pos.push(c[0], c[1], c[2]);
    out.col.push(rgb[0], rgb[1], rgb[2]);
    out.scale.push(s1, s2, 0.15 * Math.min(s1, s2));
    out.quat.push(qw, qx, qy, qz);
  };

  // Which pixels are already covered by a merged block.
  const used = mergeTol === undefined ? null : new Uint8Array(g.W * g.H);
  const uniform = (x: number, y: number, b: number) => {
    const lo = [255, 255, 255], hi = [0, 0, 0];
    let rLo = Infinity, rHi = 0;
    for (let j = 0; j < b; j++) for (let i = 0; i < b; i++) {
      const p = (y + j) * g.W + x + i;
      if (!g.ok[p] || used![p] || !select(p)) return null;
      // One surface only: a block that straddles a silhouette would hang in mid air.
      const r = Math.hypot(g.P[p * 3], g.P[p * 3 + 1], g.P[p * 3 + 2]);
      if (r < rLo) rLo = r; if (r > rHi) rHi = r;
      if (rHi > rLo * 1.08) return null;
      for (let c = 0; c < 3; c++) { const v = g.C[p * 3 + c]; if (v < lo[c]) lo[c] = v; if (v > hi[c]) hi[c] = v; }
    }
    return hi[0] - lo[0] <= mergeTol! && hi[1] - lo[1] <= mergeTol! && hi[2] - lo[2] <= mergeTol!;
  };
  let n = 0;
  if (used) for (const b of [4, 2]) {
    for (let y = 0; y + b <= g.H; y += b) for (let x = 0; x + b <= g.W; x += b) {
      if (!uniform(x, y, b)) continue;
      const mid = b / 2, sum: Vec3 = [0, 0, 0], rgb: [number, number, number] = [0, 0, 0];
      for (let j = 0; j < b; j++) for (let i = 0; i < b; i++) {
        const p = (y + j) * g.W + x + i, q = at(p);
        sum[0] += q[0]; sum[1] += q[1]; sum[2] += q[2];
        rgb[0] += g.C[p * 3]; rgb[1] += g.C[p * 3 + 1]; rgb[2] += g.C[p * 3 + 2];
        used[p] = 1;
      }
      const k = b * b, f = b / (b - 1); // the block spans b pixels; its outer pixels are b-1 apart
      const a = at((y + mid) * g.W + x), a2 = at((y + mid) * g.W + x + b - 1), c1 = at(y * g.W + x + mid), c2 = at((y + b - 1) * g.W + x + mid);
      push([sum[0] / k, sum[1] / k, sum[2] / k], [(a2[0] - a[0]) * f, (a2[1] - a[1]) * f, (a2[2] - a[2]) * f], [(c2[0] - c1[0]) * f, (c2[1] - c1[1]) * f, (c2[2] - c1[2]) * f],
        minSpacing * 8 * b, [Math.round(rgb[0] / k), Math.round(rgb[1] / k), Math.round(rgb[2] / k)]);
      n++;
    }
  }
  for (let y = 0; y < g.H; y++) for (let x = 0; x < g.W; x++) {
    const p = y * g.W + x;
    if (!g.ok[p] || used?.[p] || !select(p)) continue;
    const c = at(p);
    // Tangents from the neighbours that exist (right or left, down or up).
    // The nearer of the two when both exist, so a tangent never reaches across a silhouette.
    const tangent = (a: number, b: number, fallback: Vec3): Vec3 => {
      let best: Vec3 | null = null, bl = Infinity;
      for (const q of [a, b]) {
        if (q < 0 || !g.ok[q]) continue;
        const w = at(q), e: Vec3 = [w[0] - c[0], w[1] - c[1], w[2] - c[2]], l = Math.hypot(...e);
        if (l < bl) { bl = l; best = q === a ? e : [-e[0], -e[1], -e[2]]; }
      }
      return best ?? fallback;
    };
    const e1 = tangent(x < g.W - 1 ? p + 1 : -1, x > 0 ? p - 1 : -1, [minSpacing, 0, 0]);
    const e2 = tangent(y < g.H - 1 ? p + g.W : -1, y > 0 ? p - g.W : -1, [0, minSpacing, 0]);
    push(c, e1, e2, minSpacing * 8, [g.C[p * 3], g.C[p * 3 + 1], g.C[p * 3 + 2]]);
    n++;
  }
  return n;
}

/** Standard 3DGS .ply (INRIA layout, SH degree 0): loads in Spark and other splat viewers. */
export function writeSplatPly(file: string, s: Surfels) {
  const n = s.pos.length / 3, F = 17;
  const props = ["x", "y", "z", "nx", "ny", "nz", "f_dc_0", "f_dc_1", "f_dc_2", "opacity", "scale_0", "scale_1", "scale_2", "rot_0", "rot_1", "rot_2", "rot_3"];
  const header = `ply\nformat binary_little_endian 1.0\nelement vertex ${n}\n${props.map((p) => `property float ${p}`).join("\n")}\nend_header\n`;
  const body = new Float32Array(n * F);
  const OPACITY = Math.log(0.97 / 0.03), SH0 = 0.28209479177387814;
  for (let i = 0; i < n; i++) {
    const o = i * F;
    body[o] = s.pos[i * 3]; body[o + 1] = s.pos[i * 3 + 1]; body[o + 2] = s.pos[i * 3 + 2];
    for (let k = 0; k < 3; k++) body[o + 6 + k] = (s.col[i * 3 + k] / 255 - 0.5) / SH0;
    body[o + 9] = OPACITY;
    for (let k = 0; k < 3; k++) body[o + 10 + k] = Math.log(s.scale[i * 3 + k]);
    for (let k = 0; k < 4; k++) body[o + 13 + k] = s.quat[i * 4 + k];
  }
  writeFileSync(file, Buffer.concat([Buffer.from(header), Buffer.from(body.buffer)]));
  return n * F * 4 + header.length;
}

export async function sceneBuild(i: SceneCaptureInput) {
  const outDir = join("scenes", i.name);
  writeStatus(i.name, { name: i.name, prompt: i.prompt, done: false, error: null, startedAt: new Date().toISOString(), stage: "start", message: "Starting" });
  try {
    const { report, ctx } = await captureScene(i, (stage, message) => writeStatus(i.name, { stage, message }));
    writeStatus(i.name, { stage: "splat", message: "Building the splat from the captured views" });
    const { w, h } = ctx;
    const world = worldFromCamera(ctx.floor, ctx.fovY, w / h, ctx.uv as [number, number]);
    const toWorld = (v: Vec3): Vec3 => [
      world.R[0] * v[0] + world.R[1] * v[1] + world.R[2] * v[2] + world.t[0],
      world.R[3] * v[0] + world.R[4] * v[1] + world.R[5] * v[2] + world.t[1],
      world.R[6] * v[0] + world.R[7] * v[1] + world.R[8] * v[2] + world.t[2],
    ];
    const out: Surfels = { pos: [], col: [], scale: [], quat: [] };

    // ---- BASE: the still, lifted with MoGe's metric depth. Camera frame: looking -Z, Y up. ----
    const stillRgb = await sharp(await fetchAsset(ctx.stillUrl, ".png")).resize(w, h, { fit: "fill" }).removeAlpha().raw().toBuffer();
    const base: Grid = { W: w, H: h, P: new Float32Array(w * h * 3), C: new Uint8Array(w * h * 3), ok: new Uint8Array(w * h) };
    for (let k = 0; k < ctx.pos.length / 3; k++) {
      const px = Math.min(w - 1, Math.floor(ctx.uvs[k * 2] * w)), py = Math.min(h - 1, Math.floor(ctx.uvs[k * 2 + 1] * h)), p = py * w + px;
      base.P[p * 3] = ctx.pos[k * 3]; base.P[p * 3 + 1] = ctx.pos[k * 3 + 1]; base.P[p * 3 + 2] = ctx.pos[k * 3 + 2];
      base.C[p * 3] = stillRgb[p * 3]; base.C[p * 3 + 1] = stillRgb[p * 3 + 1]; base.C[p * 3 + 2] = stillRgb[p * 3 + 2];
      base.ok[p] = 1;
    }
    const stillDepth = (p: number) => (base.ok[p] ? -base.P[p * 3 + 2] : NaN);
    dropFlyers(base, 0.04);
    const fx = world.fxN * w, fy = world.fyN * h;
    const nBase = emit(base, () => true, toWorld, 0.004, out);

    // ---- FILL: the other views. VGGT gives every sampled frame a camera and a depth map in ONE shared frame
    //      (its own units, OpenCV axes, the still's camera at the origin). ----
    const v = ctx.vggt, S = 518;
    const frames = v.num_frames;
    const depthOf = async (k: number) => {
      const raw = await sharp(await fetchAsset(v.depth_maps[k].url, ".png")).toColourspace("grey16").raw({ depth: "ushort" }).toBuffer({ resolveWithObject: true });
      const a = new Uint16Array(raw.data.buffer, raw.data.byteOffset, raw.data.byteLength / 2), ch = raw.info.channels;
      const d = new Float32Array(S * S);
      for (let p = 0; p < S * S; p++) d[p] = v.depth_range[0] + (a[p * ch] / 65535) * (v.depth_range[1] - v.depth_range[0]);
      return d;
    };
    const depths: Float32Array[] = [];
    for (let k = 0; k < frames; k++) depths.push(await depthOf(k));
    // Frames are padded to a square: the picture sits in the middle rows.
    const rows = (aspect: number) => { const ch = Math.round(S / aspect); return { top: Math.round((S - ch) / 2), ch }; };
    const stillRows = rows(w / h);
    // Metric scale: VGGT's depth of the still against MoGe's, pixel for pixel.
    const ratios: number[] = [];
    for (let y = stillRows.top + 4; y < stillRows.top + stillRows.ch - 4; y += 3) for (let x = 4; x < S - 4; x += 3) {
      const sx = Math.min(w - 1, Math.floor(((x + 0.5) / S) * w)), sy = Math.min(h - 1, Math.floor(((y + 0.5 - stillRows.top) / stillRows.ch) * h));
      const m = stillDepth(sy * w + sx), g = depths[0][y * S + x];
      if (m > 0 && g > 0) ratios.push(m / g);
    }
    const metres = median(ratios);
    const sortedRatios = [...ratios].sort((a, b) => a - b);
    const spread = sortedRatios[Math.floor(sortedRatios.length * 0.9)] / sortedRatios[Math.floor(sortedRatios.length * 0.1)];
    const cam = v.extrinsics.map((e) => ({ R: [e[0][0], e[0][1], e[0][2], e[1][0], e[1][1], e[1][2], e[2][0], e[2][1], e[2][2]], t: [e[0][3], e[1][3], e[2][3]] as Vec3 }));
    const K = v.intrinsics.map((k) => ({ fx: k[0][0], fy: k[1][1], cx: k[0][2], cy: k[1][2] }));
    // camera k pixel+depth -> VGGT world; VGGT world -> camera j.
    const toVggt = (k: number, x: number, y: number, z: number): Vec3 => {
      const c: Vec3 = [((x - K[k].cx) / K[k].fx) * z - cam[k].t[0], ((y - K[k].cy) / K[k].fy) * z - cam[k].t[1], z - cam[k].t[2]], R = cam[k].R;
      return [R[0] * c[0] + R[3] * c[1] + R[6] * c[2], R[1] * c[0] + R[4] * c[1] + R[7] * c[2], R[2] * c[0] + R[5] * c[1] + R[8] * c[2]];
    };
    const toCam = (j: number, X: Vec3): Vec3 => { const R = cam[j].R, t = cam[j].t; return [R[0] * X[0] + R[1] * X[1] + R[2] * X[2] + t[0], R[3] * X[0] + R[4] * X[1] + R[5] * X[2] + t[1], R[6] * X[0] + R[7] * X[1] + R[8] * X[2] + t[2]]; };
    // VGGT world -> the still's metric camera frame (Y up, looking -Z, metres). VGGT and MoGe estimate
    // different lenses for the same still, so a plain scale would bend the two layers apart toward the frame
    // edges. Mapping "same pixel, scaled depth" instead is a per-axis scale: planes stay planes and a VGGT
    // point lands on the MoGe ray of the pixel it projects to.
    const ax = (K[0].fx * (w / S)) / fx, ay = (K[0].fy * (h / stillRows.ch)) / fy;
    const toStill = (X: Vec3): Vec3 => { const c = toCam(0, X); return [c[0] * metres * ax, -c[1] * metres * ay, -c[2] * metres]; };

    // Video frames as colour, one image per sampled frame.
    const tmp = join(ctx.dir, "frames");
    rmSync(tmp, { recursive: true, force: true });
    mkdirSync(tmp, { recursive: true });
    const picks = Array.from({ length: frames - 1 }, (_, k) => ctx.frameOf(k));
    await ffmpeg(["-i", ctx.videoFile, "-vf", `select='${picks.map((n) => `eq(n,${n})`).join("+")}',scale=${S * 2}:-2`, "-fps_mode", "passthrough", join(tmp, "f%03d.png")]);

    let nFill = 0, seenFlying = 0, seenAlready = 0;
    const vox = new Set<string>(), VOX = 0.012;
    for (let k = 1; k < frames; k++) {
      const img = await sharp(join(tmp, `f${String(k).padStart(3, "0")}.png`)).removeAlpha().raw().toBuffer({ resolveWithObject: true });
      const iw = img.info.width, ih = img.info.height, r = rows(iw / ih);
      const g: Grid = { W: S, H: S, P: new Float32Array(S * S * 3), C: new Uint8Array(S * S * 3), ok: new Uint8Array(S * S) };
      const X: Vec3[] = new Array(S * S);
      for (let y = r.top + 2; y < r.top + r.ch - 2; y++) for (let x = 2; x < S - 2; x++) {
        const p = y * S + x, z = depths[k][p];
        if (!(z > 0)) continue;
        const Xw = toVggt(k, x + 0.5, y + 0.5, z), c = toStill(Xw);
        X[p] = Xw;
        g.P[p * 3] = c[0]; g.P[p * 3 + 1] = c[1]; g.P[p * 3 + 2] = c[2];
        const q = (Math.min(ih - 1, Math.floor(((y + 0.5 - r.top) / r.ch) * ih)) * iw + Math.min(iw - 1, Math.floor(((x + 0.5) / S) * iw))) * 3;
        g.C[p * 3] = img.data[q]; g.C[p * 3 + 1] = img.data[q + 1]; g.C[p * 3 + 2] = img.data[q + 2];
        g.ok[p] = 1;
      }
      dropFlyers(g, 0.04);
      const others = [k - 5, k + 5, k - 14, k + 14].filter((j) => j >= 1 && j < frames);
      const isNew = (p: number) => {
        const c: Vec3 = [g.P[p * 3], g.P[p * 3 + 1], g.P[p * 3 + 2]];
        // Against the still, in VGGT's own frame (its camera 0 and its depth of the still, so the comparison
        // is self-consistent): keep only what the still could not see, i.e. outside its frame or behind what it saw.
        const c0 = toCam(0, X[p]);
        if (c0[2] > 0.01) {
          const sx = Math.floor(K[0].cx + (c0[0] / c0[2]) * K[0].fx), sy = Math.floor(K[0].cy + (c0[1] / c0[2]) * K[0].fy);
          if (sx >= 2 && sx < S - 2 && sy >= stillRows.top + 2 && sy < stillRows.top + stillRows.ch - 2) {
            const m = depths[0][sy * S + sx];
            if (c0[2] < m * 0.93) { seenFlying++; return false; }  // floats in front of a surface the still saw
            if (c0[2] < m * 1.07) { seenAlready++; return false; } // the still has this surface, sharper
          }
        }
        // Against other views: a point another camera can see THROUGH is not real.
        for (const j of others) {
          const cj = toCam(j, X[p]);
          if (cj[2] <= 0.01) continue;
          const jx = Math.floor(K[j].cx + (cj[0] / cj[2]) * K[j].fx), jy = Math.floor(K[j].cy + (cj[1] / cj[2]) * K[j].fy);
          if (jx < 2 || jy < r.top + 2 || jx >= S - 2 || jy >= r.top + r.ch - 2) continue;
          if (cj[2] < depths[j][jy * S + jx] * 0.93) { seenFlying++; return false; }
        }
        const wp = toWorld(c), key = `${Math.round(wp[0] / VOX)},${Math.round(wp[1] / VOX)},${Math.round(wp[2] / VOX)}`;
        if (vox.has(key)) return false;
        vox.add(key);
        return true;
      };
      nFill += emit(g, isNew, toWorld, VOX, out);
    }
    rmSync(tmp, { recursive: true, force: true });

    const bytes = writeSplatPly(join(outDir, "scene.ply"), out);

    // ---- The mesh set from the same still (same world frame): grey-box render, floor contact, photo camera. ----
    writeStatus(i.name, { stage: "set", message: "Building the grey-box mesh and scene file" });
    const set = await buildSet({ name: i.name, moge: { image_url: ctx.stillUrl, export_ply: false }, subjectUv: ctx.uv as [number, number] });
    const sceneFile = join(outDir, "scene.json");
    const scene = JSON.parse(readFileSync(sceneFile, "utf8"));
    scene.set.splatUrl = "scene.ply";
    scene.generated = { prompt: i.prompt, stillUrl: ctx.stillUrl, captureVideo: "capture/capture.mp4" };
    // The user may move wherever the capture path went.
    scene.safeVolume = { ...scene.safeVolume, maxYawDeg: i.arcDeg ?? 30, maxPitchDeg: 15 };
    writeFileSync(sceneFile, JSON.stringify(scene, null, 2));

    const result = {
      name: i.name, prompt: i.prompt, splat: { file: join(outDir, "scene.ply"), gaussians: out.pos.length / 3, megabytes: round(bytes / 1e6, 1), fromStill: nBase, fromOtherViews: nFill },
      fill: { metresPerVggtUnit: round(metres, 4), depthAgreementP90overP10: round(spread, 3), lensRatio: [round(ax, 3), round(ay, 3)], framesUsed: frames - 1, rejectedAsFloating: seenFlying, alreadyInStill: seenAlready },
      capture: report, set: { triangles: set.output.triangles, megabytes: round(set.output.bytes / 1e6, 1) },
    };
    writeFileSync(join(outDir, "build.report.json"), JSON.stringify(result, null, 2));
    writeStatus(i.name, { stage: "done", message: "Scene ready", done: true, gaussians: result.splat.gaussians });
    return result;
  } catch (e) {
    writeStatus(i.name, { stage: "error", message: String(e), error: String(e), done: true });
    throw e;
  }
}
