// Product layer of the scene page: a product MESH standing inside the splat room, in both kinds of scene
// (the 360 room you stand in, and the stage view you orbit).
//   - The mesh is an ordinary opaque three.js object. It is drawn first and writes depth; the splats are drawn
//     after it and test against that depth, so the room hides the product where it is in front of it.
//   - Drag the product: it slides on the floor. Drag the ring around it: it turns. Size is typed in the panel.
//   - Every change is written to the `subject` block of scenes/<name>/scene.json. The splat is never touched.
//   - Light: in a 360 scene the panorama itself is the environment map, so the product is lit by its room.
// The panel (pick a product, place it, make a new one from a photo) is built here and added to the sidebar.
import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import type { SceneManifest, Vec3 } from "../shared/scene";

type Subject = SceneManifest["subject"] & { productId?: string };
type Manifest = { subject?: Subject; set: SceneManifest["set"]; generated?: { kind?: string; panorama?: string } };
interface ProductRow { id: string; name: string; glbUrl: string | null; proxyGlbUrl: string | null; realSizeM: number | null; building: boolean; stage: string | null; message: string | null; error: string | null }

const ACCENT = 0x6ea8ff, UP = new THREE.Vector3(0, 1, 0), MAX_REACH = 12; // metres from the product spot
const el = <K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, unknown> = {}, ...kids: (Node | string)[]): HTMLElementTagNameMap[K] => {
  const n = document.createElement(tag);
  Object.assign(n, props);
  n.append(...kids);
  return n;
};

export function createProductLayer(o: { scene: THREE.Scene; camera: THREE.PerspectiveCamera; renderer: THREE.WebGLRenderer; main: HTMLElement; onPlaced?: (has: boolean) => void; onChange?: () => void }) {
  const canvas = o.renderer.domElement, loader = new GLTFLoader(), ray = new THREE.Raycaster();
  let sceneName = "", manifest: Manifest | null = null, products: ProductRow[] = [];

  // ---- what stands in the scene ----
  // pivot: the point on the floor under the middle of the product. The model hangs inside it, shifted so its
  // bounding box rests on the pivot; turning and resizing therefore never lift it off the floor.
  const pivot = new THREE.Group();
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
   *  rotationY, then position. */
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
    pivot.rotation.y = t.rotationY;
    pivot.position.set(...t.position).add(turned(c.clone().multiplyScalar(t.scale), t.rotationY));
    pivot.position.y = 0; // it stands on the floor, whatever the file said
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
    shadow.position.set(pivot.position.x, 0.004, pivot.position.z);
    shadow.rotation.z = pivot.rotation.y;
    shadow.scale.set(size.x * s * 1.9 + 0.04, size.z * s * 1.9 + 0.04, 1);
    const r = handleRadius();
    handle.position.set(pivot.position.x, 0.006, pivot.position.z);
    handle.rotation.y = pivot.rotation.y;
    handle.scale.setScalar(r);
    o.onChange?.(); // the shot plan frames the product, so it follows every move (web/shots.ts)
  }
  const handleRadius = () => (placed ? 0.5 * Math.hypot(placed.size.x, placed.size.z) * pivot.scale.x * 1.15 + 0.03 : 1);

  function toSubject(): Subject {
    const { subject, c, size } = placed!, s = pivot.scale.x, a = pivot.rotation.y;
    const p = pivot.position.clone().sub(turned(c.clone().multiplyScalar(s), a));
    const r = (x: number, d = 4) => Number(x.toFixed(d));
    return { ...subject, realSizeM: r(Math.max(size.x, size.y, size.z) * s), transform: { position: [r(p.x), r(p.y), r(p.z)] as Vec3, rotationY: r(a), scale: r(s, 5) } };
  }
  // Saves are debounced; `saved()` resolves once scene.json holds what is on screen (the video render reads it).
  let saveTimer = 0, pendingSave: Promise<void> = Promise.resolve(), resolveSave: (() => void) | null = null;
  function save(subject: Subject | null) {
    clearTimeout(saveTimer);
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

  // ---- dragging ----
  // Listeners sit on <main> in the capture phase, so a grab on the product never reaches the camera controls.
  type Drag = { kind: "move"; plane: THREE.Plane; from: THREE.Vector3; start: THREE.Vector3 } | { kind: "turn"; from: number; start: number };
  let drag: Drag | null = null;
  const aim = (e: PointerEvent) => {
    const b = canvas.getBoundingClientRect();
    ray.setFromCamera(new THREE.Vector2(((e.clientX - b.left) / b.width) * 2 - 1, -((e.clientY - b.top) / b.height) * 2 + 1), o.camera);
  };
  const floorPoint = () => ray.ray.intersectPlane(new THREE.Plane(UP, 0), new THREE.Vector3());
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
    if (hit.kind === "move") {
      // Slide in the horizontal plane through the grabbed point: the product then follows the pointer exactly.
      // Close to eye level that plane is seen edge-on, so it is kept at least 25 cm below the camera.
      const h = Math.min(hit.point.y, o.camera.position.y - 0.25), plane = new THREE.Plane(UP, -h), from = ray.ray.intersectPlane(plane, new THREE.Vector3());
      if (from) drag = { kind: "move", plane, from, start: pivot.position.clone() };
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
      const p = ray.ray.intersectPlane(drag.plane, new THREE.Vector3());
      if (!p) return;
      pivot.position.copy(drag.start).add(p.sub(drag.from)).setY(0);
      if (pivot.position.length() > MAX_REACH) pivot.position.setLength(MAX_REACH);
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
    drag = null;
    canvas.style.cursor = "";
    pivot.rotation.y = Math.atan2(Math.sin(pivot.rotation.y), Math.cos(pivot.rotation.y)); // keep it in -180..180
    changed();
  };
  o.main.addEventListener("pointerup", drop, true);
  o.main.addEventListener("pointercancel", drop, true);

  // ---- panel ----
  const style = el("style");
  style.textContent = `
    #product .row { display: flex; gap: 8px; align-items: center; margin-top: 8px; }
    #product .row > * { min-width: 0; }
    #product select, #product input[type=text], #product input[type=number] { flex: 1; padding: 8px; border-radius: 8px; border: 1px solid var(--line); background: #171a20; color: inherit; font: inherit; }
    #product input[type=number] { flex: 0 0 84px; }
    #product input[type=range] { flex: 1; }
    #product input[type=file] { width: 100%; margin-top: 8px; font: inherit; color: var(--dim); }
    #product label { color: var(--dim); white-space: nowrap; }
    #product output { flex: 0 0 44px; text-align: right; color: var(--dim); }
    #product details { margin-top: 12px; }
    #product summary { cursor: pointer; }
    #product .msg { margin-top: 8px; }
    #product .msg.bad { color: #ff8a8a; }`;
  const pickSel = el("select"), placeBtn = el("button", { textContent: "Place" });
  const sizeIn = el("input", { type: "number", step: "0.01", min: "0.01", max: "10" }), turnIn = el("input", { type: "range", min: "-180", max: "180", step: "1" }), turnOut = el("output");
  const resetBtn = el("button", { textContent: "Back to the spot" }), removeBtn = el("button", { textContent: "Remove" });
  const edit = el("div", { hidden: true },
    el("div", { className: "row" }, el("label", { textContent: "Longest side" }), sizeIn, el("label", { textContent: "m" })),
    el("div", { className: "row" }, el("label", { textContent: "Turn" }), turnIn, turnOut),
    el("div", { className: "row" }, resetBtn, removeBtn),
    el("p", { className: "cost", textContent: "Drag the product to slide it on the floor. Drag the ring around it to turn it." }));
  const photoIn = el("input", { type: "file", accept: "image/jpeg,image/png,image/webp" }), nameIn = el("input", { type: "text", placeholder: "Name, for example: blue kettle" });
  const newSizeIn = el("input", { type: "number", step: "0.01", min: "0.01", max: "10", placeholder: "0.30" }), makeBtn = el("button", { textContent: "Make 3D model", className: "primary" });
  makeBtn.style.marginTop = "10px";
  const msg = el("p", { className: "msg" });
  const panel = el("div", { id: "product", hidden: true },
    el("h2", { textContent: "Product" }),
    el("div", { className: "row" }, pickSel, placeBtn),
    edit,
    el("details", {},
      el("summary", { textContent: "New product from a photo" }),
      photoIn,
      el("div", { className: "row" }, nameIn),
      el("div", { className: "row" }, el("label", { textContent: "Longest side" }), newSizeIn, el("label", { textContent: "m" })),
      makeBtn,
      el("p", { className: "cost", textContent: "One clear photo of one object. About $0.40 and 1 to 3 minutes. A photo you have already used loads for free." })),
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
    const deg = Math.round(THREE.MathUtils.radToDeg(pivot.rotation.y));
    turnIn.value = String(deg);
    turnOut.textContent = `${deg}°`;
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
  resetBtn.addEventListener("click", () => { if (placed) { pivot.position.set(0, 0, 0); pivot.rotation.y = 0; changed(); } });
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

  if (DEBUG.has("product")) (window as unknown as Record<string, unknown>).__product = { layer, pivot, sync, scene: o.scene, camera: o.camera };

  return {
    /** Call when a scene has been loaded: shows that scene's product, if it has one. */
    async load(name: string, m: Manifest) {
      sceneName = name;
      manifest = m;
      unplace();
      say("");
      const list = await refreshProducts(m.subject?.productId);
      await light(name, m).catch((e) => console.warn("product light:", e));
      if (m.subject) await place(m.subject);
      showPanel();
      const making = list.find((p) => p.building);
      if (making && !makeBtn.disabled) follow(making.id).catch((e) => say(String(e.message ?? e), true));
    },
    get manifest() { return manifest; },
    /** Resolves when the last change to the product has been written to scene.json. */
    saved: () => pendingSave,
    /** Where the product stands right now, in metres: bottom centre on the floor, width / height / depth, turn. */
    get subject(): { name: string; base: Vec3; size: Vec3; rotationY: number } | null {
      if (!placed) return null;
      const s = pivot.scale.x, { size, subject } = placed;
      return { name: products.find((p) => p.id === subject.productId)?.name ?? "product", base: [pivot.position.x, 0, pivot.position.z], size: [size.x * s, size.y * s, size.z * s], rotationY: pivot.rotation.y };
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
