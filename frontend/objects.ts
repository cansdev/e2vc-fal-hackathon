// Objects page: the scene splat split into a background and one splat per object (local-gpu/split_splat.py),
// each object movable. Phase one of the movable-objects plan: holes stay visible where an object stood.
// URL: /objects.html?scene=<name>
//   &move=<id>:<dx>,<dz>,<rotDeg>[;...]   start with objects already moved (for links and checks)
//   &select=<id>
//   &completed=0                          show the captured shells instead of the completed objects
//   &fill=0                               show the background with its holes instead of the filled one
//   &yaw=<deg>                            360 degree scenes: turn the start view
//   &nosave=1                             write nothing to disk (checks)
// The scene document is scenes/<name>/objects.json. Every move is saved into it shortly after the object is let
// go ("Save room" saves at once; POST /api/objects/save): the places are there again when the page is opened,
// and the scene page shows the room that way (web/roomObjects.ts).
import { SparkRenderer, SplatMesh } from "@sparkjsdev/spark";
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { TransformControls } from "three/addons/controls/TransformControls.js";
import type { SceneManifest, Vec3 } from "../backend/shared/scene";
import { createLighting } from "./lighting";
import { nearestDepth, sphereMesh } from "./roomProxy";
import { onTheme } from "./theme";

interface Transform { position: Vec3; rotationY: number; scale: number }
interface ObjectDoc {
  id: string; label: string; splatUrl: string; gaussians: number;
  bbox: { min: Vec3; max: Vec3 }; pivot: Vec3; footprint: [number, number][]; color: [number, number, number];
  transform: Transform;
  fixed?: boolean; // part of the building (a radiator): checked by a vision model, shown in place, not movable
  locked?: string; // no usable completed version: it cannot be picked, but it still rides along with its parent
  parent?: string; // the object it stands on (a lamp on the sideboard): it moves when the parent moves
  // The object regenerated whole by fal-ai/sam-3/3d-objects and placed back (local-gpu/place_sam3d.py).
  completed?: { splatUrl: string; gaussians: number; bbox: { min: Vec3; max: Vec3 } };
}
// background.filled: the background with the holes behind the objects filled in (local-gpu/fill_background.py).
interface SceneDoc { version: 1; scene: string; background: { splatUrl: string; gaussians: number; filled?: { splatUrl: string; gaussians: number } }; objects: ObjectDoc[] }
interface Item { doc: ObjectDoc; group: THREE.Group; proxy: THREE.Mesh; outline: THREE.LineSegments; button: HTMLButtonElement; readout: HTMLElement; gaussians: number; locked: boolean }

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const q = new URLSearchParams(location.search);
const sceneName = q.get("scene") ?? "gen-living";
const json = async <T>(url: string) => {
  const r = await fetch(`${url}?t=${Date.now()}`);
  if (!r.ok) throw new Error(`${url}: ${r.status}`);
  return (await r.json()) as T;
};

// ---- viewer (same conventions as the scene page) ----
const main = document.querySelector("main")!;
const renderer = new THREE.WebGLRenderer({ antialias: false, preserveDrawingBuffer: q.has("shot") });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
// Holes read as "not built", not as black: a grey a step off the page background, per theme.
onTheme((t) => renderer.setClearColor(t === "dark" ? 0x3a3e46 : 0xdfe3ea));
main.prepend(renderer.domElement);
const scene = new THREE.Scene();
scene.add(new SparkRenderer({ renderer }));
const camera = new THREE.PerspectiveCamera(50, 1, 0.05, 200);
const orbit = new OrbitControls(camera, renderer.domElement);
orbit.enableDamping = true;
const gizmo = new TransformControls(camera, renderer.domElement);
gizmo.setSpace("world");
scene.add(gizmo.getHelper());
gizmo.addEventListener("dragging-changed", (e) => { orbit.enabled = !(e as unknown as { value: boolean }).value; });

let manifest: Pick<SceneManifest, "set"> & { generated?: { kind?: "panorama" } };
const isPano = () => manifest?.generated?.kind === "panorama"; // a 360 degree scene: the camera stands inside the room
let doc: SceneDoc;
let background: SplatMesh;
const items: Item[] = [];
let selected: Item | null = null;
let mode: "translate" | "rotate" = "translate";

// Lights (web/lighting.ts, docs/LIGHTING.md): the same scenes/<name>/lights.json as the scene page. Here they
// shine on the room WITHOUT its furniture plus one shell per object, each made from that object's own splat as
// seen from the capture point, so a moved object takes its shading and its shadow with it.
const plys = new Map<string, Promise<ArrayBuffer>>(); // each .ply is needed twice (room, then its own shell)
const plyOf = (url: string) => { if (!plys.has(url)) plys.set(url, fetch(url).then((r) => { if (!r.ok) throw new Error(`${url}: ${r.status}`);
  // The dev server answers a missing file with its HTML page: the split splats are made on a GPU machine (local-gpu/README.md) and are not in git.
  if (/html/.test(r.headers.get("content-type") ?? "")) throw new Error(`${url.split("/").pop()} is not on this machine. The furniture splats are made by local-gpu/ (see local-gpu/README.md) and are not in git: copy scenes/${sceneName}/objects/*.ply from the machine that made them.`);
  return r.arrayBuffer(); })); return plys.get(url)!; };
const lighting = createLighting({
  scene, camera, renderer, main: main as HTMLElement, refs: false, shotHook: false,
  room: async (name, m) => {
    const bg = doc.background.filled && q.get("fill") !== "0" ? doc.background.filled : doc.background, centre = m.set.photoCamera.position;
    // Nothing of the room can be in front of an object as it was captured: the nearest object in every direction.
    const front = new Float32Array(768 * 384).fill(Infinity);
    for (const o of doc.objects) { const d = nearestDepth(await plyOf(`/${name}/${shownOf(o).splatUrl}`), centre); for (let i = 0; i < d.length; i++) if (d[i] < front[i]) front[i] = d[i]; }
    return new THREE.Mesh(sphereMesh(await plyOf(`/${name}/${bg.splatUrl}`), centre, 768, 384, true, front), new THREE.MeshBasicMaterial());
  },
});
/** The splat an object is shown with: the completed one when there is one (and ?completed=0 is not set). */
const shownOf = (o: ObjectDoc) => (!o.fixed && o.completed && q.get("completed") !== "0" ? o.completed : o);

function resize() {
  const w = main.clientWidth, h = main.clientHeight;
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  if (manifest && isPano()) camera.fov = 70; // inside the room: a normal wide lens (same as the scene page)
  else if (manifest) {
    const pc = manifest.set.photoCamera, half = THREE.MathUtils.degToRad(pc.fovY) / 2;
    camera.fov = THREE.MathUtils.radToDeg(2 * Math.min(half, Math.atan((Math.tan(half) * pc.aspect) / camera.aspect)));
  }
  camera.updateProjectionMatrix();
}
new ResizeObserver(resize).observe(main);

function home() {
  const pc = manifest.set.photoCamera;
  camera.position.set(...pc.position);
  if (isPano()) {
    // Stand where the panorama was taken. The orbit pivot sits just in front of the eye, so dragging turns the
    // head instead of circling a far point. ?yaw=<deg> turns the start view (0 = facing the product spot).
    const d = new THREE.Vector3(...pc.target).sub(camera.position).normalize().applyAxisAngle(new THREE.Vector3(0, 1, 0), THREE.MathUtils.degToRad(Number(q.get("yaw") ?? 0)));
    orbit.target.copy(camera.position).addScaledVector(d, 0.05);
    orbit.enableZoom = false; // the wheel walks instead (below)
  } else orbit.target.set(...pc.target);
  orbit.update();
}
renderer.domElement.addEventListener("wheel", (e) => {
  if (!manifest || !isPano()) return;
  e.preventDefault();
  const step = camera.getWorldDirection(new THREE.Vector3()).multiplyScalar(-e.deltaY * 0.002);
  camera.position.add(step);
  orbit.target.add(step);
}, { passive: false });

// ---- objects ----
/** doc.transform -> the object's group. The group sits at the pivot, so it turns and scales about the pivot. */
function place(it: Item) {
  const { pivot, transform: t } = it.doc;
  it.group.position.set(pivot[0] + t.position[0], pivot[1] + t.position[1], pivot[2] + t.position[2]);
  it.group.rotation.set(0, t.rotationY, 0);
  it.group.scale.setScalar(t.scale);
  carry(it);
}
/** Whatever stands on this object goes where it goes: same turn, and its place relative to the parent kept.
 *  A child moved on its own snaps back to its place on the parent the next time the parent moves. */
function carry(parent: Item) {
  const tp = parent.doc.transform, up = new THREE.Vector3(0, 1, 0);
  for (const c of items.filter((i) => i.doc.parent === parent.doc.id)) {
    const rest = new THREE.Vector3(c.doc.pivot[0] - parent.doc.pivot[0], c.doc.pivot[1] - parent.doc.pivot[1], c.doc.pivot[2] - parent.doc.pivot[2]);
    const at = parent.group.position.clone().add(rest.applyAxisAngle(up, tp.rotationY).multiplyScalar(tp.scale));
    c.doc.transform = { position: [round(at.x - c.doc.pivot[0]), round(at.y - c.doc.pivot[1]), round(at.z - c.doc.pivot[2])], rotationY: tp.rotationY, scale: 1 };
    place(c);
  }
}
/** The group (after a drag) -> doc.transform. */
function record(it: Item) {
  const { pivot, transform: t } = it.doc, p = it.group.position;
  t.position = [round(p.x - pivot[0]), round(p.y - pivot[1]), round(p.z - pivot[2])];
  t.rotationY = round(new THREE.Euler().setFromQuaternion(it.group.quaternion, "YXZ").y);
  carry(it);
}
const round = (x: number) => Math.round(x * 1e4) / 1e4;
const moved = (t: Transform) => t.position.some((v) => Math.abs(v) > 1e-4) || Math.abs(t.rotationY) > 1e-4 || Math.abs(t.scale - 1) > 1e-4;

/** Which other objects this one's box runs into, using the proxies (floor-plane overlap of the boxes). */
function overlaps(it: Item): string[] {
  const a = new THREE.Box3().setFromObject(it.proxy);
  return items.filter((o) => o !== it).filter((o) => {
    const b = new THREE.Box3().setFromObject(o.proxy);
    return a.min.x < b.max.x && a.max.x > b.min.x && a.min.z < b.max.z && a.max.z > b.min.z && a.min.y < b.max.y && a.max.y > b.min.y;
  }).map((o) => o.doc.id);
}

function refresh() {
  for (const it of items) {
    const t = it.doc.transform;
    it.readout.textContent = moved(t)
      ? `moved ${t.position[0].toFixed(2)}, ${t.position[2].toFixed(2)} m · turned ${THREE.MathUtils.radToDeg(t.rotationY).toFixed(0)}°`
      : `${it.gaussians.toLocaleString()} Gaussians`;
    it.button.classList.toggle("active", it === selected);
    it.outline.visible = !it.locked && $<HTMLInputElement>("show-proxy").checked;
    (it.outline.material as THREE.LineBasicMaterial).opacity = it === selected ? 1 : 0.35;
  }
  const status = $("status");
  if (!selected) { status.textContent = ""; status.className = ""; return; }
  const hit = overlaps(selected);
  status.className = hit.length ? "warn" : "";
  status.textContent = `${selected.doc.id} (${selected.doc.label})` + (hit.length ? `\noverlaps ${hit.join(", ")}` : "");
  (selected.outline.material as THREE.LineBasicMaterial).color.set(hit.length ? 0xff7a45 : new THREE.Color(...selected.doc.color.map((c) => c / 255) as Vec3).getHex());
}

function select(it: Item | null) {
  selected = it;
  if (it) gizmo.attach(it.group); else gizmo.detach();
  setMode(mode);
  refresh();
}

function setMode(m: "translate" | "rotate") {
  mode = m;
  gizmo.setMode(m);
  // Objects slide on the floor and turn about the vertical axis only.
  gizmo.showX = m === "translate"; gizmo.showZ = m === "translate"; gizmo.showY = m === "rotate";
  $("mode-move").classList.toggle("active", m === "translate");
  $("mode-rotate").classList.toggle("active", m === "rotate");
}

async function load() {
  manifest = await json<typeof manifest>(`/${sceneName}/scene.json`);
  doc = await json<SceneDoc>(`/${sceneName}/objects.json`);
  resize();
  home();

  // The filled background replaces the one with holes when it exists; ?fill=0 shows the holes.
  const useFill = !!doc.background.filled && q.get("fill") !== "0";
  $("fill-row").hidden = !doc.background.filled;
  $<HTMLInputElement>("show-fill").checked = useFill;
  const bgDoc = useFill ? doc.background.filled! : doc.background;
  background = new SplatMesh({ url: `/${sceneName}/${bgDoc.splatUrl}` });
  scene.add(background);
  const list = $("list");
  // Completed objects (whole, generated) replace the captured shells when they exist; ?completed=0 shows the shells.
  const anyCompleted = doc.objects.some((o) => o.completed), useCompleted = anyCompleted && q.get("completed") !== "0";
  $("completed-row").hidden = !anyCompleted;
  $<HTMLInputElement>("show-completed").checked = useCompleted;
  for (const o of doc.objects) {
    if (o.fixed) { // stays where it was captured: no handles, not in the list
      scene.add(new SplatMesh({ url: `/${sceneName}/${o.splatUrl}` }));
      continue;
    }
    const group = new THREE.Group();
    const shown = useCompleted && o.completed ? o.completed : o;
    const splat = new SplatMesh({ url: `/${sceneName}/${shown.splatUrl}` });
    splat.position.set(-o.pivot[0], -o.pivot[1], -o.pivot[2]); // the chunk is stored in world coordinates
    group.add(splat);
    // Proxy: the object's bounding box. Used for picking, for the overlap check, and drawn as an outline.
    const bb = shown.bbox;
    const size = new THREE.Vector3(bb.max[0] - bb.min[0], bb.max[1] - bb.min[1], bb.max[2] - bb.min[2]);
    const box = new THREE.BoxGeometry(size.x, size.y, size.z);
    // Both sides: an object moved onto the viewpoint has the camera inside its box, and must still be grabbable.
    const proxy = new THREE.Mesh(box, new THREE.MeshBasicMaterial({ visible: false, side: THREE.DoubleSide }));
    proxy.position.set((bb.min[0] + bb.max[0]) / 2 - o.pivot[0], (bb.min[1] + bb.max[1]) / 2 - o.pivot[1], (bb.min[2] + bb.max[2]) / 2 - o.pivot[2]);
    const color = new THREE.Color(o.color[0] / 255, o.color[1] / 255, o.color[2] / 255);
    const outline = new THREE.LineSegments(new THREE.EdgesGeometry(box), new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.35 }));
    outline.position.copy(proxy.position);
    group.add(proxy, outline);
    scene.add(group);

    const li = document.createElement("li"), button = document.createElement("button"), dot = document.createElement("span"), name = document.createElement("span"), readout = document.createElement("small");
    dot.className = "dot";
    dot.style.background = `rgb(${o.color.join(",")})`;
    name.textContent = `${o.label} ${o.id.match(/\d+$/)?.[0] ?? ""}`.trim(); // the checked name, numbered like its id
    button.title = o.id;
    button.append(dot, name, readout);
    li.append(button);
    if (!o.locked) list.append(li); // a locked object is not listed and cannot be picked
    const it: Item = { doc: o, group, proxy, outline, button, readout, gaussians: shown.gaussians, locked: !!o.locked };
    button.addEventListener("click", () => select(it));
    items.push(it);
    place(it);
    await splat.initialized;
  }
  await background.initialized;

  // ?move=<id>:<dx>,<dz>,<rotDeg>;...
  for (const part of (q.get("move") ?? "").split(";").filter(Boolean)) {
    const [id, vals] = part.split(":"), [dx = 0, dz = 0, rot = 0] = (vals ?? "").split(",").map(Number);
    const it = items.find((i) => i.doc.id === id);
    if (!it) continue;
    it.doc.transform = { position: [dx, 0, dz], rotationY: THREE.MathUtils.degToRad(rot), scale: 1 };
    place(it);
  }
  select(items.find((i) => i.doc.id === q.get("select")) ?? null);
  $("info").textContent = `${sceneName} · ${items.filter((i) => !i.locked).length} movable objects · ${(bgDoc.gaussians + items.reduce((s, i) => s + i.gaussians, 0)).toLocaleString()} Gaussians`;
  $("empty").hidden = true;
  const kept = items.filter((i) => !i.locked && moved(i.doc.transform)).length;
  $<HTMLAnchorElement>("back").href = `/scene.html?scene=${sceneName}&tab=shots`;
  if (q.has("move") && canSave) { // places from the address: saved now, and out of the address, so a later reload shows what was saved
    const p = new URLSearchParams(location.search);
    p.delete("move");
    history.replaceState(null, "", `?${p}`);
    changed();
  } else if (!canSave) say("Saving is off (nosave in the address).");
  else say(kept ? `Saved room: ${kept} object${kept > 1 ? "s" : ""} moved.` : "The room as it was captured.");
  document.title = `Objects: ${sceneName}`;
  document.body.dataset.ready = "1";
  // The lights and what they shine on. Not awaited: the page is usable while the shells are being made.
  lighting.load(sceneName, manifest).then(async () => {
    const centre = manifest.set.photoCamera.position, still = new THREE.Object3D();
    for (const o of doc.objects) {
      const it = items.find((i) => i.doc === o), shown = shownOf(o);
      const shell = sphereMesh(await plyOf(`/${sceneName}/${shown.splatUrl}`), centre, 768, 384, false);
      // A fixed thing (a radiator) stays where it is; an object's shell hangs in its group, like its splat.
      if (it) lighting.follow(it.group, shell, [-o.pivot[0], -o.pivot[1], -o.pivot[2]]);
      else lighting.follow(still, shell);
    }
    plys.clear();
    document.body.dataset.lit = "1";
  }).catch((e) => console.warn("lights:", e));
}

// ---- saving: "Save room" writes where everything stands to scenes/<name>/objects.json (POST /api/objects/save).
// The scene page (room, product, shots, video) then shows the room that way: web/roomObjects.ts. ----
const saveBtn = $<HTMLButtonElement>("save");
// The room saves itself: half a second after an object is let go (or turned, or reset). "Save room" saves at once.
// ?nosave=1 writes nothing (links and checks).
const canSave = !q.has("nosave");
let edits = 0, savedAt = 0, saveTimer = 0, saving = false; // edits > savedAt: something moved since the last save
const say = (text: string, kind: "" | "ok" | "warn" = "") => { $("saved").textContent = text; $("saved").className = kind; };
/** Something moved (a drag calls this on every pointer move). */
function changed() {
  edits++;
  if (!canSave) return say("Saving is off (nosave in the address).");
  saveBtn.disabled = false;
  saveBtn.classList.add("primary");
  say("Saving…");
  clearTimeout(saveTimer);
  saveTimer = window.setTimeout(autosave, 500);
}
/** Not in the middle of a drag: the room is saved once the object has been let go. */
function autosave() {
  if (grab || gizmo.dragging || saving) { saveTimer = window.setTimeout(autosave, 250); return; }
  void save();
}
async function save(keepalive = false) {
  clearTimeout(saveTimer);
  saveTimer = 0;
  if (!canSave || saving) return;
  const upTo = edits;
  saving = true;
  saveBtn.disabled = true;
  say("Saving…");
  try {
    const r = await fetch(`/api/objects/save?scene=${sceneName}`, { method: "POST", headers: { "content-type": "application/json" }, keepalive,
      body: JSON.stringify({ transforms: Object.fromEntries(items.map((i) => [i.doc.id, i.doc.transform])) }) });
    if (!r.ok) throw new Error(((await r.json().catch(() => ({}))) as { error?: string }).error ?? `${r.status}`);
    savedAt = upTo;
    new BroadcastChannel("coverage-room").postMessage({ scene: sceneName }); // a scene page that is open loads the room again
    if (edits > savedAt) { saveBtn.disabled = false; saveTimer = window.setTimeout(autosave, 250); return; } // moved again while saving
    saveBtn.classList.remove("primary");
    say(`Room saved ${new Date().toLocaleTimeString()}. The shots page shows it like this.`, "ok");
  } catch (e) {
    saveBtn.disabled = false; // press it to try again
    say(`Not saved: ${e instanceof Error ? e.message : e}`, "warn");
  } finally { saving = false; }
}
saveBtn.addEventListener("click", () => save());
window.addEventListener("pagehide", () => { if (edits > savedAt) void save(true); }); // closing the tab right after a move

// ---- interaction ----
gizmo.addEventListener("objectChange", () => { if (selected) { record(selected); refresh(); changed(); } });
// Direct manipulation: press on an object and drag it across the floor. The handles work too, but they sit at
// the object's base, which is often out of view when the camera stands inside the room (360 degree scenes).
const pointerRay = (e: PointerEvent) => {
  const r = renderer.domElement.getBoundingClientRect(), ray = new THREE.Raycaster();
  ray.setFromCamera(new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1), camera);
  return ray;
};
let down: { x: number; y: number } | null = null;
let grab: { it: Item; plane: THREE.Plane; offset: THREE.Vector3 } | null = null;
// Capture phase: this runs before the orbit controls see the press, so they never start turning the view.
renderer.domElement.addEventListener("pointerdown", (e) => {
  down = { x: e.clientX, y: e.clientY };
  if (e.button !== 0 || gizmo.axis !== null) return; // a handle is under the pointer: the gizmo takes the drag
  const hit = pointerRay(e).intersectObjects(items.filter((i) => !i.locked).map((i) => i.proxy), false)[0];
  if (!hit) return;
  const it = items.find((i) => i.proxy === hit.object)!;
  select(it);
  // Slide in the horizontal plane through the grabbed point, so that point stays under the pointer.
  grab = { it, plane: new THREE.Plane(new THREE.Vector3(0, 1, 0), -hit.point.y), offset: it.group.position.clone().sub(hit.point) };
  orbit.enabled = false; // this drag moves the object, not the view
  renderer.domElement.setPointerCapture(e.pointerId);
}, { capture: true });
renderer.domElement.addEventListener("pointermove", (e) => {
  if (!grab || !down || Math.hypot(e.clientX - down.x, e.clientY - down.y) < 4) return;
  const p = pointerRay(e).ray.intersectPlane(grab.plane, new THREE.Vector3());
  if (!p || p.distanceTo(camera.position) > 20) return; // toward the horizon the point under the pointer runs away
  grab.it.group.position.set(p.x + grab.offset.x, grab.it.group.position.y, p.z + grab.offset.z);
  record(grab.it);
  refresh();
  changed();
});
renderer.domElement.addEventListener("pointerup", (e) => {
  const pressedObject = grab !== null;
  if (grab) { grab = null; orbit.enabled = true; }
  if (pressedObject || !down || Math.hypot(e.clientX - down.x, e.clientY - down.y) > 4 || gizmo.dragging) return;
  select(null); // a plain click on empty space
});
window.addEventListener("keydown", (e) => {
  if (e.key === "w") setMode("translate");
  if (e.key === "e") setMode("rotate");
  if (e.key === "Escape") select(null);
  if (selected && (e.key === "ArrowLeft" || e.key === "ArrowRight")) { // turn the selected object, 10 degrees a press
    e.preventDefault();
    selected.doc.transform.rotationY = round(selected.doc.transform.rotationY + THREE.MathUtils.degToRad(e.key === "ArrowLeft" ? 10 : -10));
    place(selected);
    refresh();
    changed();
  }
});
$("mode-move").addEventListener("click", () => setMode("translate"));
$("mode-rotate").addEventListener("click", () => setMode("rotate"));
const reset = (it: Item) => { it.doc.transform = { position: [0, 0, 0], rotationY: 0, scale: 1 }; place(it); };
$("reset").addEventListener("click", () => { if (selected) { reset(selected); refresh(); changed(); } });
$("reset-all").addEventListener("click", () => { items.forEach(reset); refresh(); changed(); });
$("show-bg").addEventListener("change", (e) => { background.visible = (e.target as HTMLInputElement).checked; });
$("show-proxy").addEventListener("change", refresh);
// Swapping splats is a reload: keep the scene and where the objects were moved to.
const reloadWith = async (key: string, on: boolean) => {
  const p = new URLSearchParams(location.search);
  if (on) p.delete(key); else p.set(key, "0");
  // The places are saved first, so the reloaded page shows them. With saving off they travel in the address.
  p.delete("move");
  if (canSave) { if (edits > savedAt) await save(); }
  else {
    const mv = items.filter((i) => !i.locked && moved(i.doc.transform)).map((i) => `${i.doc.id}:${i.doc.transform.position[0]},${i.doc.transform.position[2]},${THREE.MathUtils.radToDeg(i.doc.transform.rotationY).toFixed(1)}`);
    if (mv.length) p.set("move", mv.join(";"));
  }
  location.search = p.toString();
};
$("show-completed").addEventListener("change", (e) => reloadWith("completed", (e.target as HTMLInputElement).checked));
$("show-fill").addEventListener("change", (e) => reloadWith("fill", (e.target as HTMLInputElement).checked));
$("home").addEventListener("click", home);
$("download").addEventListener("click", () => {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([JSON.stringify(doc, null, 2)], { type: "application/json" }));
  a.download = "objects.json";
  a.click();
  URL.revokeObjectURL(a.href);
});

// For automated checks that drive the page with real mouse input.
(window as unknown as Record<string, unknown>).__objectsPage = { camera, gizmo, items, renderer, selected: () => selected?.doc.id ?? null };
renderer.setAnimationLoop(() => { orbit.update(); lighting.render(); });
load().then(async () => {
  // ?shot=<url>: post one frame as PNG once the splats have been sorted (used by automated checks).
  const shot = q.get("shot");
  if (!shot) return;
  await new Promise((r) => setTimeout(r, Number(q.get("wait") ?? 4000)));
  lighting.render();
  const blob = await new Promise<Blob | null>((r) => renderer.domElement.toBlob(r, "image/png"));
  if (blob) await fetch(shot, { method: "POST", body: blob });
}).catch((e) => { $("empty").hidden = false; $("empty").textContent = String(e instanceof Error ? e.message : e); });
