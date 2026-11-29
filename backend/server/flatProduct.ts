// server/flatProduct.ts: one photo of a FLAT printed product (sticker sheet, poster, card, label) -> products/<id>/.
// Image-to-3D models (server/product.ts) repaint the print and garble its small text. A flat product needs no
// invented shape, so here the only model call cleans the print, and the 3D part is exact:
//   1. corners     find the sheet's four corners in the photo (bright paper on a darker table), local
//   2. flatten     warp the photo to a front-on rectangle; its true proportions come from the perspective, local
//   3. clean       google/nano-banana-2.1/edit at 4K: the same sheet as a clean, evenly lit, sharp scan
//                  (the ONE paid call; through fal.ts, so the same photo is never paid for twice)
//   4. card        a thin upright card with the print on its front, white back and edges, local
//   5. optimise, proxy, references: the same steps as every product (prepareModel, productRefs)
// The product's reference for the finish is the print itself, face on (refs/print.png, product.json "reference").
//
// Usage: npm run stage -- flatProduct "@products/<id>/input.json"
//        input: { "id": "sticker-sheet", "name": "sticker sheet", "photo": "products/sticker-sheet/photo.jpg",
//                 "realSizeM": 0.2, "notes": "- a blue square sticker: \"hello\"\n- ..." }
//        "print": a front-on picture instead of "photo" skips steps 1 to 3 (free); "clean": false skips step 3.
import { Document, NodeIO } from "@gltf-transform/core";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import sharp from "sharp";
import { run, upload } from "./fal.js";
import { productRefs } from "./postprocess/productRefs.js";
import { prepareModel } from "./product.js";
import { fetchAsset } from "./set.js";

type P2 = [number, number];
export interface FlatProductInput {
  id: string;                      // folder name under products/
  name?: string;
  photo?: string;                  // a photo of the sheet lying on a darker surface, all of it (or nearly) in frame
  print?: string;                  // OR a front-on picture of the print: no corners, no flattening, no model call
  realSizeM: number;               // the sheet's longest side, in metres
  notes?: string;                  // what is printed on it, one line per element with its exact text; keeps small text right
  corners?: [P2, P2, P2, P2];      // top left, top right, bottom right, bottom left, in photo pixels; found if omitted
  ratio?: number;                  // height / width of the real sheet; measured from the perspective if omitted
  clean?: boolean;                 // default true; false keeps the flattened photo as the print (free)
  textureSize?: number;            // default 2048
  thickness?: number;              // share of the longest side, default 0.006
}

export const CLEAN = "google/nano-banana-2.1/edit";
const RATIOS = ["21:9", "16:9", "3:2", "4:3", "5:4", "1:1", "4:5", "3:4", "2:3", "9:16"] as const;
const round = (x: number, d = 3) => Number(x.toFixed(d));

function status(id: string, s: Record<string, unknown>) {
  const file = join("products", id, "status.json");
  const prev = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  writeFileSync(file, JSON.stringify({ ...prev, ...s, updatedAt: new Date().toISOString() }, null, 2));
}

// ---------------------------------------------------------------- 1. corners
/** A line through boundary points, tolerant of outliers (glare, a shadow, the far end of a neighbouring edge):
 *  the pair of points most others agree with, then least squares over those. Returned as a*x + b*y = c. */
function fitLine(pts: P2[]) {
  if (pts.length < 8) return null;
  let best: P2[] = [];
  for (let k = 0; k < 400; k++) {
    const p = pts[(k * 7919) % pts.length], q = pts[(k * 104729 + 13) % pts.length];
    const dx = q[0] - p[0], dy = q[1] - p[1], len = Math.hypot(dx, dy);
    if (len < 20) continue;
    const a = -dy / len, b = dx / len, c = a * p[0] + b * p[1];
    const inl = pts.filter((r) => Math.abs(a * r[0] + b * r[1] - c) < 2.5);
    if (inl.length > best.length) best = inl;
  }
  if (best.length < 8) return null;
  const mx = best.reduce((s, p) => s + p[0], 0) / best.length, my = best.reduce((s, p) => s + p[1], 0) / best.length;
  let sxx = 0, sxy = 0, syy = 0;
  for (const p of best) { sxx += (p[0] - mx) ** 2; sxy += (p[0] - mx) * (p[1] - my); syy += (p[1] - my) ** 2; }
  const th = 0.5 * Math.atan2(2 * sxy, sxx - syy), dx = Math.cos(th), dy = Math.sin(th); // direction of the line
  return { a: -dy, b: dx, c: -dy * mx + dx * my, share: best.length / pts.length };
}
const meet = (l: { a: number; b: number; c: number }, m: { a: number; b: number; c: number }): P2 => {
  const d = l.a * m.b - l.b * m.a;
  return [(l.c * m.b - l.b * m.c) / d, (l.a * m.c - l.c * m.a) / d];
};

/** The sheet's corners: the bright region around the picture's middle, its outline per row and per column,
 *  one line per side. A corner may lie a little outside the photo (a sheet cut off by the frame). */
export async function sheetCorners(photo: string): Promise<[P2, P2, P2, P2]> {
  const { data, info } = await sharp(photo).rotate().greyscale().blur(2).raw().toBuffer({ resolveWithObject: true });
  const w = info.width, h = info.height, n = w * h;
  // Otsu threshold between the table and the paper.
  const hist = new Float64Array(256);
  for (let i = 0; i < n; i++) hist[data[i]]++;
  let sum = 0; for (let v = 0; v < 256; v++) sum += v * hist[v];
  let wB = 0, sB = 0, top = 0, T = 128;
  for (let v = 0; v < 256; v++) {
    wB += hist[v]; if (!wB) continue;
    const wF = n - wB; if (!wF) break;
    sB += v * hist[v];
    const between = wB * wF * (sB / wB - (sum - sB) / wF) ** 2;
    if (between > top) { top = between; T = v; }
  }
  // The paper: bright pixels connected to a bright seed near the middle (prints inside it are holes, which is fine).
  const on = (i: number) => data[i] > T, seen = new Uint8Array(n), stack: number[] = [];
  for (const [sx, sy] of [[0.5, 0.5], [0.5, 0.2], [0.5, 0.8], [0.25, 0.5], [0.75, 0.5], [0.3, 0.3], [0.7, 0.7], [0.5, 0.1], [0.5, 0.9]]) {
    const i = Math.round(sy * (h - 1)) * w + Math.round(sx * (w - 1));
    if (on(i) && !seen[i]) { seen[i] = 1; stack.push(i); }
  }
  if (!stack.length) throw new Error("no bright sheet found near the middle of the photo; give \"corners\" in the input");
  const x0 = new Int32Array(h).fill(w), x1 = new Int32Array(h).fill(-1), y0 = new Int32Array(w).fill(h), y1 = new Int32Array(w).fill(-1);
  while (stack.length) {
    const i = stack.pop()!, x = i % w, y = (i / w) | 0;
    if (x < x0[y]) x0[y] = x; if (x > x1[y]) x1[y] = x; if (y < y0[x]) y0[x] = y; if (y > y1[x]) y1[x] = y;
    if (x > 0 && !seen[i - 1] && on(i - 1)) { seen[i - 1] = 1; stack.push(i - 1); }
    if (x < w - 1 && !seen[i + 1] && on(i + 1)) { seen[i + 1] = 1; stack.push(i + 1); }
    if (y > 0 && !seen[i - w] && on(i - w)) { seen[i - w] = 1; stack.push(i - w); }
    if (y < h - 1 && !seen[i + w] && on(i + w)) { seen[i + w] = 1; stack.push(i + w); }
  }
  // Outline points, leaving out the photo's own border (where the sheet runs out of frame).
  const L: P2[] = [], R: P2[] = [], U: P2[] = [], D: P2[] = [];
  for (let y = 2; y < h - 2; y += 3) { if (x1[y] < 0) continue; if (x0[y] > 1) L.push([x0[y], y]); if (x1[y] < w - 2) R.push([x1[y], y]); }
  for (let x = 2; x < w - 2; x += 3) { if (y1[x] < 0) continue; if (y0[x] > 1) U.push([x, y0[x]]); if (y1[x] < h - 2) D.push([x, y1[x]]); }
  const [l, r, u, d] = [L, R, U, D].map(fitLine);
  if (!l || !r || !u || !d) throw new Error("could not find the sheet's four sides; give \"corners\" in the input");
  return [meet(u, l), meet(u, r), meet(d, r), meet(d, l)];
}

/** Height / width of the real rectangle behind four photographed corners (Zhang and He, "Whiteboard scanning"),
 *  with the lens axis taken as the middle of the photo. */
function sheetRatio([tl, tr, br, bl]: [P2, P2, P2, P2], w: number, h: number) {
  const u0 = w / 2, v0 = h / 2, H = (p: P2) => [p[0], p[1], 1];
  const cross = (a: number[], b: number[]) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]], dot = (a: number[], b: number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const m1 = H(tl), m2 = H(tr), m3 = H(bl), m4 = H(br);
  const k2 = dot(cross(m1, m4), m3) / dot(cross(m2, m4), m3), k3 = dot(cross(m1, m4), m2) / dot(cross(m3, m4), m2);
  const n2 = m2.map((v, i) => k2 * v - m1[i]), n3 = m3.map((v, i) => k3 * v - m1[i]);
  const flat = Math.abs(n2[2]) < 1e-6 || Math.abs(n3[2]) < 1e-6; // photographed straight on: no perspective to measure
  const f2 = flat ? Infinity : -((n2[0] * n3[0] - (n2[0] * n3[2] + n2[2] * n3[0]) * u0 + n2[2] * n3[2] * u0 * u0) + (n2[1] * n3[1] - (n2[1] * n3[2] + n2[2] * n3[1]) * v0 + n2[2] * n3[2] * v0 * v0)) / (n2[2] * n3[2]);
  const q = (v: number[]) => (Number.isFinite(f2) && f2 > 0 ? ((v[0] - u0 * v[2]) ** 2 + (v[1] - v0 * v[2]) ** 2) / f2 + v[2] ** 2 : v[0] ** 2 + v[1] ** 2);
  const ratio = Math.sqrt(q(n3) / q(n2));
  if (!(ratio > 0.2 && ratio < 5)) throw new Error("the sheet's proportions could not be measured; give \"ratio\" (height / width) in the input");
  return ratio;
}

// ---------------------------------------------------------------- 2. flatten
/** Warp the photo so the four corners become a W x H rectangle (bicubic). Pixels outside the photo take the paper's colour. */
async function flatten(photo: string, [tl, tr, br, bl]: [P2, P2, P2, P2], W: number, H: number, out: string) {
  const { data, info } = await sharp(photo).rotate().removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const w = info.width, h = info.height, ch = info.channels;
  // Homography from the rectangle (u, v in 0..1) to photo pixels: eight unknowns, four corner pairs.
  const M: number[][] = [];
  for (const [u, v, [x, y]] of [[0, 0, tl], [1, 0, tr], [1, 1, br], [0, 1, bl]] as [number, number, P2][]) { M.push([u, v, 1, 0, 0, 0, -u * x, -v * x, x]); M.push([0, 0, 0, u, v, 1, -u * y, -v * y, y]); }
  for (let i = 0; i < 8; i++) {
    let p = i; for (let r = i + 1; r < 8; r++) if (Math.abs(M[r][i]) > Math.abs(M[p][i])) p = r;
    [M[i], M[p]] = [M[p], M[i]];
    for (let r = 0; r < 8; r++) if (r !== i) { const f = M[r][i] / M[i][i]; for (let c = i; c <= 8; c++) M[r][c] -= f * M[i][c]; }
  }
  const g = M.map((r, i) => r[8] / r[i]);
  const at = (u: number, v: number): P2 => { const d = g[6] * u + g[7] * v + 1; return [(g[0] * u + g[1] * v + g[2]) / d, (g[3] * u + g[4] * v + g[5]) / d]; };
  // The paper's colour: the median of the sheet's brightest tenth, sampled sparsely inside it.
  const samples: number[][] = [];
  for (let j = 0; j < 40; j++) for (let i = 0; i < 40; i++) { const [x, y] = at((i + 0.5) / 40, (j + 0.5) / 40).map(Math.round); if (x >= 0 && y >= 0 && x < w && y < h) { const o = (y * w + x) * ch; samples.push([data[o], data[o + 1], data[o + 2]]); } }
  samples.sort((a, b) => b[0] + b[1] + b[2] - (a[0] + a[1] + a[2]));
  const paper = samples[Math.floor(samples.length * 0.05)] ?? [235, 235, 235];
  const cub = (t: number) => { const a = -0.5, t2 = t * t, t3 = t2 * t; return [a * t3 - 2 * a * t2 + a * t, (a + 2) * t3 - (a + 3) * t2 + 1, -(a + 2) * t3 + (2 * a + 3) * t2 - a * t, -a * t3 + a * t2]; };
  const o = Buffer.alloc(W * H * 3);
  for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) {
    const [px, py] = at((i + 0.5) / W, (j + 0.5) / H), x = px - 0.5, y = py - 0.5, xi = Math.floor(x), yi = Math.floor(y), wx = cub(x - xi), wy = cub(y - yi);
    for (let k = 0; k < 3; k++) {
      let s = 0;
      for (let b = 0; b < 4; b++) for (let a = 0; a < 4; a++) {
        const xx = xi - 1 + a, yy = yi - 1 + b;
        s += (xx < 0 || yy < 0 || xx >= w || yy >= h ? paper[k] : data[(yy * w + xx) * ch + k]) * wx[a] * wy[b];
      }
      o[(j * W + i) * 3 + k] = Math.max(0, Math.min(255, Math.round(s)));
    }
  }
  await sharp(o, { raw: { width: W, height: H, channels: 3 } }).png().toFile(out);
}

// ---------------------------------------------------------------- 4. card
/** A thin upright card, W : H like the print, standing on its bottom edge, centred, print toward +Z (the product
 *  convention), so the page's "against" placement turns its face out from a wall or a board (web/product.ts). */
async function card(print: string, out: string, thickness: number) {
  const meta = await sharp(print).metadata(), k = 1 / Math.max(meta.width!, meta.height!);
  const w = meta.width! * k, h = meta.height! * k, x = w / 2, z = thickness / 2;
  const doc = new Document(), buffer = doc.createBuffer();
  const acc = (type: "VEC3" | "VEC2" | "SCALAR", array: Float32Array | Uint16Array) => doc.createAccessor().setType(type).setArray(array).setBuffer(buffer);
  const texture = doc.createTexture("print").setImage(readFileSync(print)).setMimeType(/\.jpe?g$/i.test(print) ? "image/jpeg" : "image/png");
  const front = doc.createPrimitive().setMaterial(doc.createMaterial("print").setBaseColorTexture(texture).setMetallicFactor(0).setRoughnessFactor(0.85))
    .setAttribute("POSITION", acc("VEC3", new Float32Array([-x, 0, z, x, 0, z, x, h, z, -x, h, z])))
    .setAttribute("NORMAL", acc("VEC3", new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1])))
    .setAttribute("TEXCOORD_0", acc("VEC2", new Float32Array([0, 1, 1, 1, 1, 0, 0, 0]))) // glTF: the picture's top left is 0, 0
    .setIndices(acc("SCALAR", new Uint16Array([0, 1, 2, 0, 2, 3])));
  // Back and the four edges, plain paper; each face is four corners, counter-clockwise seen from outside.
  const faces: { n: number[]; p: number[][] }[] = [
    { n: [0, 0, -1], p: [[x, 0, -z], [-x, 0, -z], [-x, h, -z], [x, h, -z]] },
    { n: [1, 0, 0], p: [[x, 0, z], [x, 0, -z], [x, h, -z], [x, h, z]] },
    { n: [-1, 0, 0], p: [[-x, 0, -z], [-x, 0, z], [-x, h, z], [-x, h, -z]] },
    { n: [0, 1, 0], p: [[-x, h, z], [x, h, z], [x, h, -z], [-x, h, -z]] },
    { n: [0, -1, 0], p: [[-x, 0, -z], [x, 0, -z], [x, 0, z], [-x, 0, z]] },
  ];
  const pos: number[] = [], nor: number[] = [], idx: number[] = [];
  faces.forEach((f, i) => { for (const p of f.p) { pos.push(...p); nor.push(...f.n); } idx.push(i * 4, i * 4 + 1, i * 4 + 2, i * 4, i * 4 + 2, i * 4 + 3); });
  const rest = doc.createPrimitive().setMaterial(doc.createMaterial("paper").setBaseColorFactor([0.96, 0.96, 0.95, 1]).setMetallicFactor(0).setRoughnessFactor(0.9))
    .setAttribute("POSITION", acc("VEC3", new Float32Array(pos))).setAttribute("NORMAL", acc("VEC3", new Float32Array(nor))).setIndices(acc("SCALAR", new Uint16Array(idx)));
  doc.createScene("card").addChild(doc.createNode("card").setMesh(doc.createMesh("card").addPrimitive(front).addPrimitive(rest)));
  await new NodeIO().write(out, doc);
}

/** The words sent with the flattened photo. Nothing about this particular sheet except its name and the notes. */
export function cleanPrompt(name: string, notes?: string) {
  return `This is a phone photo of a printed ${name}, already straightened to a front-on view. Recreate it as a perfectly clean, flat, front-on, high-resolution scan of the same sheet: a pure, evenly lit paper background that fills the whole frame, with no shadows, no glare, no grey gradients and no table visible; razor-sharp print.
Keep every printed element exactly where it is, at the same size, rotation, outline shape, colours and artwork. Keep all printed text exactly, letter for letter, in the same fonts.${notes?.trim() ? `\nWhat is printed on it:\n${notes.trim()}` : ""}
Keep the print's own texture (halftone dots, grain). Do not add, remove, move, redraw in another style or re-letter anything.`;
}

export async function flatProduct(i: FlatProductInput) {
  if (!/^[\w-]+$/.test(i.id)) throw new Error("id: letters, digits, - and _ only");
  if (!(i.realSizeM >= 0.01 && i.realSizeM <= 10)) throw new Error("realSizeM: the longest side in metres, 0.01 to 10");
  if (!i.photo && !i.print) throw new Error("give \"photo\" (a photo of the sheet) or \"print\" (a front-on picture of it)");
  const dir = join("products", i.id), name = i.name ?? i.id;
  mkdirSync(dir, { recursive: true });
  status(i.id, { id: i.id, name, realSizeM: i.realSizeM, done: false, error: null, stage: "flatten", message: "Finding the sheet in the photo and flattening it" });
  try {
    const calls: { endpoint: string; requestId: string; seconds: number; cached: boolean }[] = [];
    let source = i.print ?? "", ratio = i.ratio, corners: [P2, P2, P2, P2] | undefined;
    if (!i.print) {
      const upright = join(dir, "photo-upright.jpg");
      await sharp(i.photo!).rotate().jpeg({ quality: 95 }).toFile(upright);
      const meta = await sharp(upright).metadata();
      corners = i.corners ?? await sheetCorners(upright);
      ratio ??= sheetRatio(corners, meta.width!, meta.height!);
      // About the photo's own resolution of the sheet: its longer horizontal side, in pixels.
      const side = (a: P2, b: P2) => Math.hypot(a[0] - b[0], a[1] - b[1]);
      const W = Math.round(Math.min(2048, Math.max(1024, Math.max(side(corners[0], corners[1]), side(corners[3], corners[2])))));
      source = join(dir, "flattened.png");
      await flatten(upright, corners, W, Math.round(W * ratio), source);
      if (i.clean !== false) {
        status(i.id, { stage: "clean", message: "Cleaning the print with Nano Banana 2.1 (the one model call)" });
        // The nearest output shape the model offers; the result is stretched back to the measured proportions.
        const aspect = RATIOS.reduce((best, r) => { const [a, b] = r.split(":").map(Number); const [c, d] = best.split(":").map(Number); return Math.abs(Math.log(b / a / ratio!)) < Math.abs(Math.log(d / c / ratio!)) ? r : best; });
        const out = await run<{ images: { url: string }[] }>("product_print", CLEAN, {
          prompt: cleanPrompt(name, i.notes), image_urls: [await upload(source, "image/png")], resolution: "4K", aspect_ratio: aspect, output_format: "png", thinking_level: "high", num_images: 1, seed: 1,
        });
        if (!out.data.images?.[0]?.url) throw new Error("Nano Banana 2.1 returned no image");
        calls.push({ endpoint: CLEAN, requestId: out.requestId, seconds: round(out.seconds, 1), cached: out.cached });
        source = await fetchAsset(out.data.images[0].url, ".png");
      }
    }
    // The print at full size (products/<id>/print.jpeg), in the sheet's true proportions.
    const m = await sharp(source).metadata();
    ratio ??= m.height! / m.width!;
    const PW = Math.min(m.width!, 3584), print = join(dir, "print.jpeg");
    await sharp(source).resize(PW, Math.round(PW * ratio), { fit: "fill", kernel: "lanczos3" }).jpeg({ quality: 95, chromaSubsampling: "4:4:4" }).toFile(print);

    status(i.id, { stage: "optimise", message: "Building the card and its grey proxy" });
    const tex = i.textureSize ?? 2048, texture = join(dir, "texture.jpg"), sourceGlb = join(dir, "source.glb");
    const k = Math.min(1, tex / Math.max(PW, PW * ratio));
    await sharp(print).resize(Math.round(PW * k), Math.round(PW * ratio * k), { fit: "fill" }).jpeg({ quality: 93, chromaSubsampling: "4:4:4" }).toFile(texture);
    await card(texture, sourceGlb, i.thickness ?? 0.006);
    const model = await prepareModel({ glb: sourceGlb, outDir: dir, textureSize: tex });

    const info: Record<string, unknown> = {
      id: i.id, name, glb: "model.glb", proxy: "proxy.glb", source: "source.glb", flat: true, realSizeM: i.realSizeM,
      ...(i.print ? {} : { photo: "photo-upright.jpg", flattened: "flattened.png", corners: corners!.map((c) => c.map((v) => round(v, 1))), heightOverWidth: round(ratio, 4) }),
      print: "print.jpeg", ...(i.notes?.trim() ? { notes: i.notes.trim() } : {}), model, calls,
    };
    writeFileSync(join(dir, "product.json"), JSON.stringify(info, null, 2));


    status(i.id, { stage: "references", message: "Rendering the reference pictures" });
    try {
      await productRefs({ glb: join(dir, "model.glb"), out: join(dir, "refs"), size: 1024 });
      // The finish's product picture: the print itself, face on, on a white square with a hairline round the sheet.
      const A = 1536, hh = ratio >= 1 ? 1440 : Math.round(1440 * ratio), ww = ratio >= 1 ? Math.round(1440 / ratio) : 1440;
      const art = await sharp(print).resize(ww, hh, { fit: "fill" }).extend({ top: 2, bottom: 2, left: 2, right: 2, background: "#d9d9d9" }).png().toBuffer();
      await sharp({ create: { width: A, height: A, channels: 3, background: "#ffffff" } }).composite([{ input: art, gravity: "centre" }]).png().toFile(join(dir, "refs", "print.png"));
      info.reference = "refs/print.png";
      info.thumb = "refs/front.png";
      writeFileSync(join(dir, "product.json"), JSON.stringify(info, null, 2));
    } catch (e) { console.error("reference renders failed (the product is still usable):", e); }
    status(i.id, { done: true, stage: "done", message: "Product ready" });
    return info;
  } catch (e) {
    status(i.id, { done: true, stage: "error", error: String(e instanceof Error ? e.message : e) });
    throw e;
  }
}
