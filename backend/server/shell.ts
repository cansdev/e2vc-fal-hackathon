// server/shell.ts: the room shell that sits BEHIND the MoGe set mesh (ARCHITECTURE 14).
// A single-view mesh has holes wherever one object hid another. Instead of guessing a fill per frame, give
// the holes something real to show: floor + wall planes fitted from the mesh, textured with a CLEAN PLATE
// (the photo with the furniture erased, optionally outpainted past its edges), projected from the photo camera.
import { Document, NodeIO } from "@gltf-transform/core";
import { ALL_EXTENSIONS, KHRMaterialsUnlit } from "@gltf-transform/extensions";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import sharp from "sharp";
import type { Vec3 } from "../shared/scene.js";
import { run, upload } from "./fal.js";

export interface ShellOptions {
  outpaint?: { left?: number; right?: number; top?: number; bottom?: number } | false; // pixels; default 300/300/80/220
  eraser?: "bria" | "object-removal";   // default bria
  clearanceM?: number;                  // a surface this far in front of the shell is "furniture"; default 0.2
  maskDilatePx?: number;                // default 16 (also swallows the furniture's contact shadows)
  gridCols?: number;                    // shell mesh resolution; default 240
}

export interface ShellContext {
  outDir: string;
  plateUrl: string;
  plateFile: string;                    // local copy of the plate
  W: number; H: number;                 // plate size in pixels
  pos: Float32Array;                    // WORLD-space vertices of the full-resolution MoGe mesh
  uv: Float32Array;                     // their plate coordinates (v down)
  cam: Vec3;                            // photo camera position, world
  R: number[];                          // camera -> world rotation, row-major 3x3
  fxN: number; fyN: number;             // focal lengths normalised by plate width / height
  fetchAsset: (url: string, ext: string) => Promise<string>;
  rand: () => number;                   // seeded
}

interface Plane { n: Vec3; c: number } // n.p + c = 0, the room interior (and the camera) on the positive side

const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const round = (x: number, d = 3) => Number(x.toFixed(d));

/** Vertical wall planes: RANSAC lines in the XZ plane over vertices between ankle and ceiling height.
 *  A wall must be tall and wide (so a sofa back does not qualify) and must leave the subject room to stand. */
function fitWalls(pos: Float32Array, cam: Vec3, rand: () => number) {
  let pts: [number, number, number][] = []; // x, z, y
  const n = pos.length / 3;
  const stride = Math.max(1, Math.floor(n / 150_000));
  for (let i = 0; i < n; i += stride) {
    const y = pos[i * 3 + 1];
    if (y > 0.25 && y < 2.8) pts.push([pos[i * 3], pos[i * 3 + 2], y]);
  }
  const total = pts.length;
  const walls: (Plane & { inlierShare: number; heightM: number; widthM: number })[] = [];
  for (let w = 0; w < 4 && pts.length > 1000; w++) {
    let best = { nx: 0, nz: 0, c: 0, count: 0 };
    for (let it = 0; it < 1500; it++) {
      const a = pts[Math.floor(rand() * pts.length)], b = pts[Math.floor(rand() * pts.length)];
      const dx = b[0] - a[0], dz = b[1] - a[1], len = Math.hypot(dx, dz);
      if (len < 0.5) continue;
      let nx = -dz / len, nz = dx / len, c = -(nx * a[0] + nz * a[1]);
      if (nx * cam[0] + nz * cam[2] + c < 0) { nx = -nx; nz = -nz; c = -c; }
      if (c < 0.8 || nx * cam[0] + nz * cam[2] + c < 1) continue; // must not cut through the subject or the camera
      let count = 0;
      for (let k = 0; k < pts.length; k += 4) if (Math.abs(nx * pts[k][0] + nz * pts[k][1] + c) < 0.06) count++;
      if (count > best.count) best = { nx, nz, c, count };
    }
    if (best.count === 0) break;
    // Refit on inliers (total least squares in 2D), then measure the extent of the wall.
    const inl = pts.filter((p) => Math.abs(best.nx * p[0] + best.nz * p[1] + best.c) < 0.08);
    let mx = 0, mz = 0;
    for (const p of inl) { mx += p[0]; mz += p[1]; }
    mx /= inl.length; mz /= inl.length;
    let sxx = 0, sxz = 0, szz = 0;
    for (const p of inl) { sxx += (p[0] - mx) ** 2; sxz += (p[0] - mx) * (p[1] - mz); szz += (p[1] - mz) ** 2; }
    const theta = 0.5 * Math.atan2(2 * sxz, sxx - szz); // direction of the line
    let nx = -Math.sin(theta), nz = Math.cos(theta), c = -(nx * mx + nz * mz);
    if (nx * cam[0] + nz * cam[2] + c < 0) { nx = -nx; nz = -nz; c = -c; }
    const ys = inl.map((p) => p[2]).sort((p, q) => p - q);
    const along = inl.map((p) => p[0] * nz - p[1] * nx).sort((p, q) => p - q);
    const q = (arr: number[], f: number) => arr[Math.floor((arr.length - 1) * f)];
    const heightM = q(ys, 0.95) - q(ys, 0.05), widthM = q(along, 0.97) - q(along, 0.03);
    const share = inl.length / total;
    pts = pts.filter((p) => Math.abs(nx * p[0] + nz * p[1] + c) >= 0.15);
    if (share < 0.06) break; // nothing substantial left
    if (heightM >= 1.4 && widthM >= 2 && c >= 0.8) walls.push({ n: [nx, 0, nz], c, inlierShare: round(share), heightM: round(heightM, 2), widthM: round(widthM, 2) });
  }
  return walls;
}

/** Where the ray o + t*dir leaves the room: t in units of |dir| (Infinity if never), and which plane it hits. */
function exit(planes: Plane[], o: Vec3, dir: Vec3) {
  let t = Infinity, plane = -1;
  for (let i = 0; i < planes.length; i++) {
    const nd = dot(planes[i].n, dir);
    if (nd > -1e-9) continue; // not heading toward this plane
    const tp = -(dot(planes[i].n, o) + planes[i].c) / nd;
    if (tp > 0 && tp < t) { t = tp; plane = i; }
  }
  return { t, plane };
}
const exitT = (planes: Plane[], o: Vec3, dir: Vec3) => exit(planes, o, dir).t;

function dilate(mask: Uint8Array, W: number, H: number, r: number) {
  const tmp = new Uint8Array(mask.length), out = new Uint8Array(mask.length);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    let v = 0;
    for (let k = Math.max(0, x - r); k <= Math.min(W - 1, x + r) && !v; k++) v = mask[y * W + k];
    tmp[y * W + x] = v;
  }
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    let v = 0;
    for (let k = Math.max(0, y - r); k <= Math.min(H - 1, y + r) && !v; k++) v = tmp[k * W + x];
    out[y * W + x] = v;
  }
  return out;
}

export async function buildShell(ctx: ShellContext, opt: ShellOptions = {}) {
  const { W, H, pos, uv, cam, R } = ctx;
  const clearance = opt.clearanceM ?? 0.2;
  const dir = join(ctx.outDir, "shell");
  mkdirSync(dir, { recursive: true });

  // 1. The room: floor + walls.
  const walls = fitWalls(pos, cam, ctx.rand);
  const planes: Plane[] = [{ n: [0, 1, 0], c: 0 }, ...walls];

  // 2. Furniture mask, from geometry: a plate pixel is furniture when its surface sits clearly in front of
  //    the room shell along the photo camera's ray.
  let mask = new Uint8Array(W * H);
  for (let i = 0; i < pos.length / 3; i++) {
    const d: Vec3 = [pos[i * 3] - cam[0], pos[i * 3 + 1] - cam[1], pos[i * 3 + 2] - cam[2]];
    const { t, plane } = exit(planes, cam, d);
    if (plane < 0) continue;
    // Height above the surface the ray would hit: 6 cm over the floor (above its noise, below a chair foot),
    // `clearance` off a wall (so a radiator or a sill stays part of the wall).
    const off = (t - 1) * Math.abs(dot(planes[plane].n, d));
    if (off <= (plane === 0 ? 0.06 : clearance)) continue;
    const px = Math.min(W - 1, Math.floor(uv[i * 2] * W)), py = Math.min(H - 1, Math.floor(uv[i * 2 + 1] * H));
    mask[py * W + px] = 255;
  }
  mask = dilate(mask, W, H, opt.maskDilatePx ?? 16);
  const maskShare = mask.reduce((a, v) => a + (v ? 1 : 0), 0) / mask.length;
  const maskFile = join(dir, "mask.png");
  await sharp(mask, { raw: { width: W, height: H, channels: 1 } }).png().toFile(maskFile);

  // 3. Clean plate: erase the masked furniture, then paste ONLY the masked area back onto the original, so
  //    every unmasked pixel is untouched and the two textures agree exactly at hole edges.
  const maskUrl = await upload(maskFile, "image/png");
  const eraser = opt.eraser ?? "bria";
  const erasedUrl = eraser === "bria"
    ? (await run<{ image: { url: string } }>("set_clean", "fal-ai/bria/eraser", { image_url: ctx.plateUrl, mask_url: maskUrl, mask_type: "automatic" })).data.image.url
    : (await run<{ images: { url: string }[] }>("set_clean", "fal-ai/object-removal/mask", { image_url: ctx.plateUrl, mask_url: maskUrl, mask_expansion: 0, model: "best_quality" })).data.images[0].url;
  const rgb = (file: string) => sharp(file).resize(W, H, { fit: "fill" }).removeAlpha().toColourspace("srgb").raw().toBuffer();
  const [erasedRaw, origRaw] = [await rgb(await ctx.fetchAsset(erasedUrl, ".png")), await rgb(ctx.plateFile)];
  const feather = await sharp(mask, { raw: { width: W, height: H, channels: 1 } }).blur(2).extractChannel(0).raw().toBuffer();
  if (erasedRaw.length !== W * H * 3 || origRaw.length !== W * H * 3 || feather.length !== W * H) throw new Error("clean plate: unexpected image buffer sizes");
  const blended = Buffer.alloc(W * H * 3);
  for (let i = 0; i < W * H; i++) {
    const a = feather[i] / 255;
    for (let k = 0; k < 3; k++) blended[i * 3 + k] = Math.round(origRaw[i * 3 + k] * (1 - a) + erasedRaw[i * 3 + k] * a);
  }
  const clean = await sharp(blended, { raw: { width: W, height: H, channels: 3 } }).png().toBuffer();
  const cleanFile = join(dir, "clean.png");
  writeFileSync(cleanFile, clean);

  // 4. Outpaint the clean (empty) room so the shell reaches past the photo's edges. Outpainting keeps the
  //    focal length in pixels and only moves the principal point, so the projection below stays exact.
  const pad = opt.outpaint === false ? { left: 0, right: 0, top: 0, bottom: 0 }
    : { left: opt.outpaint?.left ?? 300, right: opt.outpaint?.right ?? 300, top: opt.outpaint?.top ?? 80, bottom: opt.outpaint?.bottom ?? 220 };
  const EW = W + pad.left + pad.right, EH = H + pad.top + pad.bottom;
  let texture = clean;
  if (EW !== W || EH !== H) {
    const { data } = await run<{ images: { url: string }[] }>("set_outpaint", "fal-ai/flux-2-pro/outpaint", {
      image_url: await upload(cleanFile, "image/png"),
      expand_left: pad.left, expand_right: pad.right, expand_top: pad.top, expand_bottom: pad.bottom,
      mode: "high", output_format: "png",
    });
    const outFile = await ctx.fetchAsset(data.images[0].url, ".png");
    const meta = await sharp(outFile).metadata();
    if (Math.abs(meta.width! / meta.height! - EW / EH) > 0.01) throw new Error(`outpaint returned ${meta.width}x${meta.height}, expected the shape of ${EW}x${EH}`);
    texture = await sharp(outFile).resize(EW, EH, { fit: "fill" }).composite([{ input: clean, left: pad.left, top: pad.top }]).png().toBuffer();
  }
  writeFileSync(join(dir, "plate.png"), texture);
  const jpeg = await sharp(texture).jpeg({ quality: 90 }).toBuffer();

  // 5. Shell mesh: a grid over the (extended) plate; every vertex sits where its camera ray leaves the room,
  //    pushed a little farther so the real mesh always wins where both exist.
  const cols = opt.gridCols ?? 240, rows = Math.round((cols * EH) / EW);
  const fx = ctx.fxN * W, fy = ctx.fyN * H, cx = pad.left + W / 2, cy = pad.top + H / 2;
  const P: number[] = [], UV: number[] = [], remap = new Int32Array((cols + 1) * (rows + 1)).fill(-1);
  for (let j = 0; j <= rows; j++) for (let i = 0; i <= cols; i++) {
    const px = (i / cols) * EW, py = (j / rows) * EH;
    const dc: Vec3 = [(px - cx) / fx, -(py - cy) / fy, -1];
    const d: Vec3 = [R[0] * dc[0] + R[1] * dc[1] + R[2] * dc[2], R[3] * dc[0] + R[4] * dc[1] + R[5] * dc[2], R[6] * dc[0] + R[7] * dc[1] + R[8] * dc[2]];
    const len = Math.hypot(d[0], d[1], d[2]);
    let t = exitT(planes, cam, d);
    if (!Number.isFinite(t) || t * len > 40) continue;
    t += 0.08 / len;
    remap[j * (cols + 1) + i] = P.length / 3;
    P.push(cam[0] + d[0] * t, cam[1] + d[1] * t, cam[2] + d[2] * t);
    UV.push(px / EW, py / EH);
  }
  const I: number[] = [];
  for (let j = 0; j < rows; j++) for (let i = 0; i < cols; i++) {
    const a = remap[j * (cols + 1) + i], b = remap[j * (cols + 1) + i + 1], c = remap[(j + 1) * (cols + 1) + i], e = remap[(j + 1) * (cols + 1) + i + 1];
    if (a < 0 || b < 0 || c < 0 || e < 0) continue;
    I.push(a, c, b, b, c, e);
  }
  const doc = new Document();
  const buffer = doc.createBuffer();
  const material = doc.createMaterial("shell")
    .setBaseColorTexture(doc.createTexture("clean plate").setImage(new Uint8Array(jpeg)).setMimeType("image/jpeg"))
    .setDoubleSided(true).setRoughnessFactor(1).setMetallicFactor(0)
    .setExtension("KHR_materials_unlit", doc.createExtension(KHRMaterialsUnlit).createUnlit());
  const prim = doc.createPrimitive()
    .setAttribute("POSITION", doc.createAccessor().setType("VEC3").setArray(new Float32Array(P)).setBuffer(buffer))
    .setAttribute("TEXCOORD_0", doc.createAccessor().setType("VEC2").setArray(new Float32Array(UV)).setBuffer(buffer))
    .setIndices(doc.createAccessor().setType("SCALAR").setArray(new Uint32Array(I)).setBuffer(buffer))
    .setMaterial(material);
  doc.createScene().addChild(doc.createNode("shell").setMesh(doc.createMesh("shell").addPrimitive(prim)));
  const glb = await new NodeIO().registerExtensions(ALL_EXTENSIONS).writeBinary(doc);
  writeFileSync(join(ctx.outDir, "shell.glb"), glb);

  return {
    glbUrl: "shell.glb",
    report: {
      walls: walls.map((w) => ({ normal: [round(w.n[0]), 0, round(w.n[2])], distanceFromSubjectM: round(w.c, 2), heightM: w.heightM, widthM: w.widthM, inlierShare: w.inlierShare })),
      furnitureMaskShare: round(maskShare), eraser, outpaintPx: pad, texture: { width: EW, height: EH },
      mesh: { vertices: P.length / 3, triangles: I.length / 3, bytes: glb.byteLength },
    },
  };
}
