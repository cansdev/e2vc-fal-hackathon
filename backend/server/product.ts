// server/product.ts: one photo of a real product -> products/<id>/, a mesh that can stand in any scene.
//   1. cut-out     fal-ai/birefnet/v2 keeps the product's own pixels and drops the background
//   2. frame       crop to the product, pad, square, on white (what the 3D model wants: one object, filling the frame)
//   3. mesh        fal-ai/hyper3d/rodin/v2.5 (Hyper3D Rodin V2.5 Image to 3D), GLB with PBR material ($0.40)
//   4. optimise    simplify to ~40k triangles, textures to 1024 px, and NORMALISE: bottom centre at the origin,
//                  Y up, longest side = 1, front toward +Z. A scene then only needs position, turn and size.
//   5. proxy       the same mesh, grey and ~5k triangles, for the grey-box render
//   6. references  clean renders on white (postprocess/productRefs.ts), for the finish
// Paid steps are 1 and 3; both go through fal.ts, so the same photo is never paid for twice.
//
// Usage: npm run stage -- product "@products/<id>/input.json"     (the scene page writes that file)
//        input: { "id": "kettle", "name": "Blue kettle", "photo": "inputs/kettle.jpg", "realSizeM": 0.24 }
import { Document, getBounds, NodeIO } from "@gltf-transform/core";
import { ALL_EXTENSIONS } from "@gltf-transform/extensions";
import { clearNodeTransform, dedup, flatten, join as joinMeshes, prune, simplify, textureCompress, weld } from "@gltf-transform/functions";
import { MeshoptDecoder, MeshoptEncoder, MeshoptSimplifier } from "meshoptimizer";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import sharp, { type Sharp } from "sharp";
import {
  EP,
  type FalFile,
  type RodinMaterial,
  type RodinQualityMeshOption,
  type RodinTier,
  type SubjectRodinInput,
  type SubjectRodinOutput,
} from "./endpoints.js";
import { run, upload } from "./fal.js";
import { productRefs } from "./postprocess/productRefs.js";
import { fetchAsset } from "./set.js";

export interface ProductInput {
  id: string;                      // folder name under products/
  name?: string;
  photo: string;                   // local file: JPG, PNG or WEBP
  realSizeM: number;               // the product's longest side, in metres
  prompt?: string;                 // optional text guidance for Rodin V2.5 (empty = auto-prompt from image)
  tier?: RodinTier;                // default "Gen-2.5-High"
  material?: RodinMaterial;        // default "PBR"
  qualityMeshOption?: RodinQualityMeshOption; // default "50K Triangle"
  textureDelight?: boolean;        // default true: take the photo's lighting out of the textures (the scene page relights)
  previewTris?: number;           // default 40,000
  proxyTris?: number;              // default 5,000
  references?: boolean;            // default true; false skips step 6
  cutoutOnly?: boolean;            // stop after step 2: look at framed.png before paying for the mesh
}

const CUTOUT = "fal-ai/birefnet/v2";
const N = 96;                      // silhouette grid for the orientation check
const round = (x: number, d = 3) => Number(x.toFixed(d));

function status(id: string, s: Record<string, unknown>) {
  const file = join("products", id, "status.json");
  const prev = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  writeFileSync(file, JSON.stringify({ ...prev, ...s, updatedAt: new Date().toISOString() }, null, 2));
}

/** Alpha -> the product's bounding box and how much of the picture it covers. */
async function alphaBox(png: string) {
  const { data, info } = await sharp(png).ensureAlpha().extractChannel("alpha").raw().toBuffer({ resolveWithObject: true });
  let x0 = info.width, y0 = info.height, x1 = -1, y1 = -1, n = 0;
  for (let y = 0; y < info.height; y++) for (let x = 0; x < info.width; x++) {
    if (data[y * info.width + x] < 128) continue;
    n++;
    if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  return { left: x0, top: y0, width: x1 - x0 + 1, height: y1 - y0 + 1, cover: n / (info.width * info.height), imageW: info.width, imageH: info.height };
}

/** A silhouette on an N x N grid, scaled to fill it (aspect kept) and centred: comparable between a photo and a mesh. */
export async function maskGrid(image: Sharp, box: { left: number; top: number; width: number; height: number }) {
  const { data, info } = await image.extract(box).resize(N, N, { fit: "contain", background: "#000000", kernel: "nearest" }).raw().toBuffer({ resolveWithObject: true });
  return Uint8Array.from({ length: N * N }, (_, p) => (data[p * info.channels] >= 128 ? 1 : 0)); // sharp may hand back more than one channel

}

/** The mesh seen from the front (+Z) after turning it by `yaw` about Y, with the camera `pitch` above level. */
export function meshGrid(pos: Float32Array[], idx: (Uint32Array | Uint16Array)[], yaw: number, pitch: number) {
  const cy = Math.cos(yaw), sy = Math.sin(yaw), cp = Math.cos(pitch), sp = Math.sin(pitch);
  const flat = pos.map((p) => {
    const o = new Float32Array((p.length / 3) * 2);
    for (let i = 0; i < p.length / 3; i++) {
      const x = p[i * 3] * cy + p[i * 3 + 2] * sy, z = -p[i * 3] * sy + p[i * 3 + 2] * cy, y = p[i * 3 + 1];
      o[i * 2] = x;
      o[i * 2 + 1] = y * cp - z * sp;
    }
    return o;
  });
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const f of flat) for (let i = 0; i < f.length; i += 2) { x0 = Math.min(x0, f[i]); x1 = Math.max(x1, f[i]); y0 = Math.min(y0, f[i + 1]); y1 = Math.max(y1, f[i + 1]); }
  const k = N / Math.max(x1 - x0, y1 - y0), ox = (N - (x1 - x0) * k) / 2, oy = (N - (y1 - y0) * k) / 2;
  const grid = new Uint8Array(N * N);
  flat.forEach((f, m) => {
    const ix = idx[m];
    for (let t = 0; t < ix.length; t += 3) {
      const ax = (f[ix[t] * 2] - x0) * k + ox, ay = (y1 - f[ix[t] * 2 + 1]) * k + oy;
      const bx = (f[ix[t + 1] * 2] - x0) * k + ox, by = (y1 - f[ix[t + 1] * 2 + 1]) * k + oy;
      const cx = (f[ix[t + 2] * 2] - x0) * k + ox, cyy = (y1 - f[ix[t + 2] * 2 + 1]) * k + oy;
      const area = (bx - ax) * (cyy - ay) - (by - ay) * (cx - ax);
      if (Math.abs(area) < 1e-9) continue;
      const u0 = Math.max(0, Math.floor(Math.min(ax, bx, cx))), u1 = Math.min(N - 1, Math.ceil(Math.max(ax, bx, cx)));
      const v0 = Math.max(0, Math.floor(Math.min(ay, by, cyy))), v1 = Math.min(N - 1, Math.ceil(Math.max(ay, by, cyy)));
      for (let v = v0; v <= v1; v++) for (let u = u0; u <= u1; u++) {
        const px = u + 0.5, py = v + 0.5;
        const w0 = ((bx - px) * (cyy - py) - (by - py) * (cx - px)) / area, w1 = ((cx - px) * (ay - py) - (cyy - py) * (ax - px)) / area;
        if (w0 >= 0 && w1 >= 0 && w0 + w1 <= 1) grid[v * N + u] = 1;
      }
    }
  });
  return grid;
}

export const iou = (a: Uint8Array, b: Uint8Array) => {
  let both = 0, either = 0;
  for (let i = 0; i < a.length; i++) { both += a[i] & b[i]; either += a[i] | b[i]; }
  return either ? both / either : 0;
};

/** Which quarter turn about Y makes the mesh, seen from +Z, look most like the photo? Only catches a model
 *  that came back turned by 90 degrees (a front/back mix-up has the same outline, mirrored, and is left to
 *  the turn handle in the page). 0 is kept unless another turn is clearly better. */
export function bestTurn(pos: Float32Array[], idx: (Uint32Array | Uint16Array)[], photo: Uint8Array) {
  const scores = [0, 90, 180, 270].map((deg) => ({
    deg, iou: round(Math.max(...[0, 15, 30].map((p) => iou(meshGrid(pos, idx, (deg * Math.PI) / 180, (p * Math.PI) / 180), photo)))),
  }));
  const best = scores.reduce((a, b) => (b.iou > a.iou ? b : a));
  return { deg: best.iou > scores[0].iou + 0.05 ? best.deg : 0, scores };
}

const io = () => new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({ "meshopt.decoder": MeshoptDecoder, "meshopt.encoder": MeshoptEncoder });
const triangles = (doc: Document) => doc.getRoot().listMeshes().flatMap((m) => m.listPrimitives()).reduce((n, p) => n + (p.getIndices()?.getCount() ?? p.getAttribute("POSITION")!.getCount()) / 3, 0);
const geometry = (doc: Document) => {
  const prims = doc.getRoot().listMeshes().flatMap((m) => m.listPrimitives()).filter((p) => p.getIndices());
  return { pos: prims.map((p) => p.getAttribute("POSITION")!.getArray() as Float32Array), idx: prims.map((p) => p.getIndices()!.getArray() as Uint32Array) };
};

/** Simplify `doc` to about `tris` triangles, with every node transform baked into the vertices. */
async function reduce(doc: Document, tris: number) {
  await MeshoptSimplifier.ready;
  await doc.transform(dedup(), flatten());
  for (const node of doc.getRoot().listNodes()) if (node.getMesh()) clearNodeTransform(node);
  await doc.transform(joinMeshes(), weld());
  const have = triangles(doc);
  if (have > tris) await doc.transform(simplify({ simplifier: MeshoptSimplifier, ratio: tris / have, error: 0.01 }));
  await doc.transform(prune());
}

/** Hang everything under one node that turns the model by `turnDeg`, rests its bottom centre on the origin and
 *  scales its longest side to 1. */
function normalise(doc: Document, turnDeg: number) {
  const scene = doc.getRoot().listScenes()[0];
  const a = (turnDeg * Math.PI) / 180;
  const turn = doc.createNode("turn").setRotation([0, Math.sin(a / 2), 0, Math.cos(a / 2)]);
  for (const child of scene.listChildren()) turn.addChild(child);
  scene.addChild(turn);
  const b = getBounds(scene), size = [b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]], k = 1 / Math.max(...size);
  const unit = doc.createNode("product").setScale([k, k, k]).setTranslation([-((b.min[0] + b.max[0]) / 2) * k, -b.min[1] * k, -((b.min[2] + b.max[2]) / 2) * k]);
  scene.removeChild(turn);
  unit.addChild(turn);
  scene.addChild(unit);
  return size.map((v) => round(v * k, 4));
}

/** Steps 4 and 5, from any GLB. Free and local, so it can be re-run (and tested) without fal. */
export async function prepareModel(i: { glb: string; outDir: string; photoMask?: Uint8Array; previewTris?: number; proxyTris?: number; textureSize?: number }) {
  const doc = await io().read(i.glb);
  const before = triangles(doc);
  await reduce(doc, i.previewTris ?? 40_000);
  // Textures fit inside 1024 px unless the product asks for more (printed text on a flat sheet needs it).
  const tex = Math.min(4096, Math.max(256, Math.round(i.textureSize ?? 1024)));
  await doc.transform(textureCompress({ encoder: sharp, resize: [tex, tex] }));
  const g = geometry(doc), turn = i.photoMask ? bestTurn(g.pos, g.idx, i.photoMask) : { deg: 0, scores: [] };
  const unitSize = normalise(doc, turn.deg);
  await io().write(join(i.outDir, "model.glb"), doc);

  const grey = await io().read(join(i.outDir, "model.glb"));
  for (const m of grey.getRoot().listMaterials()) {
    m.setBaseColorTexture(null).setNormalTexture(null).setMetallicRoughnessTexture(null).setOcclusionTexture(null).setEmissiveTexture(null);
    m.setBaseColorFactor([0.69, 0.69, 0.69, 1]).setMetallicFactor(0).setRoughnessFactor(0.9).setEmissiveFactor([0, 0, 0]);
  }
  // The proxy keeps the wrapper node, so the same position, turn and size place both files.
  const have = triangles(grey), want = i.proxyTris ?? 5_000;
  await MeshoptSimplifier.ready;
  if (have > want) await grey.transform(weld(), simplify({ simplifier: MeshoptSimplifier, ratio: want / have, error: 0.02 }));
  await grey.transform(prune());
  await io().write(join(i.outDir, "proxy.glb"), grey);
  return {
    trianglesIn: before, triangles: triangles(doc), proxyTriangles: triangles(grey), unitSize, turnDeg: turn.deg, turnScores: turn.scores,
    megabytes: round(statSync(join(i.outDir, "model.glb")).size / 1e6, 2),
  };
}

/** Swap an existing product's 3D model for a GLB made elsewhere (e.g. Meshy), FREE and local: the same steps 4
 *  to 6 as a photo-made product (orient against the product's own cut-out if it has one, normalise, simplify,
 *  grey proxy, reference renders). The previous model.glb, proxy.glb and refs/ are kept in previous-<time>/.
 *  Scenes that already hold this product keep their placement: every model is normalised the same way.
 *  Usage: npm run stage -- productGlb '{"id":"stickers-on-a-piece-of-paper-a36986","glb":"../Meshy.glb"}' */
export async function productGlb(i: { id: string; glb: string; name?: string; realSizeM?: number; previewTris?: number; proxyTris?: number }) {
  const dir = join("products", i.id), infoFile = join(dir, "product.json");
  if (!/^[\w-]+$/.test(i.id) || !existsSync(infoFile)) throw new Error(`no product "${i.id}" (products/<id>/product.json)`);
  if (!existsSync(i.glb)) throw new Error(`no file ${i.glb}`);
  const info = JSON.parse(readFileSync(infoFile, "utf8"));
  const keep = join(dir, `previous-${new Date().toISOString().replace(/[:.]/g, "-")}`);
  mkdirSync(keep, { recursive: true });
  for (const f of ["model.glb", "proxy.glb", "product.json"]) if (existsSync(join(dir, f))) copyFileSync(join(dir, f), join(keep, f));
  if (existsSync(join(dir, "refs"))) { mkdirSync(join(keep, "refs"), { recursive: true }); for (const f of readdirSync(join(dir, "refs"))) copyFileSync(join(dir, "refs", f), join(keep, "refs", f)); }
  const source = join(dir, "source.glb");
  copyFileSync(i.glb, source);
  // Orientation from the product's own photo, when there is one.
  let photoMask: Uint8Array | undefined;
  const cutout = info.cutout ? join(dir, info.cutout) : "";
  if (cutout && existsSync(cutout)) photoMask = await maskGrid(sharp(cutout).ensureAlpha().extractChannel("alpha"), await alphaBox(cutout));
  const model = await prepareModel({ glb: source, outDir: dir, photoMask, previewTris: i.previewTris, proxyTris: i.proxyTris });
  const next = { ...info, name: i.name ?? info.name, realSizeM: i.realSizeM ?? info.realSizeM, glb: "model.glb", proxy: "proxy.glb", source: "source.glb", sourceGlbUrl: undefined, sourceFile: basename(i.glb), previous: basename(keep), model };
  writeFileSync(infoFile, JSON.stringify(next, null, 2));
  await productRefs({ glb: join(dir, "model.glb"), out: join(dir, "refs"), size: 1024 });
  next.thumb = "refs/front34R.png";
  writeFileSync(infoFile, JSON.stringify(next, null, 2));
  return next;
}

/** A NEW product from a 3D model made outside the app (the page has already turned .obj / .fbx / .stl / ... into
 *  one GLB, web/modelImport.ts). FREE and local: steps 4 to 6 of a photo-made product.
 *  Usage: npm run stage -- productModel "@products/<id>/input.json"   (the scene page writes that file)
 *         input: { "id": "chair", "name": "Oak chair", "glb": "products/chair/source.glb", "realSizeM": 0.9 } */
export async function productModel(i: { id: string; name?: string; glb: string; realSizeM: number; sourceFile?: string; previewTris?: number; proxyTris?: number; textureSize?: number }) {
  if (!/^[\w-]+$/.test(i.id)) throw new Error("id: letters, digits, - and _ only");
  if (!(i.realSizeM >= 0.01 && i.realSizeM <= 10)) throw new Error("realSizeM: the longest side in metres, 0.01 to 10");
  const dir = join("products", i.id), name = i.name ?? i.id;
  mkdirSync(dir, { recursive: true });
  status(i.id, { id: i.id, name, realSizeM: i.realSizeM, done: false, error: null, stage: "optimise", message: "Making the model light enough for the browser" });
  try {
    const source = join(dir, "source.glb");
    if (join(i.glb) !== source) copyFileSync(i.glb, source);
    const model = await prepareModel({ glb: source, outDir: dir, previewTris: i.previewTris, proxyTris: i.proxyTris, textureSize: i.textureSize });
    const info: Record<string, unknown> = { id: i.id, name, glb: "model.glb", proxy: "proxy.glb", source: "source.glb", sourceFile: i.sourceFile, uploaded: true, realSizeM: i.realSizeM, model };
    writeFileSync(join(dir, "product.json"), JSON.stringify(info, null, 2));
    status(i.id, { stage: "references", message: "Rendering the reference pictures" });
    try {
      await productRefs({ glb: join(dir, "model.glb"), out: join(dir, "refs"), size: 1024 });
      info.thumb = "refs/front34R.png";
      writeFileSync(join(dir, "product.json"), JSON.stringify(info, null, 2));
    } catch (e) { console.error("reference renders failed (the product is still usable):", e); }
    status(i.id, { done: true, stage: "done", message: "Product ready" });
    return info;
  } catch (e) {
    status(i.id, { done: true, stage: "error", error: String(e instanceof Error ? e.message : e) });
    throw e;
  }
}

export async function product(i: ProductInput) {
  if (!/^[\w-]+$/.test(i.id)) throw new Error("id: letters, digits, - and _ only");
  if (!(i.realSizeM >= 0.01 && i.realSizeM <= 10)) throw new Error("realSizeM: the longest side in metres, 0.01 to 10");
  const dir = join("products", i.id), name = i.name ?? i.id;
  mkdirSync(dir, { recursive: true });
  status(i.id, { id: i.id, name, realSizeM: i.realSizeM, done: false, error: null, stage: "cutout", message: "Cutting the product out of the photo" });
  try {
    // Phone photos carry their rotation as a tag; bake it in, and keep the upload small.
    const upright = join(dir, "photo-upright.jpg");
    await sharp(i.photo).rotate().resize(2048, 2048, { fit: "inside", withoutEnlargement: true }).jpeg({ quality: 92 }).toFile(upright);
    const cut = await run<{ image: FalFile }>("product_cutout", CUTOUT,
      { image_url: await upload(upright, "image/jpeg"), model: "General Use (Light)", operating_resolution: "1024x1024", output_format: "png", refine_foreground: true });
    const cutout = join(dir, "cutout.png");
    copyFileSync(await fetchAsset(cut.data.image.url, ".png"), cutout);

    const box = await alphaBox(cutout);
    if (box.cover < 0.01) throw new Error("No object was found in the photo. Use a clear photo of one object.");
    if (box.cover > 0.97) throw new Error("The background could not be separated from the product. Use a photo where the product stands clear of it.");
    // Square, 10% padding all round, on white: the product fills about 80% of the frame.
    const side = Math.round(Math.max(box.width, box.height) * 1.25);
    const framed = join(dir, "framed.png");
    // Two passes: within one sharp pipeline the resize would run BEFORE the composite, whatever the call order.
    const square = await sharp({ create: { width: side, height: side, channels: 3, background: "#ffffff" } })
      .composite([{ input: await sharp(cutout).extract(box).png().toBuffer(), left: Math.round((side - box.width) / 2), top: Math.round((side - box.height) / 2) }])
      .png().toBuffer();
    await sharp(square).resize(1024, 1024).png().toFile(framed);
    const photoMask = await maskGrid(sharp(cutout).ensureAlpha().extractChannel("alpha"), box);

    if (i.cutoutOnly) {
      status(i.id, { done: true, stage: "cutout", message: "Cut-out ready; the 3D model was not made" });
      return { id: i.id, framed, photoCoverage: round(box.cover), box, cutout: { requestId: cut.requestId, seconds: round(cut.seconds, 1), cached: cut.cached } };
    }

    status(i.id, { stage: "mesh", message: "Building the 3D model with Hyper3D Rodin V2.5 (this is the long step)" });
    // Hyper3D Rodin V2.5 Image-to-3D: the framed cut-out on white -> .glb. Its triangle count is cut to
    // previewTris afterwards (prepareModel), so 50K Triangle keeps geometry sharp without a huge download.
    const meshInput: SubjectRodinInput = {
      image_urls: [await upload(framed, "image/png")],
      tier: i.tier ?? "Gen-2.5-High",
      geometry_file_format: "glb",
      material: i.material ?? "PBR",
      quality_mesh_option: i.qualityMeshOption ?? "50K Triangle",
      // Highlights and shadows baked into the textures would fight the room's light and the user's lights
      // (web/lighting.ts): Rodin removes them; the scene lights the product when it renders.
      texture_delight: i.textureDelight ?? true,
      ...(i.prompt ? { prompt: i.prompt } : {}),
    };
    const mesh = await run<SubjectRodinOutput>("product_mesh", EP.subjectRodin, meshInput as unknown as Record<string, unknown>);
    const sourceGlbUrl = mesh.data.model_mesh?.url ?? mesh.data.model_meshes?.find((m) => m.url)?.url;
    if (!sourceGlbUrl) throw new Error("Hyper3D Rodin V2.5 returned no GLB mesh URL");
    const source = await fetchAsset(sourceGlbUrl, ".glb");
    copyFileSync(source, join(dir, "source.glb"));

    status(i.id, { stage: "optimise", message: "Making the model light enough for the browser" });
    const model = await prepareModel({ glb: source, outDir: dir, photoMask, previewTris: i.previewTris, proxyTris: i.proxyTris });

    const info = {
      id: i.id, name, glb: "model.glb", proxy: "proxy.glb", source: "source.glb", thumb: undefined as string | undefined, realSizeM: i.realSizeM,
      photo: "photo-upright.jpg", cutout: "cutout.png", framed: "framed.png", sourceGlbUrl,
      photoCoverage: round(box.cover), model,
      calls: [
        { endpoint: CUTOUT, requestId: cut.requestId, seconds: round(cut.seconds, 1), cached: cut.cached },
        { endpoint: EP.subjectRodin, requestId: mesh.requestId, seconds: round(mesh.seconds, 1), cached: mesh.cached },
      ],
    };
    writeFileSync(join(dir, "product.json"), JSON.stringify(info, null, 2));

    if (i.references !== false) {
      status(i.id, { stage: "references", message: "Rendering the reference pictures" });
      try {
        await productRefs({ glb: join(dir, "model.glb"), out: join(dir, "refs"), size: 1024 });
        info.thumb = "refs/front34R.png";
        writeFileSync(join(dir, "product.json"), JSON.stringify(info, null, 2));
      } catch (e) { console.error("reference renders failed (the product is still usable):", e); }
    }
    status(i.id, { done: true, stage: "done", message: "Product ready" });
    return info;
  } catch (e) {
    status(i.id, { done: true, stage: "error", error: String(e instanceof Error ? e.message : e) });
    throw e;
  }
}
