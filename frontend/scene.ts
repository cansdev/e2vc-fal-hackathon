// Scene page: pick or generate a room (a Gaussian splat), stand the product in it, plan the shots, make the
// video. Four steps in the sidebar, one shown at a time: Room, Product (product.ts), Shots (shots.ts),
// Video (video.ts). URL: /scene.html[?scene=<name>][&tab=room|product|shots|video]
import { SparkRenderer, SplatMesh } from "@sparkjsdev/spark";
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import type { SceneManifest } from "../backend/shared/scene";
import { createLighting } from "./lighting";
import { loadRoomProxy } from "./roomProxy";
import { loadRearranged, type Rearranged } from "./roomObjects";
import { createProductLayer } from "./product";
import { createShotsLayer } from "./shots";
import { onTheme } from "./theme";
import { createVideoPanel } from "./video";
import { renderColour } from "./colourRender";
import { paidText, twoClicks } from "./confirm";

type Manifest = Pick<SceneManifest, "set" | "safeVolume"> & { subject?: SceneManifest["subject"] & { productId?: string }; generated?: { kind?: "panorama"; prompt: string; stillUrl: string; panorama?: string } };
type Kind = "sweep" | "panorama";
interface SceneRow { name: string; prompt: string | null; kind: Kind; hasSplat: boolean; building: boolean; stage: string | null; error: string | null }
type Tab = "room" | "product" | "shots" | "video";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const typing = (e: Event) => { const t = e.target as HTMLElement | null; return !!t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable); };

// ---- steps in the sidebar ----
const tabButtons = [...document.querySelectorAll<HTMLButtonElement>("nav.steps button")];
function showTab(tab: Tab) {
  for (const b of tabButtons) b.classList.toggle("on", b.dataset.tab === tab);
  for (const t of ["room", "product", "shots", "video"]) $(`tab-${t}`).hidden = t !== tab;
  const q = new URLSearchParams(location.search);
  q.set("tab", tab);
  history.replaceState(null, "", `?${q}`);
}
for (const b of tabButtons) b.addEventListener("click", () => showTab(b.dataset.tab as Tab));
for (const b of document.querySelectorAll<HTMLButtonElement>("button[data-next]")) b.addEventListener("click", () => showTab(b.dataset.next as Tab));

// ---- viewer ----
const main = document.querySelector("main")!;
const renderer = new THREE.WebGLRenderer({ antialias: false });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
// Where nothing was captured: a neutral grey a step off the page background, so it reads as "not built", not as a hole.
onTheme((t) => renderer.setClearColor(t === "dark" ? 0x3a3e46 : 0xdfe3ea));
main.prepend(renderer.domElement);
renderer.domElement.addEventListener("contextmenu", (e) => e.preventDefault()); // right-drag slides the view
const scene = new THREE.Scene();
const spark = new SparkRenderer({ renderer });
scene.add(spark);
const camera = new THREE.PerspectiveCamera(50, 1, 0.05, 200);
const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;

// Where the product will stand: the origin of every scene, on the floor.
const spot = new THREE.Group();
const ring = new THREE.Mesh(new THREE.RingGeometry(0.28, 0.3, 64), new THREE.MeshBasicMaterial({ color: 0x6ea8ff, side: THREE.DoubleSide }));
ring.rotation.x = -Math.PI / 2;
ring.position.y = 0.01;
const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.004, 0.004, 0.5), new THREE.MeshBasicMaterial({ color: 0x6ea8ff }));
pole.position.y = 0.25;
spot.add(ring, pole);
scene.add(spot);

let splat: SplatMesh | null = null;
// The room with furniture the user moved and saved on the objects page (web/roomObjects.ts); then `splat` is null.
let rearranged: Rearranged | null = null;
let current: { name: string; manifest: Manifest } | null = null;

// Look-around mode, for 360 degree scenes: the camera stands inside the room. Drag turns the head, right-drag
// slides sideways and up / down, the wheel and W A S D walk, Q / E go down / up. Nothing stops it at the walls.
const look = { on: false, yaw: 0, pitch: 0, keys: new Set<string>(), drag: null as null | { x: number; y: number; slide: boolean } };
const isLook = () => current?.manifest.generated?.kind === "panorama";
const free = () => !$<HTMLInputElement>("limit").checked;

// Lights the user places (web/lighting.ts). Made first: its handles get the pointer before the other layers.
const lighting = createLighting({
  scene, camera, renderer, main, product: () => product?.subject?.base ?? null, onChange: () => video?.planChanged(),
  // A rearranged room is lit as on the objects page: the room without its furniture, plus one shell per object.
  room: (name, m) => (rearranged ? rearranged.room(m.set.photoCamera.position) : loadRoomProxy(name, m)),
});
// The product standing in the room (web/product.ts). The spot marker steps aside while a product is on it.
const product = createProductLayer({
  scene, camera, renderer, main,
  onPlaced: (has) => { spot.visible = !has && $<HTMLInputElement>("spot").checked; markSteps(); },
  onChange: () => shots?.refresh(),
  splat: () => rearranged?.group ?? splat, // clicks and found points land on what the user sees
});
// The shot plan: cameras that frame the product (shots.ts). While one of them is being looked through, it
// owns the view and the orbit / walk controls wait.
const shots = createShotsLayer({
  scene, camera, renderer, main, panel: $("tab-shots"),
  subject: () => product.subject,
  onDrive: (on) => { controls.enabled = !on && !look.on; },
  onChange: () => { video?.planChanged(); markSteps(); },
  onSelect: () => { if ($("tab-shots").hidden && $("tab-video").hidden) showTab("shots"); },
  onNext: () => showTab("video"),
  place: (text) => product.placeByWords(text),
});
// Preview render and final video (web/video.ts).
const video = createVideoPanel({
  panel: $("tab-video"), plan: () => shots.plan(), saved: async () => { await product.saved(); await lighting.saved(); },
  // The colour preview renders on this page's own renderer, from the splat: the live view pauses meanwhile.
  renderColour: (list, onProgress, look, still) => renderColour({
    renderer, scene, sorting: () => spark.sorting,
    draw: (cam) => lighting.render(cam, true), // the user's lights are in the preview too
    takeOver: (grey) => {
      renderer.setAnimationLoop(null);
      const undoShots = shots.helpers(false), undoProduct = product.helpers(false, grey), spotWas = spot.visible;
      spot.visible = false;
      $("empty").textContent = "Rendering the colour preview…";
      $("empty").hidden = false;
      return () => { spot.visible = spotWas; undoShots(); undoProduct(); $("empty").hidden = true; renderer.setAnimationLoop(tick); };
    },
  }, list, onProgress, look, still),
});

// ---- furniture: split the room into movable pieces (server/objectsBuild.ts), then move them on the objects page ----
// One control in the top bar, per room: "move furniture" when the pieces are on this machine; "Rebuild furniture"
// when the room was split before (the stored results make it free); "Split into furniture" (paid, two clicks)
// for a room never split; the running step while a build runs.
type FurnitureStatus = { split: boolean; files: boolean; objects: number; stored: boolean; canBuild: boolean; python: string; running: boolean; build?: { state: string; step: string; k: number; n: number; started?: number; error?: string } | null };
const furnitureLink = $<HTMLAnchorElement>("furniture"), furnitureBtn = $<HTMLButtonElement>("furnitureBuild");
let furnitureScene = "", furnitureTimer = 0, furnitureStatus: FurnitureStatus | null = null;
async function furnitureFor(name: string) {
  furnitureScene = name;
  clearTimeout(furnitureTimer);
  furnitureLink.hidden = furnitureBtn.hidden = true;
  const r = await fetch(`/api/objects/status?scene=${name}`).catch(() => null);
  if (furnitureScene !== name || !r?.ok) return;
  const s = furnitureStatus = (await r.json()) as FurnitureStatus;
  furnitureBtn.classList.remove("bad");
  if (s.running) {
    furnitureBtn.hidden = false;
    furnitureBtn.disabled = true;
    const t = s.build?.started ? Math.max(0, Math.round((Date.now() - s.build.started) / 1000)) : 0;
    furnitureBtn.textContent = `Furniture ${s.build?.k ?? 0}/${s.build?.n ?? 6}: ${s.build?.step ?? "starting"}… ${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}`;
    furnitureBtn.title = `Building the furniture of this room: usually 10 to 15 minutes. Finding the furniture on the GPU is the longest step (about 6 minutes for a 360 room on an RTX 3050, more the first time while the models download). You can keep working. The log is in scenes/${name}/objects/build.log.`;
    furnitureTimer = window.setTimeout(() => furnitureFor(name), 3000);
    return;
  }
  if (s.split && s.files) {
    furnitureLink.href = `/objects.html?scene=${name}`;
    furnitureLink.textContent = `move furniture ↗ (${s.objects})`;
    furnitureLink.title = "This room is split into its pieces of furniture. Move, turn and light them on the objects page.";
    furnitureLink.hidden = false;
    return;
  }
  furnitureBtn.hidden = false;
  furnitureBtn.disabled = !s.canBuild;
  furnitureBtn.textContent = s.split ? "Rebuild furniture" : "Split into furniture";
  const failed = s.build?.state === "failed" ? ` The last build stopped at "${s.build.step}": ${s.build.error ?? ""} (scenes/${name}/objects/build.log)` : "";
  if (failed) furnitureBtn.classList.add("bad");
  furnitureBtn.title = (!s.canBuild
    ? `This machine cannot split rooms: it needs the GPU environment of local-gpu/README.md (an NVIDIA GPU, CUDA PyTorch, SAM 2). Looked for ${s.python}; set PYTHON_GPU in .env.`
    : s.split
      ? `This room was split before, but its pieces (the .ply files) are not on this machine. Rebuild them here: a few minutes on the GPU${s.stored ? "; the stored paid results are reused, so it should be free" : ""}.`
      : "Find the furniture in this room and cut it into movable pieces: completed on the back, the holes behind them filled. A few minutes; paid, about $0.30 to $0.70.") + failed;
}
twoClicks(furnitureBtn, { armed: () => paidText("about $0.30 to $0.70"), when: () => !!furnitureStatus && !(furnitureStatus.split && furnitureStatus.stored) });
furnitureBtn.addEventListener("click", async () => {
  const name = furnitureScene;
  furnitureBtn.disabled = true;
  const r = await fetch(`/api/objects/build?scene=${name}`, { method: "POST" }).catch(() => null);
  if (!r?.ok) { furnitureBtn.disabled = false; furnitureBtn.classList.add("bad"); furnitureBtn.title = (await r?.json().catch(() => null))?.error ?? "could not start"; return; }
  furnitureFor(name);
});

function markSteps() {
  const has = !!current;
  for (const b of tabButtons) {
    const t = b.dataset.tab as Tab;
    b.disabled = t !== "room" && !has;
    b.classList.toggle("done", (t === "room" && has) || (t === "product" && !!product?.subject) || (t === "shots" && !!shots?.hasPlan()));
  }
  document.querySelector<HTMLButtonElement>("button[data-next=product]")!.hidden = !has;
}

function resize() {
  const w = main.clientWidth, h = main.clientHeight;
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  fitLens();
}
new ResizeObserver(resize).observe(main);
resize();

function aimLook() {
  camera.quaternion.setFromEuler(new THREE.Euler(look.pitch, look.yaw, 0, "YXZ"));
}
renderer.domElement.addEventListener("pointerdown", (e) => {
  if (!look.on || (e.button !== 0 && e.button !== 2)) return;
  look.drag = { x: e.clientX, y: e.clientY, slide: e.button === 2 };
  renderer.domElement.setPointerCapture(e.pointerId);
});
renderer.domElement.addEventListener("pointerup", () => (look.drag = null));
renderer.domElement.addEventListener("pointermove", (e) => {
  if (!look.on || !look.drag) return;
  const dx = e.clientX - look.drag.x, dy = e.clientY - look.drag.y;
  look.drag = { ...look.drag, x: e.clientX, y: e.clientY };
  if (look.drag.slide) {
    // The room follows the pointer: about a metre across the full height of the view.
    const k = 1.2 / main.clientHeight, right = new THREE.Vector3(1, 0, 0).applyQuaternion(camera.quaternion), up = new THREE.Vector3(0, 1, 0).applyQuaternion(camera.quaternion);
    camera.position.addScaledVector(right, -dx * k).addScaledVector(up, dy * k);
    return;
  }
  const k = THREE.MathUtils.degToRad(camera.fov) / main.clientHeight; // a drag moves the picture with the pointer
  look.yaw += dx * k;
  look.pitch = THREE.MathUtils.clamp(look.pitch + dy * k, -1.5, 1.5);
  aimLook();
});
renderer.domElement.addEventListener("wheel", (e) => {
  if (!look.on) return;
  e.preventDefault();
  camera.position.addScaledVector(camera.getWorldDirection(new THREE.Vector3()), -e.deltaY * 0.002);
}, { passive: false });
const WALK = new Set(["w", "a", "s", "d", "q", "e", "shift", "arrowup", "arrowdown", "arrowleft", "arrowright"]);
window.addEventListener("keydown", (e) => {
  if (typing(e) || e.ctrlKey || e.metaKey) return;
  const k = e.key.toLowerCase();
  if ((look.on || free()) && WALK.has(k)) look.keys.add(k);
});
window.addEventListener("keyup", (e) => look.keys.delete(e.key.toLowerCase()));
window.addEventListener("blur", () => look.keys.clear());
let lastTick = performance.now();
function tick() {
  const now = performance.now(), dt = Math.min(0.1, (now - lastTick) / 1000);
  lastTick = now;
  if (shots.drive(now)) {
    // a shot camera is on screen
  } else {
    // W A S D: walking in a 360 room, flying in a stage room once "stay inside the captured range" is off.
    const k = look.keys, step = (k.has("shift") ? 3 : 1.2) * dt;
    const dir = camera.getWorldDirection(new THREE.Vector3());
    const heading = look.on ? look.yaw : Math.atan2(-dir.x, -dir.z);
    const fwd = new THREE.Vector3(-Math.sin(heading), 0, -Math.cos(heading)), right = new THREE.Vector3(Math.cos(heading), 0, -Math.sin(heading));
    const move = new THREE.Vector3();
    if (k.has("w") || k.has("arrowup")) move.addScaledVector(fwd, step);
    if (k.has("s") || k.has("arrowdown")) move.addScaledVector(fwd, -step);
    if (k.has("d") || k.has("arrowright")) move.addScaledVector(right, step);
    if (k.has("a") || k.has("arrowleft")) move.addScaledVector(right, -step);
    if (k.has("e")) move.y += step;
    if (k.has("q")) move.y -= step;
    if (move.lengthSq() > 0 && (look.on || free())) {
      camera.position.add(move);
      if (!look.on) controls.target.add(move); // the orbit pivot travels with the camera
    }
    if (!look.on) controls.update();
  }
  lighting.render(); // the view, times the user's lights when there are any
}
renderer.setAnimationLoop(tick);

/** The start view is the generated image's own camera: same position, same aim, and a lens no wider than
 *  the image, so the first thing on screen has no empty edges. The orbit pivot is the point on that camera's
 *  line of sight directly above the product spot. */
function startView() {
  const pc = current!.manifest.set.photoCamera;
  const p = new THREE.Vector3(...pc.position), d = new THREE.Vector3(...pc.target).sub(p).normalize();
  const t = -(p.x * d.x + p.z * d.z) / (d.x * d.x + d.z * d.z);
  const pivot = new THREE.Vector3(0, p.y + t * d.y, 0);
  const off = p.clone().sub(pivot);
  return { p, pivot, dist: off.length(), polar: Math.acos(off.y / off.length()) };
}

function fitLens() {
  if (!current) return;
  if (isLook()) { camera.fov = 70; camera.updateProjectionMatrix(); return; } // inside the room: a normal wide lens
  const pc = current.manifest.set.photoCamera;
  const half = THREE.MathUtils.degToRad(pc.fovY) / 2;
  // As tall as the image allows, but never wider than the image.
  camera.fov = THREE.MathUtils.radToDeg(2 * Math.min(half, Math.atan((Math.tan(half) * pc.aspect) / camera.aspect)));
  camera.updateProjectionMatrix();
}

function applyLimits() {
  if (!current) return;
  const on = !free(), sv = current.manifest.safeVolume, s = startView();
  const yaw = THREE.MathUtils.degToRad(sv.maxYawDeg);
  // The capture camera sat on +Z looking at the origin, so azimuth 0 is the middle of the captured range.
  controls.minAzimuthAngle = on ? -yaw : -Infinity;
  controls.maxAzimuthAngle = on ? yaw : Infinity;
  // The capture rose about 8 degrees above the start view and never went below it.
  controls.minPolarAngle = on ? s.polar - THREE.MathUtils.degToRad(10) : 0;
  controls.maxPolarAngle = on ? s.polar + THREE.MathUtils.degToRad(1) : Math.PI;
  controls.minDistance = on ? s.dist * 0.5 : 0.2;
  controls.maxDistance = on ? s.dist : 60;
  controls.enablePan = !on; // panning would walk the camera out of the captured range
  if (on && !look.on) look.keys.clear();
  $("orbitHint").textContent = on ? "drag to orbit · scroll to zoom" : "drag to orbit · right-drag to slide · scroll to zoom · W A S D to fly · Q / E down / up";
}

function home() {
  if (!current) return;
  look.on = isLook();
  controls.enabled = !look.on;
  $("limitBox").hidden = look.on;
  $("lookHint").hidden = !look.on;
  $("orbitHint").hidden = look.on;
  if (look.on) {
    // Stand where the panorama was taken, facing the product spot.
    const pc = current.manifest.set.photoCamera;
    camera.position.set(...pc.position);
    const d = new THREE.Vector3(...pc.target).sub(camera.position).normalize();
    look.yaw = Math.atan2(-d.x, -d.z);
    look.pitch = Math.asin(d.y);
    fitLens();
    aimLook();
    return;
  }
  const s = startView();
  controls.target.copy(s.pivot);
  camera.position.copy(s.p);
  fitLens();
  controls.update();
}

async function loadScene(name: string) {
  const res = await fetch(`/${name}/scene.json?t=${Date.now()}`);
  if (!res.ok) throw new Error(`room "${name}" has no scene.json`);
  const manifest = (await res.json()) as Manifest;
  if (!manifest.set.splatUrl) throw new Error(`room "${name}" has no splat (it was not built from a prompt)`);
  if (splat) { scene.remove(splat); splat.dispose(); splat = null; }
  if (rearranged) { scene.remove(rearranged.group); rearranged.dispose(); rearranged = null; }
  $("empty").textContent = "Loading the room…";
  $("empty").hidden = false;
  // Furniture moved and saved on the objects page: the room in pieces, each at its saved place. If a piece is
  // not on this machine (they are not in git), the room as it was captured.
  const pieces = await loadRearranged(name).catch((e) => { console.warn("the rearranged room could not be loaded:", e); return null; });
  let count = 0;
  if (pieces) {
    rearranged = pieces;
    scene.add(pieces.group);
    count = pieces.gaussians;
  } else {
    const next = new SplatMesh({ url: `/${name}/${manifest.set.splatUrl}` });
    await next.initialized;
    splat = next;
    scene.add(splat);
    splat.forEachSplat(() => { count++; });
  }
  current = { name, manifest };
  await product.load(name, manifest).catch(showError);
  lighting.load(name, manifest).then(() => pieces?.shells(manifest.set.photoCamera.position, lighting.follow)).catch(showError);
  await shots.load(name, manifest).catch(showError);
  video.load(name);
  $("info").textContent = `${count.toLocaleString()} Gaussians`;
  $("where").textContent = `${manifest.generated?.kind === "panorama" ? "360° room" : "Stage room"} · ${name}${pieces ? ` · ${pieces.moved} moved` : ""}`;
  $("empty").hidden = true;
  $("hud").hidden = false;
  furnitureFor(name);
  const still = $<HTMLImageElement>("still");
  still.src = manifest.generated?.stillUrl ?? "";
  still.style.display = manifest.generated?.stillUrl && !isLook() ? "block" : "none";
  if (manifest.generated?.prompt && !$<HTMLTextAreaElement>("prompt").value) $<HTMLTextAreaElement>("prompt").value = manifest.generated.prompt;
  applyLimits();
  home();
  // Optional start view for links and checks: ?az=<deg>&el=<deg>&dist=<m> (around the product spot).
  const q = new URLSearchParams(location.search);
  if (q.get("free") === "1") { $<HTMLInputElement>("limit").checked = false; applyLimits(); }
  if (isLook() && (q.has("yaw") || q.has("pitch") || q.has("step"))) {
    // ?yaw=<deg>&pitch=<deg>: turn the head, 0 = facing the product spot. ?step=<forward m>,<right m>: walk first.
    const [fwd = 0, right = 0] = (q.get("step") ?? "").split(",").map(Number);
    camera.position.add(new THREE.Vector3(-Math.sin(look.yaw) * fwd + Math.cos(look.yaw) * right, 0, -Math.cos(look.yaw) * fwd - Math.sin(look.yaw) * right));
    look.yaw += THREE.MathUtils.degToRad(Number(q.get("yaw") ?? 0));
    look.pitch = THREE.MathUtils.degToRad(Number(q.get("pitch") ?? 0));
    aimLook();
  } else if (q.has("az") || q.has("el") || q.has("dist")) {
    const s0 = startView();
    const sph = new THREE.Spherical(Number(q.get("dist") ?? s0.dist), q.has("el") ? THREE.MathUtils.degToRad(90 - Number(q.get("el"))) : s0.polar, THREE.MathUtils.degToRad(Number(q.get("az") ?? 0)));
    camera.position.setFromSpherical(sph).add(controls.target);
    controls.update();
  }
  const keep = new URLSearchParams();
  keep.set("scene", name);
  for (const k of ["tab", "nosave"]) if (q.has(k)) keep.set(k, q.get(k)!);
  history.replaceState(null, "", `?${keep}`);
  document.title = `ZeroShot · ${name}`;
  markSteps();
  await refreshList();
  document.body.dataset.ready = "1";
}

// ---- list of rooms ----
async function refreshList() {
  const { scenes } = (await (await fetch("/api/scenes")).json()) as { scenes: SceneRow[] };
  const ul = $("scenes");
  const rows = scenes.filter((s) => s.hasSplat || s.building || s.error);
  ul.replaceChildren(...rows.map((s) => {
    const li = document.createElement("li"), b = document.createElement("button"), small = document.createElement("small"), kind = document.createElement("span");
    kind.className = "kind";
    kind.textContent = s.kind === "panorama" ? "360°" : "stage";
    b.append(kind, s.name + (s.building ? " (building)" : s.error ? " (failed)" : ""));
    small.textContent = s.prompt ?? "";
    b.append(small);
    b.disabled = !s.hasSplat;
    b.classList.toggle("active", current?.name === s.name);
    b.addEventListener("click", () => loadScene(s.name).catch(showError));
    // Delete: two clicks; the room is moved out of the app (deleted-scenes/), not erased.
    const del = document.createElement("button");
    del.className = "del";
    del.textContent = "Delete";
    del.title = `Delete ${s.name}`;
    del.disabled = s.building;
    twoClicks(del, { armed: () => "Delete?", kind: "danger" });
    del.addEventListener("click", () => deleteScene(s.name).catch(showError));
    li.append(b, del);
    return li;
  }));
  if (!rows.length) ($("newRoom") as HTMLDetailsElement).open = true;
  return scenes;
}

async function deleteScene(name: string) {
  const res = await fetch("/api/scene-delete", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name }) });
  const out = await res.json();
  if (!res.ok) throw new Error(out.error);
  // The room on screen is gone: start again from an empty page.
  if (current?.name === name) { location.href = "/scene.html"; return; }
  await refreshList();
}

// ---- building a room ----
function showProgress(stage: string | null, kind: Kind = "sweep") {
  $("progress").hidden = false;
  // A 360 room has no video and no camera recovery: those two steps are not shown for it.
  const steps = [...document.querySelectorAll<HTMLLIElement>("#steps li")];
  for (const li of steps) {
    li.hidden = kind === "panorama" && (li.dataset.stage === "video" || li.dataset.stage === "cameras");
    const label = li.dataset[kind];
    if (label) li.textContent = label;
  }
  const shown = steps.filter((li) => !li.hidden), at = shown.findIndex((li) => li.dataset.stage === stage);
  shown.forEach((li, k) => {
    li.classList.toggle("ok", stage === "done" || (at >= 0 && k < at));
    li.classList.toggle("now", k === at);
  });
}
function showError(e: unknown) {
  $("progress").hidden = false;
  $("error").textContent = String(e instanceof Error ? e.message : e);
  $("empty").textContent = "Pick a room on the left, or make a new one.";
}

async function follow(name: string) {
  $<HTMLButtonElement>("go").disabled = true;
  $("error").textContent = "";
  try {
    for (;;) {
      const st = await fetch(`/${name}/status.json?t=${Date.now()}`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
      if (st) {
        showProgress(st.stage, st.kind ?? "sweep");
        if (st.error) throw new Error(st.error);
        if (st.done) break;
      }
      await new Promise((r) => setTimeout(r, 2000));
    }
    await loadScene(name);
  } finally {
    $<HTMLButtonElement>("go").disabled = false;
    await refreshList();
  }
}

twoClicks($<HTMLButtonElement>("go"), { armed: () => paidText(document.querySelector<HTMLInputElement>("input[name=mode]:checked")?.value === "stage" ? "about $0.60" : "about $0.20") });
$("go").addEventListener("click", async () => {
  const prompt = $<HTMLTextAreaElement>("prompt").value.trim();
  $("error").textContent = "";
  const res = await fetch("/api/scene", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ prompt, mode: document.querySelector<HTMLInputElement>("input[name=mode]:checked")!.value }) });
  const body = await res.json();
  if (!res.ok && !body.name) return showError(body.error);
  if (body.existing) return loadScene(body.name).catch(showError);
  showProgress("queued", body.kind);
  follow(body.name).catch(showError);
});
$("limit").addEventListener("change", applyLimits);
$("spot").addEventListener("change", (e) => (spot.visible = (e.target as HTMLInputElement).checked && !product.subject));
$("home").addEventListener("click", home);
// "Save room" on the objects page (another tab): load the room again, with the furniture where it now stands.
// A changed room also means a new preview (the arrangement is part of the preview's name, web/shotsApi.ts).
// The objects page saves after every move: a tab in the background waits until it is looked at again.
let roomStale = false;
const reloadRoom = () => { if (roomStale && current && !document.hidden) { roomStale = false; loadScene(current.name).catch(showError); } };
new BroadcastChannel("coverage-room").onmessage = (e) => {
  if (current && (e.data as { scene?: string } | null)?.scene === current.name) { roomStale = true; reloadRoom(); }
};
document.addEventListener("visibilitychange", reloadRoom);

// ---- start ----
const start = new URLSearchParams(location.search);
const scenes = await refreshList();
const wanted = start.get("scene");
const building = scenes.find((s) => s.building);
if (building) { showProgress(building.stage, building.kind); follow(building.name).catch(showError); }
else if (wanted && scenes.some((s) => s.name === wanted && s.hasSplat)) {
  await loadScene(wanted).catch(showError);
  const tab = start.get("tab") as Tab | null;
  if (tab && ["room", "product", "shots", "video"].includes(tab)) showTab(tab);
}
