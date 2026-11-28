// server/set.ts: MoGe-3 mesh -> floor-levelled, culled, simplified set in the world frame (ARCHITECTURE 2, 3).
// Deterministic: same input -> same set.glb, scene.json and report.
import { NodeIO, type Document, type Primitive } from "@gltf-transform/core";
import { ALL_EXTENSIONS, KHRMaterialsUnlit } from "@gltf-transform/extensions";
import { prune, simplify, weld } from "@gltf-transform/functions";
import { MeshoptSimplifier } from "meshoptimizer";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SceneManifest, Vec3 } from "../shared/scene.js";
import type { SetGeometryInput } from "./endpoints.js";
import { moge } from "./pipeline.js";
import { buildShell, type ShellOptions } from "./shell.js";

export interface BuildSetInput {
  name: string;                    // output folder: scenes/<name>/
  moge: SetGeometryInput;          // served from .cache when already run
  subjectUv?: [number, number];    // plate pixel (0-1, v down) where the product stands on the floor
  targetTris?: number;             // default 150k
  simplifyError?: number;          // meshopt error bound, fraction of mesh extent; default 0.01
  maxEdgeFrac?: number;            // cull triangles with an edge longer than this fraction of depth; default 0.04
  minFacing?: number;              // cull triangles with |normal . viewRay| below this; default 0.05 (~87 deg)
  shell?: true | ShellOptions;     // also build the room shell (PAID: one eraser call + one outpaint call, then cached)
}

type M3 = number[]; // row-major 3x3
const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const mul = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s];
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const len = (a: Vec3) => Math.hypot(a[0], a[1], a[2]);
const unit = (a: Vec3): Vec3 => mul(a, 1 / len(a));
const mv = (m: M3, v: Vec3): Vec3 => [
  m[0] * v[0] + m[1] * v[1] + m[2] * v[2],
  m[3] * v[0] + m[4] * v[1] + m[5] * v[2],
  m[6] * v[0] + m[7] * v[1] + m[8] * v[2],
];
const mm = (a: M3, b: M3): M3 => {
  const o = new Array<number>(9);
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) o[r * 3 + c] = a[r * 3] * b[c] + a[r * 3 + 1] * b[3 + c] + a[r * 3 + 2] * b[6 + c];
  return o;
};
const round = (x: number, d = 4) => Number(x.toFixed(d));
const r3 = (v: Vec3, d = 4): Vec3 => [round(v[0], d), round(v[1], d), round(v[2], d)];
const deg = (rad: number) => (rad * 180) / Math.PI;

function mulberry32(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Floor plane n.p + d = 0 (n unit, pointing up) in the MoGe camera frame.
 *  RANSAC over the lowest 30% of vertices, then two least-squares refits on the inliers. */
export function fitFloor(pos: Float32Array, tol = 0.03) {
  const n = pos.length / 3;
  const ys: number[] = [];
  for (let i = 0; i < n; i += 8) ys.push(pos[i * 3 + 1]);
  ys.sort((a, b) => a - b);
  const yMax = ys[Math.floor(ys.length * 0.3)];
  const cand: number[] = [];
  for (let i = 0; i < n; i++) if (pos[i * 3 + 1] <= yMax) cand.push(i);
  const stride = Math.max(1, Math.floor(cand.length / 40000));
  const sample = cand.filter((_, k) => k % stride === 0);
  const P = (i: number): Vec3 => [pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]];

  const rand = mulberry32(1);
  let best = { n: [0, 1, 0] as Vec3, d: 0, count: -1 };
  for (let it = 0; it < 1000; it++) {
    const [a, b, c] = [0, 0, 0].map(() => P(sample[Math.floor(rand() * sample.length)]));
    let nn = cross(sub(b, a), sub(c, a));
    if (len(nn) < 1e-9) continue;
    nn = unit(nn);
    if (nn[1] < 0) nn = mul(nn, -1);
    if (nn[1] < 0.8) continue; // a floor, not a wall
    const d = -dot(nn, a);
    let count = 0;
    for (const i of sample) if (Math.abs(nn[0] * pos[i * 3] + nn[1] * pos[i * 3 + 1] + nn[2] * pos[i * 3 + 2] + d) < tol) count++;
    if (count > best.count) best = { n: nn, d, count };
  }
  if (best.count < 0) throw new Error("floor fit failed: no near-horizontal plane in the lowest 30% of vertices");

  // Refit y = a x + b z + c on inliers (normal equations), twice.
  let plane = { n: best.n, d: best.d };
  let inliers = 0;
  for (let pass = 0; pass < 2; pass++) {
    let sxx = 0, sxz = 0, szz = 0, sx = 0, sz = 0, s1 = 0, sxy = 0, szy = 0, sy = 0;
    for (const i of cand) {
      const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2];
      if (Math.abs(plane.n[0] * x + plane.n[1] * y + plane.n[2] * z + plane.d) >= tol) continue;
      sxx += x * x; sxz += x * z; szz += z * z; sx += x; sz += z; s1++; sxy += x * y; szy += z * y; sy += y;
    }
    // Solve [[sxx,sxz,sx],[sxz,szz,sz],[sx,sz,s1]] [a,b,c] = [sxy,szy,sy] by Cramer's rule.
    const det3 = (m: number[]) => m[0] * (m[4] * m[8] - m[5] * m[7]) - m[1] * (m[3] * m[8] - m[5] * m[6]) + m[2] * (m[3] * m[7] - m[4] * m[6]);
    const D = det3([sxx, sxz, sx, sxz, szz, sz, sx, sz, s1]);
    const a = det3([sxy, sxz, sx, szy, szz, sz, sy, sz, s1]) / D;
    const b = det3([sxx, sxy, sx, sxz, szy, sz, sx, sy, s1]) / D;
    const c = det3([sxx, sxz, sxy, sxz, szz, szy, sx, sz, sy]) / D;
    const k = Math.hypot(a, 1, b);
    plane = { n: [-a / k, 1 / k, -b / k], d: -c / k };
    inliers = s1;
  }
  return { ...plane, inliers, candidates: cand.length };
}

/** Drop depth-edge curtains: triangles with a very long edge for their depth, or seen almost edge-on. */
function cullTriangles(pos: Float32Array, idx: Uint32Array, maxEdgeFrac: number, minFacing: number) {
  const out = new Uint32Array(idx.length);
  let o = 0, longEdge = 0, edgeOn = 0;
  const P = (i: number): Vec3 => [pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]];
  for (let t = 0; t < idx.length; t += 3) {
    const a = P(idx[t]), b = P(idx[t + 1]), c = P(idx[t + 2]);
    const centroid = mul(add(add(a, b), c), 1 / 3);
    const depth = len(centroid);
    const maxEdge = Math.max(len(sub(b, a)), len(sub(c, b)), len(sub(a, c)));
    if (maxEdge > maxEdgeFrac * depth) { longEdge++; continue; }
    const nn = cross(sub(b, a), sub(c, a));
    const area2 = len(nn);
    if (area2 < 1e-12 || Math.abs(dot(nn, centroid)) / (area2 * depth) < minFacing) { edgeOn++; continue; }
    out[o++] = idx[t]; out[o++] = idx[t + 1]; out[o++] = idx[t + 2];
  }
  return { indices: out.slice(0, o), longEdge, edgeOn };
}

/** Pinhole projection of a world point into plate UV (v down), honouring roll. */
export function projectToPlate(cam: SceneManifest["set"]["photoCamera"], p: Vec3): [number, number] {
  const f = unit(sub(cam.target, cam.position));
  const r0 = unit(cross(f, [0, 1, 0]));
  const u0 = cross(r0, f);
  const rho = ((cam.rollDeg ?? 0) * Math.PI) / 180;
  const right = add(mul(r0, Math.cos(rho)), mul(u0, -Math.sin(rho)));
  const up = add(mul(u0, Math.cos(rho)), mul(r0, Math.sin(rho)));
  const v = sub(p, cam.position);
  const z = dot(v, f);
  const fy = 0.5 / Math.tan((cam.fovY * Math.PI) / 360);
  return [0.5 + ((fy / cam.aspect) * dot(v, right)) / z, 0.5 - (fy * dot(v, up)) / z];
}

export async function fetchAsset(url: string, ext: string) {
  const dir = join(process.env.CACHE_DIR ?? ".cache", "assets");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, createHash("sha256").update(url).digest("hex").slice(0, 16) + ext);
  if (!existsSync(file)) {
    if (process.env.DEMO === "1") throw new Error(`DEMO=1 and asset not cached: ${url}`);
    const res = await fetch(url);
    if (!res.ok) throw new Error(`download failed ${res.status}: ${url}`);
    writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  }
  return file;
}

function onlyPrimitive(doc: Document): Primitive {
  const prims = doc.getRoot().listMeshes().flatMap((m) => m.listPrimitives());
  if (prims.length !== 1) throw new Error(`expected 1 mesh primitive in the MoGe GLB, found ${prims.length}`);
  for (const node of doc.getRoot().listNodes()) {
    const m = node.getWorldMatrix();
    const identity = m.every((x, i) => Math.abs(x - (i % 5 === 0 ? 1 : 0)) < 1e-9);
    if (!identity) throw new Error(`node "${node.getName()}" has a non-identity transform; bake it first`);
  }
  return prims[0];
}

/** Camera frame (camera at the origin, looking -Z, Y up) -> world: level the floor, drop it to y = 0, put the
 *  subject anchor (the floor point under plate pixel subjectUv) at the origin, turn about Y so the camera
 *  sits on +Z. p_world = R p + t; t is also the camera's world position. Shared by the mesh set and the
 *  generated-scene splat, so both land in the same frame. */
export function worldFromCamera(floor: { n: Vec3; d: number }, fovYDeg: number, aspect: number, subjectUv: [number, number]) {
  const n = floor.n;
  const axisRaw: Vec3 = [-n[2], 0, n[0]]; // n x Y
  const s = len(axisRaw), c = n[1];
  let R1: M3 = [1, 0, 0, 0, 1, 0, 0, 0, 1];
  if (s > 1e-9) {
    const [x, y, z] = unit(axisRaw);
    const C = 1 - c;
    R1 = [c + x * x * C, x * y * C - z * s, x * z * C + y * s, y * x * C + z * s, c + y * y * C, y * z * C - x * s, z * x * C - y * s, z * y * C + x * s, c + z * z * C];
  }
  const fyN = 0.5 / Math.tan((fovYDeg * Math.PI) / 360);
  const fxN = fyN / aspect;
  const ray: Vec3 = [(subjectUv[0] - 0.5) / fxN, -(subjectUv[1] - 0.5) / fyN, -1];
  const tHit = -floor.d / dot(n, ray);
  if (!(tHit > 0)) throw new Error(`subjectUv ${subjectUv} does not look at the floor; pick a lower point in the plate`);
  const anchor = mv(R1, mul(ray, tHit)); // y = -d
  const T: Vec3 = [-anchor[0], floor.d, -anchor[2]]; // camera position before the yaw
  const r = Math.hypot(T[0], T[2]);
  const sy = -T[0] / r, cy = T[2] / r;
  const Ry: M3 = [cy, 0, sy, 0, 1, 0, -sy, 0, cy];
  return { R: mm(Ry, R1), t: mv(Ry, T), fxN, fyN };
}

export async function buildSet(input: BuildSetInput) {
  const { name, subjectUv = [0.5, 0.75], targetTris = 150_000, simplifyError = 0.01, maxEdgeFrac = 0.04, minFacing = 0.05 } = input;
  const { data, requestId } = await moge(input.moge);
  if (!data.model_mesh) throw new Error("MoGe returned no GLB (export_glb must be true)");
  const srcFile = await fetchAsset(data.model_mesh.url, ".glb");

  const io = new NodeIO().registerExtensions(ALL_EXTENSIONS);
  const doc = await io.read(srcFile);
  const prim = onlyPrimitive(doc);
  const posAcc = prim.getAttribute("POSITION")!;
  const pos = posAcc.getArray() as Float32Array;
  const idx = Uint32Array.from(prim.getIndices()!.getArray()!);
  const tex = prim.getMaterial()?.getBaseColorTexture();
  const [w, h] = tex?.getSize() ?? [0, 0];
  if (!w || !h) throw new Error("MoGe GLB has no base colour texture");
  const src = { vertices: pos.length / 3, triangles: idx.length / 3, bytes: statSync(srcFile).size };

  // 1. Floor, in the MoGe camera frame (camera at origin, looking -Z, Y up).
  const floor = fitFloor(pos);

  // 2. Cull while the view ray is still "from the origin".
  const cull = cullTriangles(pos, idx, maxEdgeFrac, minFacing);
  prim.getIndices()!.setArray(cull.indices);

  // 3. Camera frame -> world. Level the floor, drop it to y = 0, put the subject anchor at the origin,
  //    then turn about Y so the photo camera sits on +Z.
  const n = floor.n;
  const { R, t, fxN, fyN } = worldFromCamera(floor, data.fov_y, w / h, subjectUv);
  for (let i = 0; i < pos.length; i += 3) {
    const p = add(mv(R, [pos[i], pos[i + 1], pos[i + 2]]), t);
    pos[i] = p[0]; pos[i + 1] = p[1]; pos[i + 2] = p[2];
  }
  posAcc.setArray(pos);

  // Photo camera in world. position + target has no roll, so the leftover roll is stored separately.
  const fwd = mv(R, [0, 0, -1]), upCam = mv(R, [0, 1, 0]);
  const r0 = unit(cross(fwd, [0, 1, 0])), u0 = cross(r0, fwd);
  const photoCamera: SceneManifest["set"]["photoCamera"] = {
    position: r3(t),
    target: r3(add(t, mul(fwd, len(t)))),
    fovY: data.fov_y,
    aspect: round(w / h, 6),
    rollDeg: round(deg(Math.atan2(dot(upCam, r0), dot(upCam, u0)))),
  };

  // Room shell behind the mesh (floor + walls + clean plate). Built from the full-resolution vertices.
  const shell = input.shell
    ? await buildShell({
        outDir: join("scenes", name), plateUrl: input.moge.image_url, plateFile: await fetchAsset(input.moge.image_url, ".img"),
        W: w, H: h, pos: Float32Array.from(pos), uv: Float32Array.from(prim.getAttribute("TEXCOORD_0")!.getArray()!),
        cam: t, R, fxN, fyN, fetchAsset, rand: mulberry32(7),
      }, input.shell === true ? {} : input.shell)
    : undefined;

  // 4. The photo already contains its lighting: unlit material, no normals.
  prim.getAttribute("NORMAL")?.dispose();
  prim.getMaterial()!.setExtension("KHR_materials_unlit", doc.createExtension(KHRMaterialsUnlit).createUnlit()).setDoubleSided(true);

  // 5. Weld + simplify.
  await MeshoptSimplifier.ready;
  await doc.transform(
    weld(),
    simplify({ simplifier: MeshoptSimplifier, ratio: Math.min(1, targetTris / (cull.indices.length / 3)), error: simplifyError }),
    prune(),
  );

  const outDir = join("scenes", name);
  mkdirSync(outDir, { recursive: true });
  const glb = await io.writeBinary(doc);
  writeFileSync(join(outDir, "set.glb"), glb);

  // 6. Checks on the FINAL mesh.
  const fp = prim.getAttribute("POSITION")!.getArray() as Float32Array;
  const fuv = prim.getAttribute("TEXCOORD_0")!.getArray() as Float32Array;
  const fi = prim.getIndices()!.getArray()!;
  const P = (i: number): Vec3 => [fp[i * 3], fp[i * 3 + 1], fp[i * 3 + 2]];
  const pxErr = (p: Vec3, u: number, v: number) => {
    const [pu, pv] = projectToPlate(photoCamera, p);
    return Math.hypot((pu - u) * w, (pv - v) * h);
  };
  // a) Overlay: every vertex, projected through photoCamera, must land on its own plate pixel.
  let vMax = 0, vSum = 0;
  for (let i = 0; i < fp.length / 3; i++) { const e = pxErr(P(i), fuv[i * 2], fuv[i * 2 + 1]); vSum += e; vMax = Math.max(vMax, e); }
  // b) Texture drift inside triangles: interpolated UV at the centroid vs where the centroid really projects.
  const drift: number[] = [];
  let floorTris = 0;
  for (let k = 0; k < fi.length; k += 3) {
    const [a, b, cI] = [fi[k], fi[k + 1], fi[k + 2]];
    const cen = mul(add(add(P(a), P(b)), P(cI)), 1 / 3);
    drift.push(pxErr(cen, (fuv[a * 2] + fuv[b * 2] + fuv[cI * 2]) / 3, (fuv[a * 2 + 1] + fuv[b * 2 + 1] + fuv[cI * 2 + 1]) / 3));
    if (Math.abs(cen[1]) < 0.03) floorTris++;
  }
  drift.sort((x, y) => x - y);
  const q = (f: number) => drift[Math.min(drift.length - 1, Math.floor(drift.length * f))];
  let min: Vec3 = [Infinity, Infinity, Infinity], max: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < fp.length / 3; i++) { const p = P(i); min = [Math.min(min[0], p[0]), Math.min(min[1], p[1]), Math.min(min[2], p[2])]; max = [Math.max(max[0], p[0]), Math.max(max[1], p[1]), Math.max(max[2], p[2])]; }

  // A rebuild keeps the product already standing in this scene (the scene page writes `subject`, web/product.ts).
  let subject: SceneManifest["subject"] | undefined;
  try { subject = JSON.parse(readFileSync(join(outDir, "scene.json"), "utf8")).subject; } catch { /* first build, or an unreadable file */ }
  const scene: Pick<SceneManifest, "version" | "set" | "safeVolume"> & Partial<Pick<SceneManifest, "subject">> = {
    version: 1,
    ...(subject ? { subject } : {}),
    set: { plateUrl: input.moge.image_url, glbUrl: "set.glb", ...(shell ? { shellGlbUrl: shell.glbUrl } : {}), photoCamera },
    // Yaw/pitch limits from ARCHITECTURE 3. Farther than the photo camera shows the mesh's open edges;
    // minDistM is a placeholder until the subject size is known (step 3).
    safeVolume: { maxYawDeg: 30, maxPitchDeg: 15, minDistM: 0.5, maxDistM: round(len(t), 2) },
  };
  writeFileSync(join(outDir, "scene.json"), JSON.stringify(scene, null, 2));

  const report = {
    name,
    mogeRequestId: requestId,
    plate: { width: w, height: h, fovX: data.fov_x, fovY: data.fov_y },
    source: src,
    floor: {
      normalCameraFrame: r3(n), d: round(floor.d),
      cameraHeightM: round(floor.d, 3), cameraPitchDownDeg: round(deg(Math.asin(n[2])), 2), cameraRollDeg: photoCamera.rollDeg,
      inliers: floor.inliers, candidates: floor.candidates,
    },
    cull: { removedLongEdge: cull.longEdge, removedEdgeOn: cull.edgeOn, kept: cull.indices.length / 3 },
    output: { file: join(outDir, "set.glb"), bytes: glb.byteLength, vertices: fp.length / 3, triangles: fi.length / 3, boundsMin: r3(min, 2), boundsMax: r3(max, 2), trianglesWithin3cmOfFloor: floorTris },
    subjectAnchor: { plateUv: subjectUv, distanceFromPhotoCameraM: round(len(t), 2) },
    shell: shell?.report ?? null,
    checks: {
      vertexOverlayPx: { mean: round(vSum / (fp.length / 3), 3), max: round(vMax, 3) },
      triangleTextureDriftPx: { median: round(q(0.5), 2), p95: round(q(0.95), 2), max: round(drift[drift.length - 1], 2) },
    },
  };
  writeFileSync(join(outDir, "set.report.json"), JSON.stringify(report, null, 2));
  return report;
}
