// The room with its furniture where the user saved it (objects page, "Save room" -> scenes/<name>/objects.json).
// The scene page shows THIS instead of scene.ply once something has been moved: the filled background plus one
// splat per object at its saved place, the same splats the objects page shows. So the live view, the product
// placement and the two previews drawn from the splats (Room in grey, Room in colour) all have the moves.
// The grey-box preview is drawn from the room mesh (web/studio.ts) and does not.
import { SplatMesh } from "@sparkjsdev/spark";
import * as THREE from "three";
import type { Vec3 } from "../backend/shared/scene";
import { nearestDepth, sphereMesh } from "./roomProxy";

interface Transform { position: Vec3; rotationY: number; scale: number }
interface Chunk { splatUrl: string; gaussians: number }
interface ObjectDoc extends Chunk { id: string; pivot: Vec3; transform: Transform; fixed?: boolean; completed?: Chunk }
interface SceneDoc { background: Chunk & { filled?: Chunk }; objects: ObjectDoc[] }

const isMoved = (t: Transform) => t.position.some((v) => Math.abs(v) > 1e-4) || Math.abs(t.rotationY) > 1e-4 || Math.abs(t.scale - 1) > 1e-4;

export interface Rearranged {
  /** Everything of the room, to add to the scene. Its `raycast` hits the splats (the product lands on them). */
  group: THREE.Group;
  gaussians: number;
  moved: number;
  /** For the lights (web/lighting.ts): the room without its furniture, as a mesh seen from `centre`. */
  room(centre: Vec3): Promise<THREE.Object3D>;
  /** For the lights: one shell per object, handed to `follow` with the group it stands in. */
  shells(centre: Vec3, follow: (source: THREE.Object3D, geometry: THREE.BufferGeometry, offset: Vec3) => void): Promise<void>;
  dispose(): void;
}

/** null: the room is as captured (never split, or nothing moved), so the scene's own splat is the right one. */
export async function loadRearranged(name: string): Promise<Rearranged | null> {
  const r = await fetch(`/${name}/objects.json?t=${Date.now()}`);
  if (!r.ok || !/json/.test(r.headers.get("content-type") ?? "")) return null; // the dev server answers a missing file with its HTML page
  const doc = (await r.json()) as SceneDoc;
  const moved = doc.objects.filter((o) => !o.fixed && isMoved(o.transform)).length;
  if (!moved) return null;

  const group = new THREE.Group(), splats: SplatMesh[] = [], holders = new Map<ObjectDoc, THREE.Object3D>();
  const add = (url: string, parent: THREE.Object3D) => { const s = new SplatMesh({ url: `/${name}/${url}` }); parent.add(s); splats.push(s); return s; };
  const shownOf = (o: ObjectDoc) => (!o.fixed && o.completed ? o.completed : o); // the completed object when there is one, as on the objects page
  const bg = doc.background.filled ?? doc.background;
  add(bg.splatUrl, group);
  for (const o of doc.objects) {
    if (o.fixed) { add(o.splatUrl, group); continue; } // part of the building: stays where it was captured
    // p' = pivot + position + rotY(rotationY) * scale * (p - pivot): the holder sits at the pivot.
    const holder = new THREE.Group(), t = o.transform;
    holder.position.set(o.pivot[0] + t.position[0], o.pivot[1] + t.position[1], o.pivot[2] + t.position[2]);
    holder.rotation.set(0, t.rotationY, 0);
    holder.scale.setScalar(t.scale);
    add(shownOf(o).splatUrl, holder).position.set(-o.pivot[0], -o.pivot[1], -o.pivot[2]);
    group.add(holder);
    holders.set(o, holder);
  }
  const dispose = () => { for (const s of splats) { s.removeFromParent(); s.dispose(); } };
  try { await Promise.all(splats.map((s) => s.initialized)); } catch (e) { dispose(); throw e; } // a piece is not on this machine
  group.raycast = (rc, out) => { for (const s of splats) s.raycast(rc, out as never); };

  const plys = new Map<string, Promise<ArrayBuffer>>(); // each .ply is needed twice (the room, then its own shell)
  const plyOf = (url: string) => { if (!plys.has(url)) plys.set(url, fetch(`/${name}/${url}`).then((x) => { if (!x.ok) throw new Error(`${url}: ${x.status}`); return x.arrayBuffer(); })); return plys.get(url)!; };
  return {
    group, moved, gaussians: bg.gaussians + doc.objects.reduce((n, o) => n + shownOf(o).gaussians, 0),
    async room(centre) {
      // Nothing of the room can be in front of an object as it was captured: the nearest object in every direction.
      const front = new Float32Array(768 * 384).fill(Infinity);
      for (const o of doc.objects) { const d = nearestDepth(await plyOf(shownOf(o).splatUrl), centre); for (let i = 0; i < d.length; i++) if (d[i] < front[i]) front[i] = d[i]; }
      return new THREE.Mesh(sphereMesh(await plyOf(bg.splatUrl), centre, 768, 384, true, front), new THREE.MeshBasicMaterial());
    },
    async shells(centre, follow) {
      const still = new THREE.Object3D();
      for (const o of doc.objects) {
        const shell = sphereMesh(await plyOf(shownOf(o).splatUrl), centre, 768, 384, false), holder = holders.get(o);
        if (holder) follow(holder, shell, [-o.pivot[0], -o.pivot[1], -o.pivot[2]]);
        else follow(still, shell, [0, 0, 0]);
      }
      plys.clear();
    },
    dispose,
  };
}
