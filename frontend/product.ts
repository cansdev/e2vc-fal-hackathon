// Product layer of the scene page: a product MESH standing inside the splat room, in both kinds of scene
// (the 360 room you stand in, and the stage view you orbit).
//   - The mesh is an ordinary opaque three.js object. It is drawn first and writes depth; the splats are drawn
//     after it and test against that depth, so the room hides the product where it is in front of it.
//   - Drag the product: it lands on whatever is under the pointer (floor, table, shelf; the room's set.glb is
//     the surface), Shift+drag lifts it straight up or down. Drag the ring around it: it turns. Size and
//     height are typed in the panel.
//   - Every change is written to the `subject` block of scenes/<name>/scene.json. The splat is never touched.
//   - Light: in a 360 scene the panorama itself is the environment map, so the product is lit by its room.
// The panel (pick a product, place it, make a new one from a photo) is built here and added to the sidebar.
import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import type { SceneManifest, Vec3 } from "../backend/shared/scene";
import { ACCEPT, defaultUp, toGlb } from "./modelImport";
import { paidText, twoClicks } from "./confirm";

type Subject = SceneManifest["subject"] & { productId?: string; placement?: string };
type Manifest = { subject?: Subject; set: SceneManifest["set"]; generated?: { kind?: string; panorama?: string } };
interface ProductRow { id: string; name: string; glbUrl: string | null; proxyGlbUrl: string | null; realSizeM: number | null; building: boolean; stage: string | null; message: string | null; error: string | null }

const ACCENT = 0x6ea8ff, UP = new THREE.Vector3(0, 1, 0), MAX_REACH = 12; // metres from the product spot
const el = <K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, unknown> = {}, ...kids: (Node | string)[]): HTMLElementTagNameMap[K] => {
  const n = document.createElement(tag);
  Object.assign(n, props);
  n.append(...kids);
  return n;
};

export function createProductLayer(o: { scene: THREE.Scene; camera: THREE.PerspectiveCamera; renderer: THREE.WebGLRenderer; main: HTMLElement; onPlaced?: (has: boolean) => void; onChange?: () => void; splat?: () => THREE.Object3D | null }) {
  const canvas = o.renderer.domElement, loader = new GLTFLoader(), ray = new THREE.Raycaster();
  let sceneName = "", manifest: Manifest | null = null, products: ProductRow[] = [];

  // ---- what stands in the scene ----
  // pivot: the point on the floor under the middle of the product. The model hangs inside it, shifted so its
  // bounding box rests on the pivot; turning and resizing therefore never lift it off the floor.
  const pivot = new THREE.Group();
  pivot.rotation.order = "YXZ"; // turn, then tilt, then roll (the same order the studio uses)
  const pick = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial()); // hit box, never drawn
  pick.visible = false;
  pivot.add(pick);
  let placed: { subject: Subject; model: THREE.Object3D; c: THREE.Vector3; size: THREE.Vector3 } | null = null;

  // Contact shadow. A splat floor cannot receive a real shadow, so this is a soft dark patch drawn over it.
  const shadow = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({ color: 0x000000, transparent: true, depthWrite: false, opacity: 0.6, alphaMap: blobTexture() }));
  shadow.rotation.x = -Math.PI / 2;
  shadow.renderOrder = 10; // after the splats
  // Turn handle: a ring on the floor with a knob at the product's front.
  const handle = new THREE.Group();
  const ringMat = new THREE.MeshBasicMaterial({ color: ACCENT, transparent: true, opacity: 0.9, depthWrite: false, side: THREE.DoubleSide });
  const ring = new THREE.Mesh(new THREE.RingGeometry(0.96, 1, 96), ringMat), knob = new THREE.Mesh(new THREE.CircleGeometry(0.07, 32), ringMat);
  ring.rotation.x = knob.rotation.x = -Math.PI / 2;
  knob.position.set(0, 0.001, 1);
  handle.add(ring, knob);
  handle.renderOrder = ring.renderOrder = knob.renderOrder = 11;
  handle.visible = false;
  const layer = new THREE.Group();
  layer.add(pivot, shadow, handle);
  layer.visible = false;
  o.scene.add(layer);

  // ---- light ----
  const pmrem = new THREE.PMREMGenerator(o.renderer);
  const fill = new THREE.Group(); // used when the scene has no panorama
  const sun = new THREE.DirectionalLight(0xffffff, 1.6);
  sun.position.set(1.5, 3, 2.5);
  fill.add(new THREE.HemisphereLight(0xffffff, 0x8f8578, 2.2), sun);
  o.scene.add(fill);
  let envFor = "";
  async function light(name: string, m: Manifest) {
    const pano = m.generated?.panorama ? `/${name}/${m.generated.panorama}` : "";
    if (pano === envFor) return;
    envFor = pano;
    o.scene.environment?.dispose();
    o.scene.environment = null;
    fill.visible = !pano;
    if (!pano) return;
    const tex = await new THREE.TextureLoader().loadAsync(pano);
    if (envFor !== pano) return tex.dispose();
    tex.mapping = THREE.EquirectangularReflectionMapping;
    tex.colorSpace = THREE.SRGBColorSpace;
    o.scene.environment = pmrem.fromEquirectangular(tex).texture;
    // The panorama's centre is the direction the capture camera faces: world -Z (it stands on +Z, looking at
    // the product spot). three.js puts an equirectangular image's centre on +X, hence the quarter turn.
    o.scene.environmentRotation.set(0, ENV_TURN, 0);
    // The panorama is an ordinary 8-bit picture, not HDR: a white wall in it is "1", not the light that made
    // it white. Lifted so a white product comes out about as bright as the room's white walls.
    o.scene.environmentIntensity = ENV_GAIN;
    if (DEBUG.has("envbg")) { o.scene.background = tex; o.scene.backgroundRotation.set(0, ENV_TURN, 0); } else tex.dispose();
  }

  // ---- placing ----
  const models = new Map<string, Promise<THREE.Object3D>>();
  const loadModel = (url: string) => {
    if (!models.has(url)) models.set(url, loader.loadAsync(url).then((g) => g.scene));
    return models.get(url)!;
  };
  const resolveUrl = (u: string) => (/^(\/|https?:)/.test(u) ? u : new URL(u, `${location.origin}/${sceneName}/`).pathname);
  const turned = (v: THREE.Vector3, a: number) => v.clone().applyAxisAngle(UP, a);

  /** Put `subject` in the scene. Its transform is the one the studio applies to the raw model: scale, then
   *  rotation (Euler YXZ: rotationY, tiltX, tiltZ), then position. */
  async function place(subject: Subject) {
    const token = (placing = {});
    const model = (await loadModel(resolveUrl(subject.assetUrl))).clone(true);
    if (token !== placing) return;
    unplace();
    const box = new THREE.Box3().setFromObject(model), size = box.getSize(new THREE.Vector3());
    const c = new THREE.Vector3((box.min.x + box.max.x) / 2, box.min.y, (box.min.z + box.max.z) / 2); // bottom centre
    const holder = new THREE.Group();
    holder.position.copy(c).negate();
    holder.add(model);
    pivot.add(holder);
    pick.scale.copy(size);
    pick.position.set(0, size.y / 2, 0);
    const t = subject.transform;
    pivot.scale.setScalar(t.scale);
    pivot.rotation.set(t.tiltX ?? 0, t.rotationY, t.tiltZ ?? 0, "YXZ");
    pivot.position.set(...t.position).add(c.clone().multiplyScalar(t.scale).applyEuler(pivot.rotation));
    pivot.position.y = Math.max(0, pivot.position.y); // on the floor or on something; never below the floor
    placed = { subject, model: holder, c, size };
    layer.visible = true;
    sync();
    o.onPlaced?.(true);
    showPanel();
  }
  let placing: object | null = null;
  function unplace() {
    if (placed) pivot.remove(placed.model);
    placed = null;
    layer.visible = handle.visible = false;
    o.onPlaced?.(false);
    o.onChange?.();
  }

  /** After any change: shadow and handle follow the product. */
  function sync() {
    if (!placed) return;
    const s = pivot.scale.x, { size } = placed;
    shadow.position.set(pivot.position.x, pivot.position.y + 0.004, pivot.position.z);
    shadow.rotation.z = pivot.rotation.y;
    // A contact shadow only makes sense for a product standing on something, not one hung or tipped over.
    shadow.visible = Math.abs(pivot.rotation.x) < 0.35 && Math.abs(pivot.rotation.z) < 0.35;
    shadow.scale.set(size.x * s * 1.9 + 0.04, size.z * s * 1.9 + 0.04, 1);
    const r = handleRadius();
    handle.position.set(pivot.position.x, pivot.position.y + 0.006, pivot.position.z);
    handle.rotation.y = pivot.rotation.y;
    handle.scale.setScalar(r);
    o.onChange?.(); // the shot plan frames the product, so it follows every move (shots.ts)
  }
  const handleRadius = () => (placed ? 0.5 * Math.hypot(placed.size.x, placed.size.z) * pivot.scale.x * 1.15 + 0.03 : 1);

  function toSubject(): Subject {
    const { subject, c, size } = placed!, s = pivot.scale.x, a = pivot.rotation.y;
    const p = pivot.position.clone().sub(c.clone().multiplyScalar(s).applyEuler(pivot.rotation));
    const r = (x: number, d = 4) => Number(x.toFixed(d));
    return { ...subject, realSizeM: r(Math.max(size.x, size.y, size.z) * s), transform: { position: [r(p.x), r(p.y), r(p.z)] as Vec3, rotationY: r(a), scale: r(s, 5), tiltX: r(pivot.rotation.x), tiltZ: r(pivot.rotation.z) } };
  }
  // Saves are debounced; `saved()` resolves once scene.json holds what is on screen (the video render reads it).
  let saveTimer = 0, pendingSave: Promise<void> = Promise.resolve(), resolveSave: (() => void) | null = null;
  function save(subject: Subject | null) {
    clearTimeout(saveTimer);
    if (DEBUG.has("nosave")) return; // checks that must not touch scene.json
    if (!resolveSave) pendingSave = new Promise<void>((r) => (resolveSave = r));
    const scene = sceneName;
    saveTimer = window.setTimeout(async () => {
      try {
        const res = await fetch(`/api/subject?scene=${scene}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ subject }) });
        if (!res.ok) say(`Could not save: ${(await res.json()).error}`, true);
      } finally { const r = resolveSave; resolveSave = null; r?.(); }
    }, 250);
  }
  function changed() {
    sync();
    showPanel();
    placed!.subject = toSubject();
    save(placed!.subject);
  }

  // ---- what the product can stand on ----
  // The room's grey-box mesh (set.glb, the same one the preview video is rendered from). Never drawn; only used
  // to find the surface under the pointer. A splat has no surfaces to hit.
  let room: THREE.Object3D | null = null, roomFor = "";
  async function loadRoom(m: Manifest) {
    const url = m.set?.glbUrl ? resolveUrl(m.set.glbUrl) : "";
    if (url === roomFor) return;
    roomFor = url;
    room = null;
    if (!url) return;
    const g = (await loader.loadAsync(url)).scene;
    if (roomFor !== url) return;
    g.updateMatrixWorld(true);
    room = g;
  }
  const n = new THREE.Vector3(), down = new THREE.Raycaster(), DOWN = new THREE.Vector3(0, -1, 0);
  const facesUp = (h: THREE.Intersection) => !!h.face && Math.abs(n.copy(h.face.normal).transformDirection(h.object.matrixWorld).y) > 0.6;
  /** Where the product lands for the pointer: the top of whatever it points at (floor, table, shelf). The room
   *  mesh is built from one photo, so a desk is mostly its front face: pointing at a side looks straight down
   *  just behind it for that object's top, and failing that puts the product on the floor there. */
  function surfaceUnderPointer() {
    if (!room) return null;
    const hit = ray.intersectObject(room, true)[0];
    if (!hit?.face) return null;
    const camY = o.camera.position.y;
    if (facesUp(hit) && hit.point.y < camY - 0.02) return hit.point;
    // The single-view mesh is noisy: look a few depths behind the face and take the highest top found.
    let best: THREE.Vector3 | null = null;
    for (const d of [0.05, 0.12, 0.25, 0.4]) {
      const behind = hit.point.clone().addScaledVector(ray.ray.direction, d);
      down.set(new THREE.Vector3(behind.x, Math.min(hit.point.y + 0.35, camY - 0.02), behind.z), DOWN);
      const top = down.intersectObject(room, true).find(facesUp);
      if (top && (!best || top.point.y > best.y)) best = top.point;
    }
    return best ?? hit.point.clone().setY(0);
  }

  // ---- dragging ----
  // Listeners sit on <main> in the capture phase, so a grab on the product never reaches the camera controls.
  // move: the product's base follows the pointer over surfaces, keeping where on the product it was grabbed.
  // lift (Shift): straight up and down, in an upright plane facing the view.
  // plane: a lifted product moves through the air at its height; a hung one slides along its wall.
  type Drag = { kind: "move"; offset: THREE.Vector3; y: number } | { kind: "lift"; plane: THREE.Plane; from: THREE.Vector3; start: THREE.Vector3 } | { kind: "plane"; plane: THREE.Plane; from: THREE.Vector3; start: THREE.Vector3 } | { kind: "turn"; from: number; start: number };
  /** Is the product resting on something (the floor, a table), or lifted into the air? */
  function resting() {
    if (pivot.position.y < 0.01) return true;
    if (!room) return false;
    down.set(pivot.position.clone().setY(pivot.position.y + 0.02), DOWN);
    const h = down.intersectObject(room, true)[0];
    return !!h && h.distance < 0.06;
  }
  /** The way the product's face points, when it is hung (its thinnest side turned sideways), else null. */
  function hungFacing() {
    if (!placed || (Math.abs(pivot.rotation.x) < 0.35 && Math.abs(pivot.rotation.z) < 0.35)) return null;
    const { size } = placed, dims = [size.x, size.y, size.z], thin = dims.indexOf(Math.min(...dims));
    const d = new THREE.Vector3(thin === 0 ? 1 : 0, thin === 1 ? 1 : 0, thin === 2 ? 1 : 0).applyEuler(pivot.rotation);
    return Math.abs(d.y) < 0.5 ? d.setY(0).normalize() : null;
  }
  let drag: Drag | null = null;
  const aim = (e: PointerEvent) => {
    const b = canvas.getBoundingClientRect();
    ray.setFromCamera(new THREE.Vector2(((e.clientX - b.left) / b.width) * 2 - 1, -((e.clientY - b.top) / b.height) * 2 + 1), o.camera);
  };
  /** The pointer on the horizontal plane the product stands on (its base height). */
  const floorPoint = (y = pivot.position.y) => ray.ray.intersectPlane(new THREE.Plane(UP, -y), new THREE.Vector3());
  const bearing = (p: THREE.Vector3) => Math.atan2(p.x - pivot.position.x, p.z - pivot.position.z);
  /** What is under the pointer: the product's body, the turn ring, or nothing. */
  function under(e: PointerEvent): { kind: "move"; point: THREE.Vector3 } | { kind: "turn"; point: THREE.Vector3 } | null {
    if (!placed) return null;
    aim(e);
    const body = ray.intersectObject(pick, false)[0];
    if (body) return { kind: "move", point: body.point };
    const f = floorPoint();
    if (!f) return null;
    const r = handleRadius(), d = Math.hypot(f.x - pivot.position.x, f.z - pivot.position.z), tol = Math.max(0.03, 0.02 * f.distanceTo(o.camera.position));
    return d > r * 0.96 - tol && d < r + tol ? { kind: "turn", point: f } : null;
  }
  o.main.addEventListener("pointerdown", (e) => {
    if (e.target !== canvas || e.button !== 0) return;
    const hit = under(e);
    if (!hit) return;
    e.stopPropagation();
    e.preventDefault();
    canvas.setPointerCapture(e.pointerId);
    if (hit.kind === "move" && e.shiftKey) {
      const normal = o.camera.getWorldDirection(new THREE.Vector3()).setY(0).normalize();
      const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(normal, hit.point), from = ray.ray.intersectPlane(plane, new THREE.Vector3());
      if (from) drag = { kind: "lift", plane, from, start: pivot.position.clone() };
    } else if (hit.kind === "move" && (hungFacing() || !resting())) {
      // Hung: slide along the wall. Lifted: move through the air at this height. Either way, never back to the floor.
      const face = hungFacing(), plane = face ? new THREE.Plane().setFromNormalAndCoplanarPoint(face, hit.point) : new THREE.Plane(UP, -hit.point.y);
      const from = ray.ray.intersectPlane(plane, new THREE.Vector3());
      if (from) drag = { kind: "plane", plane, from, start: pivot.position.clone() };
    } else if (hit.kind === "move") {
      // Where on its base plane the pointer is now: keeping that offset, the product does not jump when grabbed.
      const base = floorPoint() ?? hit.point.clone().setY(pivot.position.y);
      drag = { kind: "move", offset: pivot.position.clone().sub(base).setY(0), y: pivot.position.y };
    } else drag = { kind: "turn", from: bearing(hit.point), start: pivot.rotation.y };
    handle.visible = true;
    canvas.style.cursor = "grabbing";
  }, true);
  o.main.addEventListener("pointermove", (e) => {
    if (!drag) {
      if (e.target !== canvas || e.buttons) return;
      const hit = under(e);
      handle.visible = !!hit;
      canvas.style.cursor = hit ? "grab" : "";
      return;
    }
    e.stopPropagation();
    aim(e);
    if (drag.kind === "move") {
      // Onto the surface under the pointer; where there is none (a wall, empty space), along the current height.
      const s = surfaceUnderPointer(), p = s ?? floorPoint(drag.y);
      if (!p) return;
      if (s) drag.y = Math.max(0, s.y);
      pivot.position.set(p.x + drag.offset.x, drag.y, p.z + drag.offset.z);
      const flat = Math.hypot(pivot.position.x, pivot.position.z);
      if (flat > MAX_REACH) { pivot.position.x *= MAX_REACH / flat; pivot.position.z *= MAX_REACH / flat; }
    } else if (drag.kind === "plane") {
      const p = ray.ray.intersectPlane(drag.plane, new THREE.Vector3());
      if (!p) return;
      const q = drag.start.clone().add(p.sub(drag.from));
      const flat = Math.hypot(q.x, q.z);
      if (flat > MAX_REACH) { q.x *= MAX_REACH / flat; q.z *= MAX_REACH / flat; }
      pivot.position.set(q.x, Math.min(5, Math.max(0, q.y)), q.z);
    } else if (drag.kind === "lift") {
      const p = ray.ray.intersectPlane(drag.plane, new THREE.Vector3());
      if (!p) return;
      pivot.position.set(drag.start.x, Math.min(5, Math.max(0, drag.start.y + p.y - drag.from.y)), drag.start.z);
    } else {
      const f = floorPoint();
      if (!f) return;
      pivot.rotation.y = drag.start + bearing(f) - drag.from;
    }
    sync();
  }, true);
  const drop = (e: PointerEvent) => {
    if (!drag) return;
    e.stopPropagation();
    const moved = drag.kind !== "turn";
    drag = null;
    canvas.style.cursor = "";
    pivot.rotation.y = Math.atan2(Math.sin(pivot.rotation.y), Math.cos(pivot.rotation.y)); // keep it in -180..180
    pivot.rotation.order = "YXZ";
    if (moved && placed) placed.subject = { ...placed.subject, placement: undefined };
    changed();
  };
  o.main.addEventListener("pointerup", drop, true);
  o.main.addEventListener("pointercancel", drop, true);

  // ---- placing by words ----
  // The server finds the object in the room picture set.glb was lifted from (server/place.ts). Here: rays from
  // that picture's camera through the found points into set.glb, a plane fitted to the hits (one pixel's normal
  // is noisy), and the product put on it: hung flat with its face out, or stood on top.
  function photoCamera(m: Manifest) {
    const pc = m.set.photoCamera, cam = new THREE.PerspectiveCamera(pc.fovY, pc.aspect, 0.01, 200);
    cam.position.set(...pc.position);
    cam.lookAt(...pc.target);
    cam.rotateZ(-THREE.MathUtils.degToRad(pc.rollDeg ?? 0));
    cam.updateMatrixWorld(true);
    return cam;
  }
  /** Smallest-variance direction of a point set: the normal of the plane through them (Jacobi on the 3x3 covariance). */
  function planeNormal(pts: THREE.Vector3[]) {
    const c = pts.reduce((a, p) => a.add(p), new THREE.Vector3()).multiplyScalar(1 / pts.length);
    const A = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
    for (const p of pts) { const d = [p.x - c.x, p.y - c.y, p.z - c.z]; for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) A[i][j] += d[i] * d[j]; }
    const V = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
    for (let sweep = 0; sweep < 30; sweep++) for (const [p, q] of [[0, 1], [0, 2], [1, 2]]) {
      if (Math.abs(A[p][q]) < 1e-12) continue;
      const th = 0.5 * Math.atan2(2 * A[p][q], A[q][q] - A[p][p]), cs = Math.cos(th), sn = Math.sin(th);
      for (let k = 0; k < 3; k++) { const a = A[k][p], b = A[k][q]; A[k][p] = cs * a - sn * b; A[k][q] = sn * a + cs * b; }
      for (let k = 0; k < 3; k++) { const a = A[p][k], b = A[q][k]; A[p][k] = cs * a - sn * b; A[q][k] = sn * a + cs * b; }
      for (let k = 0; k < 3; k++) { const a = V[k][p], b = V[k][q]; V[k][p] = cs * a - sn * b; V[k][q] = sn * a + cs * b; }
    }
    const k = [0, 1, 2].reduce((m, i) => (A[i][i] < A[m][m] ? i : m), 0);
    return { centre: c, normal: new THREE.Vector3(V[0][k], V[1][k], V[2][k]).normalize() };
  }
  interface Found { intent: { target: string; relation: "on" | "against" | "beside" | "in_front" | "under" | "above" | "auto"; side: "left" | "right" | null; phrase: string }; phrase: string; score: number | null; box: [number, number, number, number]; anchor: [number, number]; samples: [number, number][]; matches: number; plateUrl: string }
  /** Put the product where the found object is. Returns a sentence saying what happened. */
  function placeAt(f: Found, view?: THREE.PerspectiveCamera) {
    if (!placed || !manifest) throw new Error("put a product in the room first");
    if (!room) throw new Error("the room's surfaces are still loading; try again in a moment");
    // The picture was the user's own view (view), or, for older callers, the room's photo.
    const cam = view ?? photoCamera(manifest), r = new THREE.Raycaster();
    const cast = ([u, v]: [number, number]) => { r.setFromCamera(new THREE.Vector2(u * 2 - 1, -(v * 2 - 1)), cam); return hitRoom(r); };
    const hits = f.samples.map(cast).filter((h): h is THREE.Intersection => !!h).map((h) => h.point);
    if (hits.length < 8) throw new Error(`found "${f.phrase}" in the picture, but the room has no surface there`);
    // Trim the points farthest from the median depth (things in front of the object, holes behind it).
    const dist = hits.map((q) => q.distanceTo(cam.position)).sort((x, y) => x - y), med = dist[dist.length >> 1];
    const keep = hits.filter((q) => Math.abs(q.distanceTo(cam.position) - med) < Math.max(0.15, med * 0.08));
    const pts = keep.length >= 6 ? keep : hits;
    const { normal } = planeNormal(pts);
    const anchorHit = cast(f.anchor);
    const at = anchorHit ? anchorHit.point.clone() : pts.reduce((x, q) => x.add(q), new THREE.Vector3()).multiplyScalar(1 / pts.length);
    if (normal.dot(cam.position.clone().sub(at)) < 0) normal.negate(); // face the room, not what is behind
    const obj = new THREE.Box3().setFromPoints(pts), objMid = obj.getCenter(new THREE.Vector3());
    const s = pivot.scale.x, { size } = placed;
    const upright = Math.abs(normal.y) > 0.7; // the found surface is a floor, table or shelf top
    const footprint = Math.hypot(size.x, size.z) * s / 2;
    // Horizontal directions as seen from the room picture's camera: toward it, and to its right.
    const toCam = cam.position.clone().sub(objMid).setY(0).normalize(), right = new THREE.Vector3(-toCam.z, 0, toCam.x).negate();
    const onFloorAt = (x: number, z: number) => { pivot.rotation.set(0, pivot.rotation.y, 0, "YXZ"); pivot.position.set(x, 0, z); };
    // A click alone: stand it on a flat top, put it against anything upright.
    const asked = f.intent.relation === "auto" ? (upright ? "on" : "against") : f.intent.relation;
    // A sheet, poster or card (one side far thinner than the others) cannot stand "on" a wall or a board: it goes
    // flat against it, whatever word the sentence used.
    const sheet = Math.max(size.x, size.y, size.z) / Math.min(size.x, size.y, size.z) > 8, wall = Math.abs(normal.y) < 0.35;
    const rel = asked === "on" && sheet && wall ? "against" : asked;
    let said: string;
    if (rel === "against" && !upright) {
      // Flat against it: the product's thinnest side goes against the surface, its face out, its far edge up.
      const yaw = Math.atan2(normal.x, normal.z), dims = [size.x, size.y, size.z], thin = dims.indexOf(Math.min(...dims));
      const flat = Math.max(...dims) / Math.min(...dims) > 1.3;
      if (flat && thin === 1) pivot.rotation.set(Math.PI / 2, yaw, 0, "YXZ");        // lying flat (a sheet, a card): stand it up, face out
      else if (flat && thin === 0) pivot.rotation.set(0, yaw - Math.PI / 2, 0, "YXZ"); // thin side to side: turn it
      else pivot.rotation.set(0, yaw, 0, "YXZ");                                     // thin front to back, or a block: front out
      // Centre it on the spot, then slide it out along the surface's direction until its back is 3 mm off it.
      const q = new THREE.Quaternion().setFromEuler(pivot.rotation), box = new THREE.Box3();
      for (const x of [0, 1]) for (const y of [0, 1]) for (const z of [0, 1]) {
        box.expandByPoint(new THREE.Vector3(x ? size.x / 2 : -size.x / 2, y ? size.y : 0, z ? size.z / 2 : -size.z / 2).multiplyScalar(s).applyQuaternion(q));
      }
      const mid = box.getCenter(new THREE.Vector3());
      let back = Infinity;
      for (const x of [box.min.x, box.max.x]) for (const y of [box.min.y, box.max.y]) for (const z of [box.min.z, box.max.z]) back = Math.min(back, new THREE.Vector3(x, y, z).sub(mid).dot(normal));
      pivot.position.copy(at).sub(mid).addScaledVector(normal, 0.003 - back);
      said = "Put it against";
    } else if (rel === "beside") {
      const dir = f.intent.side === "left" ? right.clone().negate() : right;
      const half = Math.abs(obj.max.clone().sub(objMid).dot(dir)) + Math.abs(obj.min.clone().sub(objMid).dot(dir));
      const spot = objMid.clone().addScaledVector(dir, half / 2 + footprint + 0.08);
      onFloorAt(spot.x, spot.z);
      said = `Put it on the floor to the ${f.intent.side ?? "right"} of`;
    } else if (rel === "in_front") {
      const depth = Math.max(...pts.map((q) => q.clone().sub(objMid).dot(toCam)));
      const spot = objMid.clone().addScaledVector(toCam, depth + footprint + 0.15);
      onFloorAt(spot.x, spot.z);
      said = "Put it on the floor in front of";
    } else if (rel === "under") {
      onFloorAt(objMid.x, objMid.z);
      said = "Put it on the floor under";
    } else if (rel === "above") {
      pivot.rotation.set(0, pivot.rotation.y, 0, "YXZ");
      pivot.position.set(objMid.x, obj.max.y + 0.12, objMid.z);
      said = "Put it in the air above";
    } else {
      // On it (or against a flat top): upright on the surface. Pointing at its side, it goes on that thing's top.
      pivot.rotation.set(0, pivot.rotation.y, 0, "YXZ");
      let top = upright ? at : null;
      if (!top) { r.setFromCamera(new THREE.Vector2(f.anchor[0] * 2 - 1, -(f.anchor[1] * 2 - 1)), cam); ray.ray.copy(r.ray); top = surfaceUnderPointer(); }
      pivot.position.copy(top ?? at.clone().setY(0));
      said = "Stood it on";
    }
    pivot.position.y = Math.max(0, pivot.position.y);
    placed.subject = { ...placed.subject, placement: f.intent.phrase || undefined };
    changed();
    return `${said} the ${f.phrase}${f.matches > 1 ? ` (${f.matches} found, picked one)` : ""}. ${f.score != null ? `Found with ${Math.round(f.score * 100)}% confidence.` : ""}`;
  }
  let lastFound: Found | null = null;
  function showFound() {
    foundBox.replaceChildren();
    foundBox.hidden = !lastFound;
    if (!lastFound) return;
    const [cx, cy, w, h] = lastFound.box, mark = el("i");
    Object.assign(mark.style, { left: `${(cx - w / 2) * 100}%`, top: `${(cy - h / 2) * 100}%`, width: `${w * 100}%`, height: `${h * 100}%` });
    foundBox.append(el("img", { src: lastFound.plateUrl, alt: `Where the ${lastFound.phrase} is in your view` }), mark);
  }
  /** "hang this piece on the billboard": ask the server where that is, then place the product there. */
  // ---- the user's view as the picture, and clicked spots ----
  /** Nearest hit of a ray on the room: the splat (what the user sees) or set.glb (the grey-box mesh). */
  function hitRoom(rc: THREE.Raycaster) {
    const hits: { point: THREE.Vector3; distance: number }[] = [];
    const s = o.splat?.();
    if (s) { const out: { distance: number; point: THREE.Vector3; object: THREE.Object3D }[] = []; s.raycast(rc, out as unknown as THREE.Intersection[]); hits.push(...out); }
    if (room) { const h = rc.intersectObject(room, true)[0]; if (h) hits.push(h); }
    return hits.sort((a, b) => a.distance - b.distance)[0] ?? null;
  }
  /** What the user is looking at, as a JPEG no wider than 1600 px, with the camera that saw it. The product and
   *  the marker are hidden for it, so the finder sees only the room. */
  function captureView() {
    const was = layer.visible, mark = marker.visible;
    layer.visible = marker.visible = false;
    o.renderer.render(o.scene, o.camera);
    const src = o.renderer.domElement, k = Math.min(1, 1600 / src.width);
    const c = Object.assign(document.createElement("canvas"), { width: Math.round(src.width * k), height: Math.round(src.height * k) });
    c.getContext("2d")!.drawImage(src, 0, 0, c.width, c.height);
    layer.visible = was; marker.visible = mark;
    const cam = o.camera.clone();
    cam.updateMatrixWorld(true);
    return { image: c.toDataURL("image/jpeg", 0.9), width: c.width, height: c.height, cam };
  }
  /** Where a world point is in a captured picture, as normalised u, v (0..1, top left), or null if behind. */
  const toPicture = (p: THREE.Vector3, cam: THREE.PerspectiveCamera): [number, number] | null => {
    const v = p.clone().project(cam);
    return v.z > 1 ? null : [(v.x + 1) / 2, (1 - v.y) / 2];
  };
  // A clicked spot in the room: a small pin until the product is placed there.
  let picked: THREE.Vector3 | null = null, picking = false;
  const marker = new THREE.Group();
  const pin = new THREE.Mesh(new THREE.SphereGeometry(1, 16, 12), new THREE.MeshBasicMaterial({ color: 0xffd479, depthTest: false, transparent: true }));
  const stem = new THREE.Mesh(new THREE.CylinderGeometry(0.15, 0.15, 6, 8), new THREE.MeshBasicMaterial({ color: 0xffd479, depthTest: false, transparent: true }));
  stem.position.y = 3;
  marker.add(pin, stem);
  marker.renderOrder = 15;
  marker.visible = false;
  o.scene.add(marker);
  function setPicked(p: THREE.Vector3 | null) {
    picked = p;
    marker.visible = !!p;
    if (p) { marker.position.copy(p); marker.scale.setScalar(Math.max(0.01, p.distanceTo(o.camera.position) * 0.008)); }
  }

  /** "put it on the bench", a click on the bench, or both. A click alone is placed here, free; words go to the
   *  server, which finds the object in what the user is looking at (guided by the click, if any). */
  async function placeByWords(text: string, spot: THREE.Vector3 | null = null) {
    if (!placed) throw new Error("put a product in the room first");
    const shot = captureView();
    if (!text) {
      if (!spot) throw new Error("type where it goes, or click a spot in the room first");
      const at = toPicture(spot, shot.cam);
      if (!at) throw new Error("the spot you clicked is behind the camera; turn toward it and try again");
      // Points around the click, to tell a flat top from a wall.
      const d = 0.012, samples: [number, number][] = [];
      for (let i = -2; i <= 2; i++) for (let j = -2; j <= 2; j++) samples.push([at[0] + i * d, at[1] + j * d * (shot.width / shot.height)]);
      const said = placeAt({ intent: { target: "the spot you clicked", relation: "auto", side: null, phrase: "" }, phrase: "spot you clicked", score: null, box: [at[0], at[1], 0.05, 0.05], anchor: at, samples, matches: 1, plateUrl: shot.image }, shot.cam);
      lastFound = null;
      showFound();
      setPicked(null);
      return said;
    }
    const uv = spot ? toPicture(spot, shot.cam) : null;
    const res = await fetch("/api/place", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ scene: sceneName, text, image: shot.image, point: uv ? [uv[0] * shot.width, uv[1] * shot.height] : null }) });
    const out = await res.json();
    if (!res.ok) throw new Error(out.error);
    // The live search failed, timed out or found nothing in this view, and these words were placed in this room
    // before: the server answers with where the product went then (scenes/<name>/placements.json).
    const usePose = (rec: { target: string; phrase: string; pose: { position: number[]; rotation: number[] } }, why: string) => {
      pivot.rotation.set(rec.pose.rotation[0], rec.pose.rotation[1], rec.pose.rotation[2], "YXZ");
      pivot.position.set(rec.pose.position[0], rec.pose.position[1], rec.pose.position[2]);
      placed!.subject = { ...placed!.subject, placement: rec.phrase || undefined };
      changed();
      lastFound = null;
      showFound();
      setPicked(null);
      return `Put it at the ${rec.target}, where it went last time (${why}).`;
    };
    if (out.recorded && !out.found) return usePose(out.recorded, String(out.why ?? "the live search did not answer"));
    if (!out.found) throw new Error(`Could not find "${out.intent.target}" (or ${out.intent.synonyms.join(", ")}) in your view. Turn toward it, or click on it and try again.`);
    out.found.plateUrl = shot.image; // show what was found on the picture that was sent
    lastFound = out.found;
    let said: string;
    try { said = placeAt(out.found, shot.cam); }
    catch (e) {
      // Found in the picture, but the room has no surface there to put it on: the recorded place, if there is one.
      const rec = await fetch("/api/place", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ scene: sceneName, text, recordedOnly: true }) }).then((r) => r.json()).catch(() => null);
      if (rec?.recorded) return usePose(rec.recorded, String((e as Error).message ?? e));
      throw e;
    }
    showFound();
    setPicked(null);
    // The same words in the same room go to exactly the same place. The deepest point of a wide object (a board,
    // a wall) moves by half a metre with the view, so an answer on the same object (within 1.5 m, facing the same
    // way) takes the place recorded for these words; a preview or final made for that place then still matches.
    // A record marked "locked" in placements.json always wins: a rehearsed placement cannot drift on stage.
    const prev = out.previous as { target: string; locked?: boolean; productId?: string; pose: { position: number[]; rotation: number[] } } | null | undefined;
    if (prev && prev.productId === placed!.subject.productId) {
      const near = pivot.position.distanceTo(new THREE.Vector3(prev.pose.position[0], prev.pose.position[1], prev.pose.position[2])) < 1.5
        && Math.abs(Math.atan2(Math.sin(pivot.rotation.y - prev.pose.rotation[1]), Math.cos(pivot.rotation.y - prev.pose.rotation[1]))) < 0.4;
      if (near || prev.locked) {
        pivot.rotation.set(prev.pose.rotation[0], prev.pose.rotation[1], prev.pose.rotation[2], "YXZ");
        pivot.position.set(prev.pose.position[0], prev.pose.position[1], prev.pose.position[2]);
        changed();
        return near ? said : `Put it at the ${prev.target}, where it went last time (the live search pointed somewhere else).`;
      }
    }
    // Remember where these words put the product in this room: the fallback when the live search cannot answer.
    if (!DEBUG.has("nosave")) fetch("/api/place-record", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
      scene: sceneName, text, target: out.found.phrase || out.intent.target, phrase: out.intent.phrase, productId: placed!.subject.productId,
      pose: { position: pivot.position.toArray(), rotation: [pivot.rotation.x, pivot.rotation.y, pivot.rotation.z] },
    }) }).catch(() => {});
    return said;
  }

  // ---- panel ----
  const style = el("style");
  style.textContent = `
    #product .row { display: flex; gap: 8px; align-items: center; margin-top: 8px; }
    #product .row > * { min-width: 0; }
    #product select, #product input[type=text], #product input[type=number] { flex: 1; padding: 8px; border-radius: 8px; border: 1px solid var(--line); background: var(--field); color: inherit; font: inherit; }
    #product input[type=number] { flex: 0 0 84px; }
    #product input[type=range] { flex: 1; }
    #product input[type=file] { width: 100%; margin-top: 8px; font: inherit; color: var(--dim); }
    #product label { color: var(--dim); white-space: nowrap; }
    #product output { flex: 0 0 44px; text-align: right; color: var(--dim); }
    #product details { margin-top: 12px; }
    #product summary { cursor: pointer; }
    #product .msg { margin-top: 8px; }
    #product .msg.bad { color: var(--bad); }
    #product .words { display: grid; gap: 8px; margin-top: 12px; padding: 10px; border: 1px solid var(--tip-line); background: var(--tip-bg); border-radius: 8px; }
    #product .words b { font-size: 12.5px; }
    #product .words button.picking { background: var(--accent); border-color: var(--accent); color: var(--accent-ink); font-weight: 600; }
    #product .found { position: relative; border-radius: 6px; overflow: hidden; }
    #product .found img { display: block; width: 100%; }
    #product .found i { position: absolute; border: 2px solid var(--blue); border-radius: 3px; box-shadow: 0 0 0 9999px rgba(0,0,0,.35); }
    #product a.dl { display: inline-block; padding: 8px 12px; border-radius: 8px; border: 1px solid var(--line); background: var(--raised); color: inherit; text-decoration: none; font: inherit; white-space: nowrap; }
    #product a.dl:hover { border-color: var(--line-strong); }`;
  const pickSel = el("select"), placeBtn = el("button", { textContent: "Place" });
  const sizeIn = el("input", { type: "number", step: "0.01", min: "0.01", max: "10" }), turnIn = el("input", { type: "range", min: "-180", max: "180", step: "1" }), turnOut = el("output");
  const resetBtn = el("button", { textContent: "Back to the spot" }), removeBtn = el("button", { textContent: "Remove" }), dlBtn = el("a", { className: "dl", textContent: "Download .glb", hidden: true });
  const heightIn = el("input", { type: "number", step: "0.01", min: "0", max: "5", id: "productHeight" }), floorBtn = el("button", { textContent: "On the floor" });
  const tiltIn = el("input", { type: "range", min: "-180", max: "180", step: "1", id: "productTilt" }), tiltOut = el("output");
  const rollIn = el("input", { type: "range", min: "-180", max: "180", step: "1", id: "productRoll" }), rollOut = el("output");
  const uprightBtn = el("button", { textContent: "Upright" });
  const wordsIn = el("input", { type: "text", id: "productWords", placeholder: "e.g. on the bench, next to the sofa" }), wordsBtn = el("button", { textContent: "Place it" });
  const wordsMsg = el("p", { className: "msg" }), foundBox = el("div", { className: "found", hidden: true });
  const words = el("div", { className: "words" }, el("b", { textContent: "Say or click where it goes" }), el("div", { className: "row", style: "margin-top:0" }, wordsIn, wordsBtn),
    el("p", { className: "cost", textContent: "Type where it goes, or press Place it and click the spot." }), wordsMsg, foundBox);
  const edit = el("div", { hidden: true },
    words,
    el("div", { className: "row" }, el("label", { textContent: "Longest side" }), sizeIn, el("label", { textContent: "m" })),
    el("div", { className: "row" }, el("label", { textContent: "Turn" }), turnIn, turnOut),
    el("div", { className: "row" }, el("label", { textContent: "Tilt", htmlFor: "productTilt", title: "Tip it forward or back" }), tiltIn, tiltOut),
    el("div", { className: "row" }, el("label", { textContent: "Roll", htmlFor: "productRoll", title: "Tip it to the side" }), rollIn, rollOut, uprightBtn),
    el("div", { className: "row" }, el("label", { textContent: "Height", htmlFor: "productHeight" }), heightIn, el("label", { textContent: "m" }), floorBtn),
    el("div", { className: "row", style: "flex-wrap:wrap" }, resetBtn, removeBtn, dlBtn),
    el("p", { className: "cost", textContent: "Drag to move: it lands on what is under the pointer. Shift+drag lifts. Drag the ring to turn." }));
  const photoIn = el("input", { type: "file", accept: "image/jpeg,image/png,image/webp" }), nameIn = el("input", { type: "text", placeholder: "Name, for example: blue kettle" });
  const newSizeIn = el("input", { type: "number", step: "0.01", min: "0.01", max: "10", placeholder: "0.30" }), makeBtn = el("button", { textContent: "Make 3D model", className: "primary" });
  makeBtn.style.marginTop = "10px";
  // A 3D model made elsewhere: any common format, converted to GLB here (web/modelImport.ts), then prepared on the
  // server like every other product. Free.
  const modelIn = el("input", { type: "file", multiple: true, accept: ACCEPT, id: "modelFile" }), modelNameIn = el("input", { type: "text", placeholder: "Name, for example: oak chair" });
  const modelSizeIn = el("input", { type: "number", step: "0.01", min: "0.01", max: "10", placeholder: "0.30" }), upSel = el("select", {}, el("option", { value: "y", textContent: "Y is up (most models)" }), el("option", { value: "z", textContent: "Z is up (CAD, 3D printing)" }));
  const uploadBtn = el("button", { textContent: "Add this model", className: "primary" });
  uploadBtn.style.marginTop = "10px";
  modelNameIn.addEventListener("input", () => delete modelNameIn.dataset.auto);
  modelIn.addEventListener("change", () => {
    const main = [...(modelIn.files ?? [])].find((f) => /\.(glb|gltf|obj|fbx|stl|ply|dae|3mf|usdz|3ds)$/i.test(f.name));
    if (!main) return;
    // Name it after the file, unless the user typed a name of their own.
    if (!modelNameIn.value || modelNameIn.dataset.auto) { modelNameIn.value = main.name.replace(/\.[^.]+$/, "").replace(/[_-]+/g, " "); modelNameIn.dataset.auto = "1"; }
    upSel.value = defaultUp(main.name);
  });
  const msg = el("p", { className: "msg" });
  const panel = el("div", { id: "product", hidden: true },
    el("h2", { textContent: "Product" }),
    el("div", { className: "row" }, pickSel, placeBtn),
    edit,
    el("details", {},
      el("summary", { textContent: "Use your own 3D model" }),
      el("p", { className: "cost", textContent: "Any .glb, .gltf, .obj, .fbx, .stl, .ply, .dae, .3mf, .usdz or .3ds, with its texture files. Free." }),
      modelIn,
      el("div", { className: "row" }, modelNameIn),
      el("div", { className: "row" }, el("label", { textContent: "Longest side" }), modelSizeIn, el("label", { textContent: "m" })),
      el("div", { className: "row" }, upSel),
      uploadBtn),
    el("details", {},
      el("summary", { textContent: "New product from a photo" }),
      photoIn,
      el("div", { className: "row" }, nameIn),
      el("div", { className: "row" }, el("label", { textContent: "Longest side" }), newSizeIn, el("label", { textContent: "m" })),
      makeBtn,
      el("p", { className: "cost", textContent: "One clear photo of one object. About $0.40 (Hyper3D Rodin V2.5), a few minutes." })),
    msg, style);
  const tabBox = document.getElementById("tab-product");
  if (tabBox) tabBox.insertBefore(panel, tabBox.querySelector("button.next"));
  else { const scenesBox = document.getElementById("scenes")?.parentElement; scenesBox?.parentElement?.insertBefore(panel, scenesBox); }
  // Typing here must not walk the camera (the 360 view listens for W A S D and the arrow keys on the window).
  for (const type of ["keydown", "keyup"]) panel.addEventListener(type, (e) => e.stopPropagation());

  const say = (text: string, bad = false) => { msg.textContent = text; msg.classList.toggle("bad", bad); };
  function showPanel() {
    panel.hidden = !sceneName;
    edit.hidden = !placed;
    placeBtn.disabled = !products.some((p) => p.id === pickSel.value && p.glbUrl);
    if (!placed) return;
    if (document.activeElement !== sizeIn) sizeIn.value = (Math.max(placed.size.x, placed.size.y, placed.size.z) * pivot.scale.x).toFixed(2);
    if (document.activeElement !== heightIn) heightIn.value = pivot.position.y.toFixed(2);
    for (const [inp, out, v] of [[tiltIn, tiltOut, pivot.rotation.x], [rollIn, rollOut, pivot.rotation.z]] as const) {
      const d = Math.round(THREE.MathUtils.radToDeg(v));
      if (document.activeElement !== inp) inp.value = String(d);
      out.textContent = `${d}°`;
    }
    const deg = Math.round(THREE.MathUtils.radToDeg(pivot.rotation.y));
    turnIn.value = String(deg);
    turnOut.textContent = `${deg}°`;
    const glbHref = placed.subject.assetUrl ? resolveUrl(placed.subject.assetUrl) : "";
    dlBtn.hidden = !glbHref;
    if (glbHref) {
      dlBtn.href = glbHref;
      dlBtn.download = `${placed.subject.productId ?? "product"}.glb`;
    }
  }
  async function refreshProducts(select?: string) {
    products = ((await (await fetch("/api/products")).json()) as { products: ProductRow[] }).products;
    const keep = select ?? placed?.subject.productId ?? pickSel.value;
    pickSel.replaceChildren(...products.map((p) => el("option", { value: p.id, textContent: p.name + (p.building ? " (being made)" : p.error ? " (failed)" : ""), disabled: !p.glbUrl })));
    if (products.some((p) => p.id === keep)) pickSel.value = keep;
    showPanel();
    return products;
  }
  /** Stand a product on the spot: the origin of the scene, facing the capture camera (+Z). */
  async function placeProduct(id: string) {
    const p = products.find((x) => x.id === id);
    if (!p?.glbUrl) return;
    say("");
    const model = await loadModel(p.glbUrl), size = new THREE.Box3().setFromObject(model).getSize(new THREE.Vector3());
    const scale = (p.realSizeM ?? 0.3) / Math.max(size.x, size.y, size.z);
    await place({ assetUrl: p.glbUrl, ...(p.proxyGlbUrl ? { proxyGlbUrl: p.proxyGlbUrl } : {}), realSizeM: p.realSizeM ?? 0.3, sourcePhotoUrl: "", productId: id, transform: { position: [0, 0, 0], rotationY: 0, scale } });
    // `position` belongs to the raw model, whose own origin need not be its bottom centre: put the PIVOT on the spot.
    pivot.position.set(0, 0, 0);
    changed();
  }
  placeBtn.addEventListener("click", () => placeProduct(pickSel.value).catch((e) => say(String(e.message ?? e), true)));
  pickSel.addEventListener("change", showPanel);
  sizeIn.addEventListener("input", () => {
    const want = Number(sizeIn.value);
    if (!placed || !(want >= 0.01 && want <= 10)) return;
    pivot.scale.setScalar(want / Math.max(placed.size.x, placed.size.y, placed.size.z));
    changed();
  });
  turnIn.addEventListener("input", () => { if (placed) { pivot.rotation.y = THREE.MathUtils.degToRad(Number(turnIn.value)); changed(); } });
  tiltIn.addEventListener("input", () => { if (placed) { pivot.rotation.x = THREE.MathUtils.degToRad(Number(tiltIn.value)); changed(); } });
  rollIn.addEventListener("input", () => { if (placed) { pivot.rotation.z = THREE.MathUtils.degToRad(Number(rollIn.value)); changed(); } });
  uprightBtn.addEventListener("click", () => { if (placed) { pivot.rotation.x = pivot.rotation.z = 0; changed(); } });
  function showPick() {
    wordsBtn.textContent = picking ? "Click the spot in the room…" : "Place it";
    wordsBtn.classList.toggle("picking", picking);
    o.main.style.cursor = picking ? "crosshair" : "";
  }
  window.addEventListener("keydown", (e) => { if (picking && e.key === "Escape") { picking = false; showPick(); wordsMsg.textContent = ""; } });
  // Picking (Place it with no words): the next click places the product there. Alt+click, any time: marks the
  // object the words are about. Either way the click does not turn the view.
  o.main.addEventListener("pointerdown", (e) => {
    if ((!picking && !e.altKey) || !placed || e.target !== canvas || e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    aim(e);
    const h = hitRoom(ray);
    const placeNow = picking;
    picking = false;
    showPick();
    if (!h) { wordsMsg.className = "msg bad"; wordsMsg.textContent = "Nothing of the room there; click on a surface."; return; }
    setPicked(h.point.clone());
    if (placeNow) runWords();
    else { wordsMsg.className = "msg"; wordsMsg.textContent = "Marked. Type what is there (\"on the bench\") and press Place it."; }
  }, true);
  const runWords = async () => {
    const text = wordsIn.value.trim();
    if (text.length > 0 && text.length < 3) return wordsIn.focus();
    if (!text && !picked) { picking = true; showPick(); wordsMsg.className = "msg"; wordsMsg.textContent = "Click the spot in the room where it goes (Esc to cancel)."; return; }
    wordsBtn.disabled = true;
    wordsMsg.className = "msg";
    wordsMsg.textContent = text ? "Looking for it in your view… (about 5 to 10 s)" : "Placing it…";
    try { wordsMsg.textContent = await placeByWords(text, picked); }
    catch (e) { wordsMsg.className = "msg bad"; wordsMsg.textContent = String((e as Error).message ?? e); }
    finally { wordsBtn.disabled = false; }
  };
  wordsBtn.addEventListener("click", runWords);
  twoClicks(wordsBtn, { armed: () => paidText("about 1¢"), when: () => !!wordsIn.value.trim() && !picking }); // a click alone is free
  wordsIn.addEventListener("keydown", (e) => { if (e.key === "Enter") wordsBtn.click(); }); // through the same paid check
  resetBtn.addEventListener("click", () => { if (placed) { pivot.position.set(0, 0, 0); pivot.rotation.set(0, 0, 0, "YXZ"); changed(); } });
  heightIn.addEventListener("input", () => { const v = Number(heightIn.value); if (placed && v >= 0 && v <= 5) { pivot.position.y = v; changed(); } });
  floorBtn.addEventListener("click", () => { if (placed) { pivot.position.y = 0; changed(); } });
  removeBtn.addEventListener("click", () => { unplace(); save(null); showPanel(); });

  // ---- a new product from a photo (paid; runs on the server) ----
  async function follow(id: string) {
    makeBtn.disabled = true;
    try {
      for (;;) {
        const st = await fetch(`/products/${id}/status.json?t=${Date.now()}`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
        if (st?.error) throw new Error(st.error);
        if (st?.done) break;
        say(`${st?.message ?? "Starting"}…`);
        await new Promise((r) => setTimeout(r, 2000));
      }
      await refreshProducts(id);
      if (sceneName) await placeProduct(id);
      say("Ready. It stands on the product spot.");
    } finally {
      makeBtn.disabled = false;
    }
  }
  uploadBtn.addEventListener("click", async () => {
    const files = [...(modelIn.files ?? [])], size = Number(modelSizeIn.value);
    if (!files.length) return say("Choose a 3D model file first.", true);
    if (!(size >= 0.01 && size <= 10)) return say("Type the product's longest side in metres, for example 0.30.", true);
    uploadBtn.disabled = true;
    try {
      say("Reading the model…");
      const m = await toGlb(files, upSel.value as "y" | "z");
      say(`Read it: ${m.triangles.toLocaleString()} triangles${m.textures ? `, ${m.textures} texture${m.textures === 1 ? "" : "s"}` : ", no textures"}. Sending…`);
      const name = modelNameIn.value.trim() || m.name;
      const res = await fetch(`/api/product-model?${new URLSearchParams({ name, size: String(size), file: files.map((f) => f.name).join(", ") })}`, { method: "POST", body: m.glb });
      const out = await res.json();
      if (!res.ok) throw new Error(out.error);
      if (m.missing.length) say(`Note: the model refers to ${m.missing.join(", ")}, which you did not pick; those parts will have no texture.`, true);
      await follow(out.id);
    } catch (e) { say(String((e as Error).message ?? e), true); refreshProducts(); }
    finally { uploadBtn.disabled = false; }
  });
  twoClicks(makeBtn, { armed: () => paidText("about $0.40 (Rodin 2.5)") });
  makeBtn.addEventListener("click", async () => {
    const file = photoIn.files?.[0], size = Number(newSizeIn.value);
    if (!file) return say("Choose a photo first.", true);
    if (!(size >= 0.01 && size <= 10)) return say("Type the product's longest side in metres, for example 0.30.", true);
    const ext = file.type === "image/png" ? "png" : file.type === "image/webp" ? "webp" : "jpg";
    const name = nameIn.value.trim() || file.name.replace(/\.[^.]+$/, "");
    say("Sending the photo…");
    const res = await fetch(`/api/product?${new URLSearchParams({ name, size: String(size), ext })}`, { method: "POST", body: file });
    const out = await res.json();
    if (!res.ok) return say(out.error, true);
    follow(out.id).catch((e) => { say(String(e.message ?? e), true); refreshProducts(); });
  });

  if (DEBUG.has("product")) (window as unknown as Record<string, unknown>).__product = { layer, pivot, sync, scene: o.scene, camera: o.camera, room: () => room, ray, surface: () => surfaceUnderPointer() };

  return {
    /** Call when a scene has been loaded: shows that scene's product, if it has one. */
    async load(name: string, m: Manifest) {
      sceneName = name;
      manifest = m;
      unplace();
      say("");
      const list = await refreshProducts(m.subject?.productId);
      await light(name, m).catch((e) => console.warn("product light:", e));
      loadRoom(m).catch((e) => console.warn("room surfaces:", e)); // for landing the product on tables; not awaited
      if (m.subject) await place(m.subject);
      showPanel();
      const making = list.find((p) => p.building);
      if (making && !makeBtn.disabled) follow(making.id).catch((e) => say(String(e.message ?? e), true));
    },
    get manifest() { return manifest; },
    /** "hang this piece on the billboard" (also used by the shot planner). Returns what was done. */
    placeByWords: (text: string) => placeByWords(text, null),
    /** Hide (or show) the turn ring and the pin, e.g. while the colour preview renders. Returns how to undo it. */
    helpers(on: boolean, greyProduct = false) {
      const h = handle.visible, m = marker.visible;
      if (!on) handle.visible = marker.visible = false;
      // Grey preview: the product plain grey, like the grey-box stand-in the finish model knows.
      const swapped: [THREE.Mesh, THREE.Material | THREE.Material[]][] = [];
      if (greyProduct && placed) {
        const grey = new THREE.MeshStandardMaterial({ color: 0x9a9a9a, roughness: 0.85, metalness: 0 }); // mid grey: stands out from white gallery walls
        placed.model.traverse((x) => { const mesh = x as THREE.Mesh; if (mesh.isMesh) { swapped.push([mesh, mesh.material]); mesh.material = grey; } });
      }
      return () => { handle.visible = h; marker.visible = m; for (const [mesh, mat] of swapped) mesh.material = mat; };
    },
    /** Resolves when the last change to the product has been written to scene.json. */
    saved: () => pendingSave,
    /** Where the product stands right now, in metres: bottom centre on the floor, width / height / depth, turn. */
    get subject(): { name: string; base: Vec3; size: Vec3; rotationY: number } | null {
      if (!placed) return null;
      const s = pivot.scale.x, { size, subject } = placed;
      if (Math.abs(pivot.rotation.x) < 1e-4 && Math.abs(pivot.rotation.z) < 1e-4) return { name: products.find((p) => p.id === subject.productId)?.name ?? "product", base: [pivot.position.x, pivot.position.y, pivot.position.z], size: [size.x * s, size.y * s, size.z * s], rotationY: pivot.rotation.y };
      // Tilted or hung: the box it takes up in the room, so the shots still frame all of it.
      pivot.updateMatrixWorld(true);
      const b = new THREE.Box3().setFromObject(placed.model), bs = b.getSize(new THREE.Vector3()), bc = b.getCenter(new THREE.Vector3());
      return { name: products.find((p) => p.id === subject.productId)?.name ?? "product", base: [bc.x, b.min.y, bc.z], size: [bs.x, bs.y, bs.z], rotationY: pivot.rotation.y };
    },
  };
}

const DEBUG = new URLSearchParams(location.search);
const ENV_TURN = Number(DEBUG.get("envturn") ?? 90) * (Math.PI / 180);
const ENV_GAIN = Number(DEBUG.get("envgain") ?? 1.7);

/** A soft round patch, darkest in the middle: the alpha of the contact shadow. */
function blobTexture() {
  const c = document.createElement("canvas");
  c.width = c.height = 128;
  const g = c.getContext("2d")!, grad = g.createRadialGradient(64, 64, 0, 64, 64, 64);
  grad.addColorStop(0, "#fff");
  grad.addColorStop(0.4, "#c8c8c8");
  grad.addColorStop(0.7, "#484848");
  grad.addColorStop(1, "#000");
  g.fillStyle = grad;
  g.fillRect(0, 0, 128, 128);
  return new THREE.CanvasTexture(c);
}
