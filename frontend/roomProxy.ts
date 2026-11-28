// web/roomProxy.ts: a plain mesh of the room, for light and shadow. Splats have no surface a light could
// shade, so web/lighting.ts lights this mesh instead and multiplies the splat view by the result.
//   - stage scene (one picture + a sweep): the scene's own grey-box mesh, set.glb.
//   - 360 scene: set.glb only covers the front view, so the mesh is made here from the splat itself:
//     the nearest Gaussian in every direction from the capture point, joined into a surface, cut wherever the
//     distance jumps (the edge of a sofa against the wall behind it).
import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import type { SceneManifest, Vec3 } from "../backend/shared/scene";

type Manifest = { set: SceneManifest["set"]; generated?: { kind?: string } };

export async function loadRoomProxy(scene: string, manifest: Manifest): Promise<THREE.Object3D> {
  if (manifest.generated?.kind === "panorama" && manifest.set.splatUrl) {
    const res = await fetch(`/${scene}/${manifest.set.splatUrl}`);
    if (!res.ok) throw new Error(`${manifest.set.splatUrl}: ${res.status}`);
    return new THREE.Mesh(sphereMesh(await res.arrayBuffer(), manifest.set.photoCamera.position), new THREE.MeshBasicMaterial());
  }
  const root = (await new GLTFLoader().loadAsync(`/${scene}/${manifest.set.glbUrl}`)).scene;
  root.traverse((o) => { const m = o as THREE.Mesh; if (m.isMesh) m.geometry.computeVertexNormals(); }); // set.glb ships without normals
  return root;
}

/** Positions and opacity of the Gaussians in a .ply (binary little endian, float properties). */
function readPly(buf: ArrayBuffer) {
  const head = new TextDecoder().decode(new Uint8Array(buf, 0, Math.min(buf.byteLength, 4096))), end = head.indexOf("end_header\n");
  if (end < 0) throw new Error("not a .ply file");
  const lines = head.slice(0, end).split("\n"), count = Number(lines.find((l) => l.startsWith("element vertex"))?.split(" ")[2]);
  const props = lines.filter((l) => l.startsWith("property ")).map((l) => l.trim().split(" "));
  if (props.some((p) => p[1] !== "float")) throw new Error("the .ply has properties that are not float");
  const names = props.map((p) => p[2]), stride = names.length, ix = (n: string) => names.indexOf(n);
  const data = new Float32Array(buf.slice(end + "end_header\n".length, end + "end_header\n".length + count * stride * 4));
  return { data, count, stride, x: ix("x"), y: ix("y"), z: ix("z"), opacity: ix("opacity") };
}

/** The distance to the nearest Gaussian in each of W x H directions from `centre` (Infinity where there is none). */
export function nearestDepth(ply: ArrayBuffer, centre: Vec3, W = 768, H = 384): Float32Array {
  const g = readPly(ply), depth = new Float32Array(W * H).fill(Infinity);
  for (let i = 0; i < g.count; i++) {
    const o = i * g.stride;
    if (g.opacity >= 0 && g.data[o + g.opacity] < -1.5) continue; // nearly transparent
    const dx = g.data[o + g.x] - centre[0], dy = g.data[o + g.y] - centre[1], dz = g.data[o + g.z] - centre[2], r = Math.hypot(dx, dy, dz);
    if (!(r > 0.15)) continue; // specks right at the eye
    const u = Math.min(W - 1, Math.floor((Math.atan2(dx, -dz) / (2 * Math.PI) + 0.5) * W)), v = Math.min(H - 1, Math.max(0, Math.floor((0.5 - Math.asin(dy / r) / Math.PI) * H)));
    if (r < depth[v * W + u]) depth[v * W + u] = r;
  }
  return depth;
}

/** Whatever the .ply holds, as seen from `centre`, as one surface: a W x H grid over all directions.
 *  A room (`floor` true) gets its floor smoothed; a single object is left as it is. */
export function sphereMesh(ply: ArrayBuffer, centre: Vec3, W = 768, H = 384, floor = true, behind?: Float32Array): THREE.BufferGeometry {
  const N = W * H, depth = nearestDepth(ply, centre, W, H);
  // `behind`: the nearest OBJECT in every direction (objects page). The room cannot be in front of what the
  // camera saw there; where the filled background is, that cell is wrong and is left out.
  // (Only where it is clearly in front: a wall right behind a sideboard, or the floor under it, must stay.)
  if (behind) for (let i = 0; i < N; i++) if (Number.isFinite(behind[i]) && depth[i] < behind[i] * 0.85) depth[i] = Infinity;
  const at = (u: number, v: number) => (v < 0 || v >= H ? Infinity : depth[v * W + ((u + W) % W)]);
  if (!floor) {
    // One object, seen from close by, covers more cells than it has Gaussians: the shell comes out full of
    // holes and the light shows through. Close them: grow the shell three cells into every gap, then take
    // the growth back wherever it still touches empty space, so the outline stays what it was.
    const orig = depth.slice(), near: number[] = [], REACH = 3;
    for (let pass = 0; pass < REACH; pass++) {
      const next = depth.slice();
      for (let v = 0; v < H; v++) for (let u = 0; u < W; u++) {
        if (Number.isFinite(depth[v * W + u])) continue;
        near.length = 0;
        for (let b = -1; b <= 1; b++) for (let a = -1; a <= 1; a++) { const n = at(u + a, v + b); if (Number.isFinite(n)) near.push(n); }
        if (near.length >= 2) { near.sort((p, q) => p - q); next[v * W + u] = near[near.length >> 1]; }
      }
      depth.set(next);
    }
    for (let pass = 0; pass < REACH; pass++) {
      const next = depth.slice();
      for (let v = 0; v < H; v++) for (let u = 0; u < W; u++) {
        const i = v * W + u;
        if (Number.isFinite(orig[i]) || !Number.isFinite(depth[i])) continue;
        let open = false;
        for (let b = -1; b <= 1 && !open; b++) for (let a = -1; a <= 1; a++) if (!Number.isFinite(at(u + a, v + b))) { open = true; break; }
        if (open) next[i] = Infinity;
      }
      depth.set(next);
    }
  }
  // A single cell much nearer than everything around it is a floating speck, not a surface.
  const fixed = depth.slice(), ring: number[] = [];
  for (let v = 0; v < H; v++) for (let u = 0; u < W; u++) {
    const d = depth[v * W + u];
    ring.length = 0;
    for (let b = -1; b <= 1; b++) for (let a = -1; a <= 1; a++) { const n = at(u + a, v + b); if ((a || b) && Number.isFinite(n)) ring.push(n); }
    if (ring.length < 3) continue;
    ring.sort((p, q) => p - q);
    if (!Number.isFinite(d) || d < ring[0] * 0.85) fixed[v * W + u] = ring[ring.length >> 1];
  }
  depth.set(fixed);
  // Smoothed distances, for the normals only: the surface keeps its detail, the shading does not get noisy.
  let smooth = depth.slice();
  for (let pass = 0; pass < 3; pass++) {
    const next = smooth.slice(), s = (u: number, v: number) => (v < 0 || v >= H ? Infinity : smooth[v * W + ((u + W) % W)]);
    for (let v = 0; v < H; v++) for (let u = 0; u < W; u++) {
      const d = smooth[v * W + u];
      if (!Number.isFinite(d)) continue;
      let sum = d, n = 1;
      for (let b = -1; b <= 1; b++) for (let a = -1; a <= 1; a++) { const q = s(u + a, v + b); if ((a || b) && Math.abs(q - d) < 0.05 * d) { sum += q; n++; } }
      next[v * W + u] = sum / n;
    }
    smooth = next;
  }
  // An object's splat is a fuzzy layer, not a clean surface: cell by cell the nearest Gaussian jumps a little, and
  // under a light close by every jump casts a cell-sized shadow. An object's shell therefore uses the smoothed surface.
  if (!floor) depth.set(smooth);
  const dir = (u: number, v: number, out: THREE.Vector3) => {
    const lon = ((u + 0.5) / W - 0.5) * 2 * Math.PI, lat = (0.5 - (v + 0.5) / H) * Math.PI, c = Math.cos(lat);
    return out.set(Math.sin(lon) * c, Math.sin(lat), -Math.cos(lon) * c);
  };
  const pos = new Float32Array(N * 3), nor = new Float32Array(N * 3), c = new THREE.Vector3(...centre);
  const p = new THREE.Vector3(), a = new THREE.Vector3(), b = new THREE.Vector3(), e1 = new THREE.Vector3(), e2 = new THREE.Vector3();
  const sp = (u: number, v: number, out: THREE.Vector3) => dir((u + W) % W, v, out).multiplyScalar(smooth[v * W + ((u + W) % W)]);
  for (let v = 0; v < H; v++) for (let u = 0; u < W; u++) {
    const i = v * W + u, d = depth[i];
    if (!Number.isFinite(d)) continue;
    dir(u, v, p).multiplyScalar(d).add(c);
    pos.set([p.x, p.y, p.z], i * 3);
    // Normal from the smoothed neighbours; across a jump in distance, from this cell alone (it faces the eye).
    const ok = (uu: number, vv: number) => vv >= 0 && vv < H && Math.abs(smooth[vv * W + ((uu + W) % W)] - smooth[i]) < 0.08 * smooth[i];
    const l = ok(u - 1, v), r = ok(u + 1, v), up = ok(u, v - 1), dn = ok(u, v + 1);
    if ((l || r) && (up || dn)) {
      sp(r ? u + 1 : u, v, a); sp(l ? u - 1 : u, v, b); e1.subVectors(a, b);
      sp(u, dn ? v + 1 : v, a); sp(u, up ? v - 1 : v, b); e2.subVectors(a, b);
      a.crossVectors(e1, e2).normalize();
    } else dir(u, v, a).negate();
    dir(u, v, b);
    if (a.dot(b) > 0) a.negate(); // facing the capture point
    if (!(a.lengthSq() > 0.5)) dir(u, v, a).negate();
    nor.set([a.x, a.y, a.z], i * 3);
  }
  // ---- the floor ----
  // The views a 360 scene is fused from disagree by a few centimetres: the patch seen looking straight down sits a
  // little off the floor around it, and the floor bows with distance. Under a low lamp every such step casts a
  // long shadow. So the floor is fitted as ONE smooth surface (y = a + bx + cz + dx^2 + exz + fz^2, around the
  // capture point) and every cell that belongs to the floor is put exactly on it.
  const dirY = (v: number) => Math.sin((0.5 - (v + 0.5) / H) * Math.PI);
  const coef = [0, 0, 0, 0, 0, 0];
  const S = (x: number, z: number) => coef[0] + coef[1] * x + coef[2] * z + coef[3] * x * x + coef[4] * x * z + coef[5] * z * z;
  // (loor false: the .ply is one object, not a room; nothing is fitted or moved.)
  for (const band of floor ? [0.3, 0.1, 0.06] : []) { // each pass keeps only what is close to the previous fit
    const M = Array.from({ length: 6 }, () => new Float64Array(7));
    for (let v = 0; v < H; v++) {
      const dy = dirY(v);
      if (dy > -0.05) continue;
      for (let u = 0; u < W; u++) {
        const i = v * W + u;
        if (!Number.isFinite(depth[i]) || nor[i * 3 + 1] < 0.85) continue;
        const x = pos[i * 3] - centre[0], y = pos[i * 3 + 1], z = pos[i * 3 + 2] - centre[2];
        if (Math.abs(y - S(x, z)) > band) continue;
        const w = Math.min(50, (depth[i] * depth[i] * Math.cos(Math.asin(dy))) / -dy), row = [1, x, z, x * x, x * z, z * z]; // weight: the floor area the cell covers
        for (let j = 0; j < 6; j++) { for (let k = 0; k < 6; k++) M[j][k] += w * row[j] * row[k]; M[j][6] += w * row[j] * y; }
      }
    }
    for (let j = 0; j < 6; j++) M[j][j] += 1e-6; // keeps the system solvable when the floor is barely seen
    for (let j = 0; j < 6; j++) { // Gauss-Jordan with pivoting
      let piv = j;
      for (let k = j + 1; k < 6; k++) if (Math.abs(M[k][j]) > Math.abs(M[piv][j])) piv = k;
      [M[j], M[piv]] = [M[piv], M[j]];
      for (let k = 0; k < 6; k++) if (k !== j) { const f = M[k][j] / M[j][j]; for (let q = j; q < 7; q++) M[k][q] -= f * M[j][q]; }
    }
    const next = M.map((r, j) => r[6] / r[j]);
    if (next.every(Number.isFinite)) coef.splice(0, 6, ...next);
  }
  const onFloor = new Uint8Array(N);
  // Two rounds. First what is clearly floor: at most 3 cm above the fit (higher is the skirting board), or up to
  // 10 cm off it but facing up. Then the ridges left along the seams: a low cell with floor nearly all round it.
  for (const round of floor ? [1, 2] : []) for (let v = 0; v < H; v++) {
    const dy = dirY(v);
    if (dy > -0.03) continue;
    for (let u = 0; u < W; u++) {
      const i = v * W + u, d = depth[i];
      if (!Number.isFinite(d) || onFloor[i]) continue;
      const off = pos[i * 3 + 1] - S(pos[i * 3] - centre[0], pos[i * 3 + 2] - centre[2]);
      if (round === 1) { if (!((off < 0.03 && off > -0.2) || (Math.abs(off) < 0.1 && nor[i * 3 + 1] > 0.85))) continue; }
      else {
        if (!(off < 0.14 && off > -0.2)) continue;
        let around = 0;
        for (let bb = -2; bb <= 2; bb++) for (let aa = -2; aa <= 2; aa++) { const vv = v + bb; if (vv >= 0 && vv < H && onFloor[vv * W + ((u + aa + W) % W)] === 1) around++; }
        if (around < 15) continue; // of 24: a skirting board has floor on one side only
      }
      dir(u, v, p);
      let r = d;
      for (let k = 0; k < 3; k++) r = (S(p.x * r, p.z * r) - centre[1]) / dy;
      if (!(r > 0.1 && r < d * 3)) continue;
      depth[i] = r;
      onFloor[i] = round;
      const x = p.x * r, z = p.z * r;
      pos.set([centre[0] + x, centre[1] + p.y * r, centre[2] + z], i * 3);
      a.set(-(coef[1] + 2 * coef[3] * x + coef[4] * z), 1, -(coef[2] + coef[4] * x + 2 * coef[5] * z)).normalize();
      nor.set([a.x, a.y, a.z], i * 3);
    }
  }
  // Two triangles per grid square, unless the distance jumps across it: that is an edge, not a surface.
  const index: number[] = [], JUMP = 1.15;
  for (let v = 0; v < H - 1; v++) for (let u = 0; u < W; u++) {
    const i00 = v * W + u, i10 = v * W + ((u + 1) % W), i01 = i00 + W, i11 = i10 + W;
    const d = [depth[i00], depth[i10], depth[i01], depth[i11]], lo = Math.min(...d), hi = Math.max(...d);
    if (!Number.isFinite(hi) || hi > lo * JUMP) continue;
    index.push(i00, i01, i10, i10, i01, i11);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
  geo.setAttribute("normal", new THREE.BufferAttribute(nor, 3));
  geo.setIndex(new THREE.BufferAttribute(new Uint32Array(index), 1));
  geo.computeBoundingSphere();
  return geo;
}
