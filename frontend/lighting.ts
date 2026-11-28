// web/lighting.ts: lights the user places in the room. Lamps, spots and a sun; each can be moved, dimmed,
// coloured and switched off, and the room's own light has a dimmer. Saved to scenes/<name>/lights.json.
//
// How a splat room is lit (it has no surfaces of its own):
//   1. A plain white mesh of the room (web/roomProxy.ts) plus the product is lit by the lights, with shadow
//      maps, into an off-screen picture: how much light of which colour reaches every pixel.
//   2. The normal view (splats + product) is drawn, then multiplied by `room light + that picture`.
//   3. Handles, camera markers and other overlays are drawn last, so they are never dimmed.
// With no lights and the room light at 100% nothing of this runs: the view is exactly what it was.
//
// How the lights reach the video (docs/LIGHTING.md): the grey preview render uses the same rig (web/studio.ts,
// white light, real shadows), and the finish step gets the lighting in words plus a relit picture of the room
// (rendered here, POSTed to /api/lights/ref).
import { SparkRenderer, SplatMesh } from "@sparkjsdev/spark";
import * as THREE from "three";
import { FullScreenQuad } from "three/addons/postprocessing/Pass.js";
import { cleanLights, emptyLights, kelvin, lightsActive, lightsKey, MAX_INTENSITY, MAX_LIGHTS, MAX_ROOM, REF_FLOOR, type LightDoc, type LightKind, type LightsDoc } from "../backend/shared/lights";
import type { SceneManifest, Vec3 } from "../backend/shared/scene";
import { createRig, fetchLights } from "./lightRig";
import { loadRoomProxy } from "./roomProxy";

type Manifest = { set: SceneManifest["set"]; generated?: { kind?: string; stillUrl?: string } };
const Q = new URLSearchParams(location.search);
const NOSAVE = Q.has("nosave"), SHOW_LIGHT = Q.has("lightonly");
const el = <K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, unknown> = {}, ...kids: (Node | string)[]): HTMLElementTagNameMap[K] => {
  const n = document.createElement(tag);
  Object.assign(n, props);
  n.append(...kids);
  return n;
};
const VERT = "varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }";
// The light picture has holes where the room mesh has none (the cut edges around furniture). They are filled
// from the pixels around them: coarser and coarser copies of the picture, weighted by how much of each is covered.
const LIGHT_AT = `
  vec3 lightAt(sampler2D t, vec2 uv, vec2 texel, float blur) {
    vec4 acc = vec4(0.0);
    for (int j = -2; j <= 2; j++) for (int i = -2; i <= 2; i++) {
      float w = exp(-float(i * i + j * j) / 4.5);
      acc += w * textureLod(t, uv + vec2(float(i), float(j)) * texel * blur, 0.0);
    }
    acc /= 5.4636; // sum of the weights
    for (int l = 2; l <= 7; l++) { if (acc.a > 0.98) break; acc += (1.0 - acc.a) * textureLod(t, uv, float(l)); }
    return acc.rgb / max(acc.a, 1e-3);
  }
  // Up to the room's own level light adds as it is; above it, it rolls off like an exposure would, so a lamp
  // close to a wall does not burn the picture out.
  vec3 shoulder(vec3 l) { vec3 x = max(l - 1.0, 0.0); return min(l, vec3(1.0)) + x / (1.0 + x / 2.2); }`;
const isLitMaterial = (m: THREE.Material | THREE.Material[]) => [m].flat().some((x) => (x as THREE.MeshStandardMaterial).isMeshStandardMaterial || (x as THREE.MeshLambertMaterial).isMeshLambertMaterial || (x as THREE.MeshPhongMaterial).isMeshPhongMaterial);
const sha = async (s: string) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)))].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 16);

export function createLighting(o: {
  scene: THREE.Scene; camera: THREE.PerspectiveCamera; renderer: THREE.WebGLRenderer; main: HTMLElement;
  product?: () => Vec3 | null;      // where the product stands on the floor; new lights start near it
  onChange?: () => void;            // the lighting changed (the preview video no longer matches)
  room?: (name: string, m: Manifest) => Promise<THREE.Object3D>; // the mesh the lights shine on, when it is not the scene's own
  refs?: boolean;                   // false: this page does not render the relit room pictures
  shotHook?: boolean;               // false: the page posts its own check frames
}) {
  const { renderer, scene, camera } = o, canvas = renderer.domElement;
  let sceneName = "", manifest: Manifest | null = null, doc: LightsDoc = emptyLights();
  let proxy: THREE.Object3D | null = null, selected: string | null = null, open = false, shown = true, version = 0;

  // ====================================================================================================
  // The white room and the light picture
  // ====================================================================================================
  const proxyScene = new THREE.Scene();
  proxyScene.overrideMaterial = new THREE.MeshLambertMaterial({ color: 0xffffff, side: THREE.DoubleSide });
  // A white surface facing a directional light of intensity PI comes out as exactly 1 with this material.
  const rig = createRig({ unit: Math.PI });
  proxyScene.add(rig.group);
  const placeholder = new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }); // decides only how the mesh casts shadows: from both sides
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  renderer.shadowMap.autoUpdate = false; // shadow maps are redrawn only when a light or the product moved
  const lightRT = new THREE.WebGLRenderTarget(4, 4, { type: THREE.HalfFloatType, samples: 4, generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter });
  const multiply = new FullScreenQuad(new THREE.ShaderMaterial({
    uniforms: { tLight: { value: lightRT.texture }, room: { value: 1 }, texel: { value: new THREE.Vector2() }, blur: { value: 1 } },
    vertexShader: VERT,
    // The canvas holds display values (gamma about 2.2), so multiplying the light in means multiplying by
    // light^(1/2.2). Blending computes 2 x source x canvas, which leaves room to brighten up to 2^2.2 = 4.6 times.
    fragmentShader: `
      uniform sampler2D tLight; uniform float room; uniform vec2 texel; uniform float blur; varying vec2 vUv;
      ${LIGHT_AT}
      void main() {
        vec3 light = shoulder(room + lightAt(tLight, vUv, texel, blur));
        gl_FragColor = vec4(0.5 * pow(clamp(light, 0.0, 4.59), vec3(1.0 / 2.2)), 1.0);
      }`,
    blending: THREE.CustomBlending, blendEquation: THREE.AddEquation, blendSrc: THREE.DstColorFactor, blendDst: THREE.SrcColorFactor,
    blendSrcAlpha: THREE.ZeroFactor, blendDstAlpha: THREE.OneFactor, depthTest: false, depthWrite: false, transparent: true,
  }));

  /** What a top-level object of the scene is, for the three passes. */
  const hasSplat = (r: THREE.Object3D) => { let y = false; r.traverse((x) => { if (x instanceof SplatMesh || x instanceof SparkRenderer) y = true; }); return y; };
  const hasLit = (r: THREE.Object3D) => { let y = false; r.traverse((x) => { const m = x as THREE.Mesh; if (m.isMesh && m.material && isLitMaterial(m.material)) y = true; }); return y; };
  const onlyLights = (r: THREE.Object3D) => { let l = false, other = false; r.traverse((x) => { if ((x as THREE.Light).isLight) l = true; else if ((x as THREE.Mesh).isMesh || (x as THREE.Line).isLine) other = true; }); return l && !other; };

  // Things that move (the objects page: one shell per piece of furniture). Each follows an object of the page.
  const followers: { mesh: THREE.Mesh; source: THREE.Object3D; offset: THREE.Matrix4 }[] = [];
  const size = new THREE.Vector2(), clear = new THREE.Color();
  let shadowSig = "";
  /** Light and shadow on the white room, seen through `cam`, into `target`. `props`: also the product. */
  function drawLight(cam: THREE.Camera, target: THREE.WebGLRenderTarget, props: THREE.Object3D[]) {
    // The product joins the white room for this pass: it casts and receives shadows like everything else.
    const undo: (() => void)[] = [];
    let sig = `${version}`;
    for (const f of followers) {
      f.source.updateWorldMatrix(true, false);
      f.mesh.matrix.multiplyMatrices(f.source.matrixWorld, f.offset);
      f.mesh.matrixWorldNeedsUpdate = true;
      f.mesh.visible = f.source.visible;
      const e = f.mesh.matrix.elements;
      sig += `|${e[0].toFixed(4)},${e[8].toFixed(4)},${e[12].toFixed(4)},${e[13].toFixed(4)},${e[14].toFixed(4)},${f.mesh.visible ? 1 : 0}`;
    }
    for (const root of props) {
      root.updateMatrixWorld(true);
      root.traverse((x) => {
        const m = x as THREE.Mesh, lit = m.isMesh && m.material && isLitMaterial(m.material);
        if (lit) {
          const was = [m.castShadow, m.receiveShadow];
          m.castShadow = m.receiveShadow = true;
          undo.push(() => { [m.castShadow, m.receiveShadow] = was; });
          const e = m.matrixWorld.elements;
          sig += `|${e[0].toFixed(4)},${e[5].toFixed(4)},${e[8].toFixed(4)},${e[12].toFixed(4)},${e[13].toFixed(4)},${e[14].toFixed(4)}`;
        } else if ((m.isMesh || (x as THREE.Line).isLine || (x as THREE.Points).isPoints || (x as THREE.Sprite).isSprite) && x.visible) {
          x.visible = false; // its soft blob shadow, handles and hit boxes are not part of the room
          undo.push(() => { x.visible = true; });
        }
      });
      const parent = root.parent;
      proxyScene.add(root);
      undo.push(() => parent?.add(root));
    }
    if (sig !== shadowSig) { shadowSig = sig; renderer.shadowMap.needsUpdate = true; }
    const alpha = renderer.getClearAlpha(), auto = renderer.autoClear;
    renderer.getClearColor(clear);
    renderer.autoClear = true;
    renderer.setClearColor(0x000000, 0);
    renderer.setRenderTarget(target);
    renderer.render(proxyScene, cam);
    renderer.setRenderTarget(null);
    renderer.setClearColor(clear, alpha);
    renderer.autoClear = auto;
    for (const u of undo.reverse()) u();
  }

  /** One frame. Replaces `renderer.render(scene, camera)` in the page. `cam`: another camera (the in-page preview
   *  renders, web/colourRender.ts); `clean`: without the light handles. */
  function render(cam: THREE.Camera = camera, clean = false) {
    gizmos.visible = open && !clean;
    if (gizmos.visible) syncGizmos();
    if (Q.get("lights") === "off") return renderer.render(scene, cam); // ?lights=off: as captured, whatever lights.json says (for checks)
    if (Q.has("proxy") && proxy) { // ?proxy=1: the room mesh the lights shine on, coloured by the direction it faces (for checks)
      const was = proxyScene.overrideMaterial;
      proxyScene.overrideMaterial = new THREE.MeshNormalMaterial({ side: THREE.DoubleSide });
      renderer.render(proxyScene, cam);
      proxyScene.overrideMaterial = was;
      return;
    }
    if (!shown || !proxy || !lightsActive(doc)) return renderer.render(scene, cam);
    renderer.getDrawingBufferSize(size);
    if (lightRT.width !== size.x || lightRT.height !== size.y) lightRT.setSize(size.x, size.y);
    const tops = [...scene.children], base = tops.filter((c) => c !== gizmos && (hasSplat(c) || hasLit(c) || onlyLights(c)));
    const props = base.filter((c) => !hasSplat(c) && hasLit(c)), over = tops.filter((c) => !base.includes(c));
    drawLight(cam, lightRT, props);

    const vis = new Map(tops.map((c) => [c, c.visible] as const)), u = (multiply.material as THREE.ShaderMaterial).uniforms;
    for (const c of over) c.visible = false;
    renderer.render(scene, cam);                       // the room and the product, as captured
    const auto = renderer.autoClear;
    renderer.autoClear = false;
    u.room.value = doc.room;
    u.texel.value.set(1 / size.x, 1 / size.y);
    u.blur.value = 0.6 + doc.softness * 1.6;
    multiply.render(renderer);                            // times the light
    if (SHOW_LIGHT) {                                     // ?lightonly=1: the light picture by itself, for checks
      const m = multiply.material as THREE.ShaderMaterial, was = m.blending;
      m.blending = THREE.NoBlending;
      multiply.render(renderer);
      m.blending = was;
    }
    for (const c of tops) c.visible = over.includes(c) ? vis.get(c)! : false;
    renderer.render(scene, cam);                       // handles and markers, undimmed
    renderer.autoClear = auto;
    for (const c of tops) c.visible = vis.get(c)!;
  }

  // ====================================================================================================
  // Relit pictures of the room, for the finish step
  // ====================================================================================================
  // The finish model takes the look of the room from a picture. The same picture, multiplied by the light on
  // the room's mesh seen from that picture's own camera, shows the room under the new lights.
  const relit = new FullScreenQuad(new THREE.ShaderMaterial({
    uniforms: { tLight: { value: null as THREE.Texture | null }, tImage: { value: null as THREE.Texture | null }, room: { value: 1 }, texel: { value: new THREE.Vector2() }, floor: { value: REF_FLOOR } },
    vertexShader: VERT,
    fragmentShader: `
      uniform sampler2D tLight; uniform sampler2D tImage; uniform float room; uniform vec2 texel; uniform float floor; varying vec2 vUv;
      ${LIGHT_AT}
      void main() {
        // Never darker than a share of the original: a crushed reference gives a muddy video (fal Agent).
        vec3 light = max(shoulder(room + lightAt(tLight, vUv, texel, 1.0)), vec3(floor));
        gl_FragColor = vec4(clamp(texture2D(tImage, vUv).rgb * pow(light, vec3(1.0 / 2.2)), 0.0, 1.0), 1.0);
      }`,
    depthTest: false, depthWrite: false,
  }));
  function refViews(): { view: string; url: string; aim: (cam: THREE.PerspectiveCamera) => void }[] {
    if (!manifest) return [];
    const pc = manifest.set.photoCamera;
    const pose = (cam: THREE.PerspectiveCamera, fov: number, aspect: number, turn: number) => {
      cam.fov = fov; cam.aspect = aspect; cam.near = 0.05; cam.far = 200;
      cam.position.set(...pc.position);
      cam.up.set(0, 1, 0);
      cam.lookAt(...pc.target);
      cam.rotateZ(-THREE.MathUtils.degToRad(pc.rollDeg ?? 0));
      cam.rotateY(turn);
      cam.updateProjectionMatrix();
      cam.updateMatrixWorld(true);
    };
    if (manifest.generated?.kind === "panorama") {
      // The panorama's side views (server/scenePano.ts): the front camera turned about its own up axis.
      return [["front", 0], ["right", -Math.PI / 2], ["back", Math.PI], ["left", Math.PI / 2]].map(([f, turn]) =>
        ({ view: f as string, url: `/${sceneName}/pano/${f}.png`, aim: (cam) => pose(cam, pc.fovY, pc.aspect, turn as number) }));
    }
    return [{ view: "still", url: `/${sceneName}/capture/still.png`, aim: (cam) => pose(cam, pc.fovY, pc.aspect, 0) }];
  }
  let refsBusy = false, refsAgain = false, refsDone: Promise<void> = Promise.resolve();
  const images = new Map<string, Promise<THREE.Texture>>();
  async function renderRefs() {
    if (refsBusy) { refsAgain = true; return; }
    if (!proxy || !lightsActive(doc) || NOSAVE || o.refs === false) return;
    refsBusy = true;
    const scene0 = sceneName, key = await sha(lightsKey(doc)), cam = new THREE.PerspectiveCamera(), u = (relit.material as THREE.ShaderMaterial).uniforms;
    try {
      for (const v of refViews()) {
        if (!images.has(v.url)) images.set(v.url, new THREE.TextureLoader().loadAsync(v.url).then((t) => { t.colorSpace = THREE.NoColorSpace; t.generateMipmaps = false; t.minFilter = THREE.LinearFilter; return t; }));
        const img = await images.get(v.url)!.catch(() => null);
        if (!img || scene0 !== sceneName) continue;
        const { width: w, height: h } = img.image as { width: number; height: number };
        const lt = new THREE.WebGLRenderTarget(w, h, { type: THREE.HalfFloatType, samples: 4, generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter });
        const out = new THREE.WebGLRenderTarget(w, h, { depthBuffer: false });
        v.aim(cam);
        shadowSig = ""; // the room without the product: its shadow does not belong in a picture of the empty room
        drawLight(cam, lt, []);
        shadowSig = "";
        u.tLight.value = lt.texture; u.tImage.value = img; u.room.value = doc.room; u.texel.value.set(1 / w, 1 / h);
        renderer.setRenderTarget(out);
        relit.render(renderer);
        renderer.setRenderTarget(null);
        const px = new Uint8Array(w * h * 4);
        renderer.readRenderTargetPixels(out, 0, 0, w, h, px);
        lt.dispose(); out.dispose();
        const c = Object.assign(document.createElement("canvas"), { width: w, height: h }), g = c.getContext("2d")!, id = g.createImageData(w, h);
        for (let y = 0; y < h; y++) id.data.set(px.subarray((h - 1 - y) * w * 4, (h - y) * w * 4), y * w * 4); // bottom row first -> top row first
        g.putImageData(id, 0, 0);
        const blob = await new Promise<Blob | null>((r) => c.toBlob(r, "image/png"));
        if (blob) await fetch(`/api/lights/ref?${new URLSearchParams({ scene: scene0, view: v.view, key })}`, { method: "POST", body: blob });
      }
    } finally {
      refsBusy = false;
      if (refsAgain) { refsAgain = false; refsDone = renderRefs(); }
      else o.onChange?.(); // the video step shows the relit picture it will send
    }
  }

  // ====================================================================================================
  // Handles in the room
  // ====================================================================================================
  const gizmos = new THREE.Group();
  gizmos.name = "light-handles";
  gizmos.visible = false;
  scene.add(gizmos);
  interface Handle { id: string; bulb: THREE.Mesh; halo: THREE.Mesh; stem: THREE.Line; foot: THREE.Mesh; beam: THREE.Line; aim: THREE.Mesh; cone: THREE.LineLoop }
  const handles = new Map<string, Handle>();
  const flat = (m: THREE.Material) => { m.depthTest = false; m.depthWrite = false; m.transparent = true; return m; };
  const CIRCLE = Array.from({ length: 49 }, (_, k) => new THREE.Vector3(Math.cos((k / 48) * 2 * Math.PI), Math.sin((k / 48) * 2 * Math.PI), 0));
  function makeHandle(id: string): Handle {
    const line = () => new THREE.Line(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3()]), flat(new THREE.LineBasicMaterial({ opacity: 0.7 })));
    const ringOnFloor = (a: number, b: number) => { const r = new THREE.Mesh(new THREE.RingGeometry(a, b, 40), flat(new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }))); r.rotation.x = -Math.PI / 2; return r; };
    const h: Handle = {
      id,
      bulb: new THREE.Mesh(new THREE.SphereGeometry(0.06, 20, 14), flat(new THREE.MeshBasicMaterial())),
      halo: new THREE.Mesh(new THREE.RingGeometry(0.085, 0.1, 40), flat(new THREE.MeshBasicMaterial({ color: 0xffffff, side: THREE.DoubleSide }))),
      stem: line(), foot: ringOnFloor(0.035, 0.055), beam: line(), aim: ringOnFloor(0.07, 0.1),
      cone: new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints(CIRCLE), flat(new THREE.LineBasicMaterial({ opacity: 0.55 }))),
    };
    for (const x of [h.stem, h.foot, h.beam, h.aim, h.cone, h.bulb, h.halo]) { x.renderOrder = 50; gizmos.add(x); }
    h.bulb.renderOrder = 51;
    return h;
  }
  const A = new THREE.Vector3(), B = new THREE.Vector3();
  function syncGizmos() {
    for (const [id, h] of handles) if (!doc.lights.some((l) => l.id === id)) { for (const x of Object.values(h)) if (x instanceof THREE.Object3D) { gizmos.remove(x); (x as THREE.Mesh).geometry.dispose(); } handles.delete(id); }
    for (const l of doc.lights) {
      if (!handles.has(l.id)) handles.set(l.id, makeHandle(l.id));
      const h = handles.get(l.id)!, col = new THREE.Color(l.color), dimmed = l.on ? 1 : 0.35, aimed = l.kind !== "lamp";
      for (const x of [h.bulb, h.stem, h.foot, h.beam, h.aim, h.cone]) { const m = x.material as THREE.MeshBasicMaterial; m.color.copy(col); m.opacity = dimmed * (x === h.bulb ? 1 : 0.7); }
      h.bulb.position.set(...l.position);
      // A bulb keeps about the same size on screen however far away it is.
      const s = Math.max(0.6, camera.position.distanceTo(h.bulb.position) * 0.28);
      h.bulb.scale.setScalar(s);
      h.halo.visible = l.id === selected;
      h.halo.position.copy(h.bulb.position);
      h.halo.quaternion.copy(camera.quaternion);
      h.halo.scale.setScalar(s);
      h.stem.geometry.setFromPoints([A.set(...l.position), B.set(l.position[0], 0, l.position[2])]);
      h.foot.position.set(l.position[0], 0.012, l.position[2]);
      h.foot.scale.setScalar(s);
      h.beam.visible = h.aim.visible = aimed;
      h.cone.visible = l.kind === "spot";
      if (aimed) {
        h.beam.geometry.setFromPoints([A.set(...l.position), B.set(...l.target)]);
        h.aim.position.set(l.target[0], l.target[1] + 0.014, l.target[2]);
        h.aim.scale.setScalar(s);
      }
      if (l.kind === "spot") { // the edge of the beam where it lands
        A.set(...l.position); B.set(...l.target);
        h.cone.position.copy(B);
        h.cone.lookAt(A);
        h.cone.scale.setScalar(Math.tan(THREE.MathUtils.degToRad(l.coneDeg / 2)) * A.distanceTo(B));
      }
    }
  }

  // ---- dragging: listeners on <main> in the capture phase, registered before the other layers of the page ----
  type Part = "bulb" | "foot" | "aim";
  let drag: { id: string; part: Part; lift: boolean } | null = null;
  const ray = new THREE.Raycaster(), P = new THREE.Vector3();
  const aimRay = (e: PointerEvent) => {
    const b = canvas.getBoundingClientRect();
    ray.setFromCamera(new THREE.Vector2(((e.clientX - b.left) / b.width) * 2 - 1, -((e.clientY - b.top) / b.height) * 2 + 1), camera);
  };
  /** The handle under the pointer, by distance on screen (handles are small and never hidden behind the room). */
  function under(e: PointerEvent): { id: string; part: Part } | null {
    const b = canvas.getBoundingClientRect();
    let best: { id: string; part: Part; d: number } | null = null;
    const test = (id: string, part: Part, p: Vec3, reach: number) => {
      P.set(...p).project(camera);
      if (P.z > 1 || P.z < -1) return;
      const d = Math.hypot((P.x * 0.5 + 0.5) * b.width + b.left - e.clientX, (-P.y * 0.5 + 0.5) * b.height + b.top - e.clientY);
      if (d < reach && (!best || d < best.d)) best = { id, part, d };
    };
    for (const l of doc.lights) {
      test(l.id, "bulb", l.position, 18);
      if (l.kind !== "lamp") test(l.id, "aim", l.target, 16);
      if (l.position[1] > 0.25) test(l.id, "foot", [l.position[0], 0, l.position[2]], 13);
    }
    return best;
  }
  const clampXZ = (v: number) => Math.max(-12, Math.min(12, v));
  o.main.addEventListener("pointerdown", (e) => {
    if (!open || e.target !== canvas || e.button !== 0) return;
    const hit = under(e);
    if (!hit) return;
    e.stopImmediatePropagation();
    e.preventDefault();
    canvas.setPointerCapture(e.pointerId);
    drag = { ...hit, lift: e.shiftKey };
    select(hit.id);
    canvas.style.cursor = "grabbing";
  }, true);
  o.main.addEventListener("pointermove", (e) => {
    if (!open) return;
    if (!drag) {
      if (e.target === canvas && !e.buttons) { const hit = under(e); if (hit) { canvas.style.cursor = "grab"; e.stopImmediatePropagation(); } }
      return;
    }
    e.stopImmediatePropagation();
    const l = doc.lights.find((x) => x.id === drag!.id);
    if (!l) return;
    aimRay(e);
    const up = new THREE.Vector3(0, 1, 0), bulb = new THREE.Vector3(...l.position);
    if (drag.part === "aim") {
      if (ray.ray.intersectPlane(new THREE.Plane(up, -l.target[1]), P) && P.distanceTo(camera.position) < 30) l.target = [clampXZ(P.x), l.target[1], clampXZ(P.z)];
    } else if (drag.part === "foot") {
      if (ray.ray.intersectPlane(new THREE.Plane(up, 0), P) && P.distanceTo(camera.position) < 30) l.position = [clampXZ(P.x), l.position[1], clampXZ(P.z)];
    } else {
      // The bulb: Shift lifts it; otherwise it slides at its own height. Seen from close to that height the
      // horizontal plane is edge-on, so then it slides in the plane that faces the camera instead.
      const facing = camera.getWorldDirection(new THREE.Vector3()).setY(0).normalize().negate();
      const level = Math.abs(camera.position.y - bulb.y) > 0.3;
      const plane = drag.lift || e.shiftKey || !level ? new THREE.Plane().setFromNormalAndCoplanarPoint(facing, bulb) : new THREE.Plane(up, -bulb.y);
      if (!ray.ray.intersectPlane(plane, P) || P.distanceTo(camera.position) > 30) return;
      l.position = drag.lift || e.shiftKey ? [l.position[0], Math.max(0.05, Math.min(6, P.y)), l.position[2]] : [clampXZ(P.x), l.position[1], clampXZ(P.z)];
    }
    changed(false);
  }, true);
  const drop = (e: PointerEvent) => {
    if (!drag) return;
    e.stopImmediatePropagation();
    drag = null;
    canvas.style.cursor = "";
    changed();
  };
  o.main.addEventListener("pointerup", drop, true);
  o.main.addEventListener("pointercancel", drop, true);

  // ====================================================================================================
  // Panel
  // ====================================================================================================
  const style = el("style");
  style.textContent = `
    #light-toggle.on { border-color: var(--warn, #ffd479); color: var(--warn, #ffd479); }
    #light-toggle.free { position: absolute; right: 14px; top: 12px; z-index: 6; background: var(--overlay, rgba(16,18,22,.8)); border: 1px solid var(--line, #2b2f36); border-radius: 999px; padding: 5px 11px; font: 12px system-ui, sans-serif; color: var(--text, #e6e9ee); cursor: pointer; }
    #light-panel { position: absolute; right: 14px; top: 52px; width: 292px; max-height: calc(100% - 68px); overflow-y: auto; z-index: 6; background: var(--panel, rgba(21,24,29,.95)); border: 1px solid var(--line, #2b2f36); border-radius: 12px; padding: 14px; color: var(--text, #e6e9ee); font: 13px/1.4 system-ui, "Segoe UI", sans-serif; display: flex; flex-direction: column; gap: 12px; }
    #light-panel h3 { margin: 0; font-size: 14px; display: flex; justify-content: space-between; align-items: center; }
    #light-panel h4 { margin: 0 0 6px; font-size: 11px; color: var(--dim, #8b93a1); text-transform: uppercase; letter-spacing: .06em; font-weight: 600; }
    #light-panel p { margin: 0; color: var(--dim, #8b93a1); font-size: 12px; }
    #light-panel button { font: inherit; border-radius: 8px; border: 1px solid var(--line, #2b2f36); background: var(--raised, #1c2028); color: inherit; padding: 6px 9px; cursor: pointer; }
    #light-panel button:hover:not(:disabled) { border-color: var(--line-strong, #3a404a); }
    #light-panel button:disabled { opacity: .45; cursor: default; }
    #light-panel .row { display: flex; gap: 8px; align-items: center; }
    #light-panel .row > label { flex: 0 0 84px; color: var(--soft, #b9c2cf); }
    #light-panel .row > input[type=range] { flex: 1; min-width: 0; }
    #light-panel .row > output { flex: 0 0 46px; text-align: right; color: var(--dim, #8b93a1); font-variant-numeric: tabular-nums; }
    #light-panel input[type=text] { flex: 1; min-width: 0; padding: 6px 8px; border-radius: 8px; border: 1px solid var(--line, #2b2f36); background: var(--field, #171a20); color: inherit; font: inherit; }
    #light-panel input[type=color] { width: 34px; height: 28px; padding: 0; border: 1px solid var(--line, #2b2f36); border-radius: 6px; background: none; cursor: pointer; }
    #light-panel .chips { display: flex; gap: 5px; flex-wrap: wrap; flex: 1; }
    #light-panel input[type=color] { flex: none; }
    #light-panel .chips button { width: 22px; height: 22px; padding: 0; border-radius: 50%; }
    #light-panel .wrap { display: flex; gap: 6px; flex-wrap: wrap; }
    #light-panel ul { list-style: none; margin: 0; padding: 0; display: grid; gap: 4px; }
    #light-panel li { display: flex; gap: 8px; align-items: center; padding: 5px 8px; border: 1px solid var(--line, #2b2f36); border-radius: 8px; cursor: pointer; }
    #light-panel li.sel { border-color: var(--warn, #ffd479); background: var(--accent-tint, #221f17); }
    #light-panel li .dot { width: 12px; height: 12px; border-radius: 50%; flex: none; }
    #light-panel li span.n { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    #light-panel li button { padding: 1px 7px; }
    #light-panel .check { display: flex; gap: 7px; align-items: center; color: var(--soft, #b9c2cf); }
    #light-panel .note { color: var(--warn, #ffd479); }`;
  const hud = document.getElementById("hud");
  const toggle = el("button", { id: "light-toggle", textContent: "Light", title: "Add, move, colour and dim lights. They light the room, the product, the preview video and the final video." });
  toggle.className = hud ? "pill" : "free";
  (hud ?? o.main).append(toggle);

  const range = (min: number, max: number, step: number) => el("input", { type: "range", min: String(min), max: String(max), step: String(step) });
  const roomIn = range(0, MAX_ROOM * 100, 1), roomOut = el("output"), softIn = range(0, 100, 1), softOut = el("output");
  const shownIn = el("input", { type: "checkbox", checked: true });
  const list = el("ul");
  const addLamp = el("button", { textContent: "+ Lamp", title: "Shines in every direction and fades with distance" });
  const addSpot = el("button", { textContent: "+ Spot", title: "A cone of light you aim" });
  const addSun = el("button", { textContent: "+ Sun", title: "Parallel light, like sun through a window" });
  const nameIn = el("input", { type: "text", maxLength: 40 }), colorIn = el("input", { type: "color" }), chips = el("div", { className: "chips" });
  const brightIn = range(0, MAX_INTENSITY * 100, 1), brightOut = el("output"), heightIn = range(0.05, 4, 0.01), heightOut = el("output");
  const coneIn = range(10, 110, 1), coneOut = el("output"), coneRow = el("div", { className: "row" }, el("label", { textContent: "Beam width" }), coneIn, coneOut);
  const shadowIn = el("input", { type: "checkbox" }), onIn = el("input", { type: "checkbox" });
  const hint = el("p");
  const edit = el("div", { style: "display:flex;flex-direction:column;gap:8px", hidden: true },
    el("h4", { textContent: "Selected light" }),
    el("div", { className: "row" }, nameIn, el("label", { className: "check", style: "flex:none" }, onIn, "on")),
    el("div", { className: "row" }, el("label", { textContent: "Colour" }), colorIn, chips),
    el("div", { className: "row" }, el("label", { textContent: "Brightness" }), brightIn, brightOut),
    el("div", { className: "row" }, el("label", { textContent: "Height" }), heightIn, heightOut),
    coneRow,
    el("label", { className: "check" }, shadowIn, "Casts shadows"),
    hint);
  const CHIPS: [string, string][] = [["Candle", kelvin(1900)], ["Warm bulb", kelvin(2700)], ["Neutral", kelvin(4200)], ["Daylight", "#ffffff"], ["Cool sky", kelvin(9000)], ["Red", "#ff3b30"], ["Amber", "#ff9a1f"], ["Green", "#35e06a"], ["Cyan", "#35d9ff"], ["Blue", "#3f6bff"], ["Magenta", "#ff3fa4"]];
  for (const [name, hex] of CHIPS) {
    const b = el("button", { title: name });
    b.style.background = hex;
    b.addEventListener("click", () => withSelected((l) => { l.color = hex; }));
    chips.append(b);
  }
  const looks = el("div", { className: "wrap" });
  const note = el("p", { className: "note" });
  const panel = el("div", { id: "light-panel", hidden: true },
    el("h3", {}, "Light", el("label", { className: "check", title: "Untick to see the room as it was captured" }, shownIn, "show")),
    el("div", {},
      el("div", { className: "row" }, el("label", { textContent: "Room light" }), roomIn, roomOut),
      el("div", { className: "row" }, el("label", { textContent: "Soft shadows" }), softIn, softOut)),
    el("div", {}, el("h4", { textContent: "Lights" }), list, el("div", { className: "wrap", style: "margin-top:6px" }, addLamp, addSpot, addSun)),
    edit,
    el("div", {}, el("h4", { textContent: "Looks" }), looks),
    note,
    el("p", { textContent: "Drag a light to slide it, Shift-drag to lift it. The large ring aims a spot or the sun." }),
    style);
  o.main.append(panel);
  for (const type of ["keydown", "keyup"]) panel.addEventListener(type, (e) => e.stopPropagation()); // typing must not walk the camera
  for (const type of ["pointerdown", "wheel", "dblclick"]) panel.addEventListener(type, (e) => e.stopPropagation());

  const near = (): Vec3 => o.product?.() ?? [0, 0, 0];
  const add = (p: Vec3, d: Vec3): Vec3 => [+(p[0] + d[0]).toFixed(3), +(p[1] + d[1]).toFixed(3), +(p[2] + d[2]).toFixed(3)];
  function newLight(kind: LightKind, over: Partial<LightDoc> = {}): LightDoc {
    const p = near(), n = doc.lights.filter((l) => l.kind === kind).length + 1;
    let id = 1; while (doc.lights.some((l) => l.id === `light-${id}`)) id++;
    const base = { lamp: { name: `Lamp ${n}`, color: kelvin(2700), intensity: 1.2, position: add(p, [0.8, 1.5, 0.8]) }, spot: { name: `Spot ${n}`, color: kelvin(4200), intensity: 2.5, position: add(p, [0.5, 2.4, 1.0]) }, sun: { name: `Sun ${n}`, color: kelvin(4800), intensity: 1.2, position: add(p, [-1.4, 1.5, 0.8]) } }[kind];
    return inside({ id: `light-${id}`, kind, on: true, target: [p[0], 0, p[2]], coneDeg: 40, shadows: true, ...base, ...over });
  }
  /** A new light must not start behind a wall: if the room's mesh lies between the product and the light, the
   *  light is pulled back to 25 cm in front of it. */
  function inside(l: LightDoc): LightDoc {
    if (!proxy) return l;
    const from = new THREE.Vector3(l.target[0], 0.6, l.target[2]), to = new THREE.Vector3(...l.position), d = to.clone().sub(from), len = d.length();
    // Hits within 60 cm of the product are specks of the mesh, not a wall.
    const hit = new THREE.Raycaster(from, d.normalize(), 0.6, len + 0.25).intersectObject(proxy, true)[0];
    if (!hit) return l;
    const at = from.addScaledVector(d, Math.max(0.3, hit.distance - 0.25));
    return { ...l, position: [+at.x.toFixed(3), +Math.max(0.2, at.y).toFixed(3), +at.z.toFixed(3)] };
  }
  function addLight(kind: LightKind) {
    if (doc.lights.length >= MAX_LIGHTS) return;
    const l = newLight(kind);
    doc.lights.push(l);
    selected = l.id;
    changed();
  }
  addLamp.addEventListener("click", () => addLight("lamp"));
  addSpot.addEventListener("click", () => addLight("spot"));
  addSun.addEventListener("click", () => addLight("sun"));
  const LOOKS: [string, string, () => LightsDoc][] = [
    ["Evening lamp", "The room dimmed, one warm lamp beside the product", () => ({ version: 1, room: 0.3, softness: 0.55, lights: [newLight("lamp", { name: "Warm lamp", color: kelvin(2500), intensity: 1.6, position: add(near(), [0.9, 1.2, 0.5]) })] })],
    ["Spotlight", "A dark room, one spot on the product", () => ({ version: 1, room: 0.2, softness: 0.3, lights: [newLight("spot", { name: "Key spot", color: kelvin(4200), intensity: 3, coneDeg: 34, position: add(near(), [0.5, 2.5, 1.1]) })] })],
    ["Low sun", "Warm, low light with long shadows", () => ({ version: 1, room: 0.6, softness: 0.2, lights: [newLight("sun", { name: "Low sun", color: "#ffb46b", intensity: 1.7, position: add(near(), [-1.7, 0.95, -0.9]) })] })],
    ["Neon", "A dark room, magenta from one side, cyan from the other", () => {
      const a = newLight("lamp", { name: "Magenta", color: "#ff3fa4", intensity: 0.9, position: add(near(), [-1.1, 1.1, 0.5]) });
      return { version: 1, room: 0.22, softness: 0.5, lights: [a, newLight("lamp", { name: "Cyan", color: "#35d9ff", intensity: 0.9, position: add(near(), [1.1, 1.3, -0.4]) })] };
    }],
    ["As captured", "Remove all lights and put the room light back to 100%", () => emptyLights()],
  ];
  /** A look replaces everything. Its lights are numbered afresh, whatever was there before. */
  function applyLook(make: () => LightsDoc) {
    doc = emptyLights();
    const next = make();
    doc = cleanLights({ ...next, lights: next.lights.map((l, k) => ({ ...l, id: `light-${k + 1}` })) });
    selected = doc.lights[0]?.id ?? null;
    changed();
  }
  for (const [name, title, make] of LOOKS) {
    const b = el("button", { textContent: name, title });
    b.addEventListener("click", () => applyLook(make));
    looks.append(b);
  }

  const withSelected = (f: (l: LightDoc) => void, save = true) => { const l = doc.lights.find((x) => x.id === selected); if (l) { f(l); changed(save); } };
  roomIn.addEventListener("input", () => { doc.room = roomIn.valueAsNumber / 100; changed(false); });
  softIn.addEventListener("input", () => { doc.softness = softIn.valueAsNumber / 100; changed(false); });
  for (const x of [roomIn, softIn, brightIn, heightIn, coneIn, colorIn]) x.addEventListener("change", () => changed());
  shownIn.addEventListener("change", () => { shown = shownIn.checked; });
  nameIn.addEventListener("input", () => withSelected((l) => { l.name = nameIn.value.slice(0, 40); }));
  onIn.addEventListener("change", () => withSelected((l) => { l.on = onIn.checked; }));
  colorIn.addEventListener("input", () => withSelected((l) => { l.color = colorIn.value; }, false));
  brightIn.addEventListener("input", () => withSelected((l) => { l.intensity = brightIn.valueAsNumber / 100; }, false));
  heightIn.addEventListener("input", () => withSelected((l) => { l.position = [l.position[0], heightIn.valueAsNumber, l.position[2]]; }, false));
  coneIn.addEventListener("input", () => withSelected((l) => { l.coneDeg = coneIn.valueAsNumber; }, false));
  shadowIn.addEventListener("change", () => withSelected((l) => { l.shadows = shadowIn.checked; }));

  function select(id: string | null) { selected = id; showPanel(); }
  function showPanel() {
    toggle.classList.toggle("on", open || lightsActive(doc));
    panel.hidden = !open;
    if (!open) return;
    roomIn.value = String(Math.round(doc.room * 100)); roomOut.textContent = `${Math.round(doc.room * 100)}%`;
    softIn.value = String(Math.round(doc.softness * 100)); softOut.textContent = `${Math.round(doc.softness * 100)}%`;
    for (const b of [addLamp, addSpot, addSun]) b.disabled = doc.lights.length >= MAX_LIGHTS;
    list.replaceChildren(...doc.lights.map((l) => {
      const dot = el("span", { className: "dot" }), on = el("input", { type: "checkbox", checked: l.on, title: "On / off" }), del = el("button", { textContent: "×", title: "Remove this light" });
      dot.style.background = l.color;
      const li = el("li", { className: l.id === selected ? "sel" : "" }, dot, el("span", { className: "n", textContent: `${l.name} · ${l.kind}` }), on, del);
      li.addEventListener("click", () => select(l.id));
      on.addEventListener("click", (e) => e.stopPropagation());
      on.addEventListener("change", () => { l.on = on.checked; changed(); });
      del.addEventListener("click", (e) => { e.stopPropagation(); doc.lights = doc.lights.filter((x) => x !== l); if (selected === l.id) selected = doc.lights[0]?.id ?? null; changed(); });
      return li;
    }));
    if (!doc.lights.length) list.replaceChildren(el("p", { textContent: "No lights yet. Add one, or pick a look below." }));
    const l = doc.lights.find((x) => x.id === selected);
    edit.hidden = !l;
    if (!l) return;
    if (document.activeElement !== nameIn) nameIn.value = l.name;
    onIn.checked = l.on;
    colorIn.value = l.color;
    brightIn.value = String(Math.round(l.intensity * 100)); brightOut.textContent = `${Math.round(l.intensity * 100)}%`;
    heightIn.value = String(l.position[1]); heightOut.textContent = `${l.position[1].toFixed(2)} m`;
    coneRow.hidden = l.kind !== "spot";
    coneIn.value = String(l.coneDeg); coneOut.textContent = `${Math.round(l.coneDeg)}°`;
    shadowIn.checked = l.shadows;
    hint.textContent = l.kind === "lamp" ? "100% = as bright as the room's own light on a surface 2 m away." : l.kind === "spot" ? "Drag the large ring on the floor to aim the beam." : "Parallel light from the bulb toward the large ring. It starts at the bulb: keep the bulb inside the room, in front of a window.";
  }
  toggle.addEventListener("click", () => { open = !open; showPanel(); });

  // ---- saving ----
  let saveTimer = 0, refTimer = 0, pending: Promise<void> = Promise.resolve(), resolveSave: (() => void) | null = null;
  /** The document changed. `settle` false while a slider or a drag is still moving: draw it, save later. */
  function changed(settle = true) {
    version++;
    rig.update(doc);
    showPanel();
    if (!settle || !sceneName) return;
    note.textContent = "";
    clearTimeout(saveTimer);
    if (!resolveSave) pending = new Promise<void>((r) => (resolveSave = r));
    const name = sceneName, body = JSON.stringify(cleanLights(doc), null, 2);
    saveTimer = window.setTimeout(async () => {
      try {
        if (!NOSAVE) {
          const res = await fetch(`/api/lights?scene=${name}`, { method: "POST", headers: { "content-type": "application/json" }, body });
          if (!res.ok) note.textContent = `Could not save the lights: ${(await res.json().catch(() => ({}))).error ?? res.status}`;
        }
      } finally { const r = resolveSave; resolveSave = null; r?.(); o.onChange?.(); }
    }, 250);
    clearTimeout(refTimer);
    refTimer = window.setTimeout(() => { refsDone = renderRefs(); }, 900); // the relit room pictures, once things have stopped moving
  }

  const api = {
    /** Call when a scene has been loaded: its lights, and the room mesh they shine on. */
    async load(name: string, m: Manifest) {
      sceneName = name; manifest = m;
      if (proxy) { proxyScene.remove(proxy); proxy.traverse((x) => (x as THREE.Mesh).geometry?.dispose()); proxy = null; }
      images.clear();
      doc = (await fetchLights(name)) ?? emptyLights();
      selected = doc.lights[0]?.id ?? null;
      version++;
      rig.update(doc);
      showPanel();
      for (const f of followers.splice(0)) { proxyScene.remove(f.mesh); f.mesh.geometry.dispose(); }
      const next = await (o.room ?? loadRoomProxy)(name, m);
      if (sceneName !== name) return;
      next.traverse((x) => { const mesh = x as THREE.Mesh; if (mesh.isMesh) { mesh.material = placeholder; mesh.castShadow = mesh.receiveShadow = true; } });
      proxy = next;
      proxyScene.add(proxy);
      shadowSig = "";
      // For links and checks: ?lights=open shows the panel, ?look=<name of a look> applies one,
      // ?shot=<url>[&wait=<ms>] posts one frame as PNG (combine with ?nosave=1 to leave lights.json alone).
      if (Q.get("lights") === "open") { open = true; showPanel(); }
      const look = LOOKS.find(([n]) => n.toLowerCase() === (Q.get("look") ?? "").toLowerCase());
      if (look) applyLook(look[2]);
      const shot = o.shotHook === false ? null : Q.get("shot");
      if (shot) setTimeout(async () => {
        render();
        const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, "image/png")); // same task as the render: the frame is still there
        if (blob) await fetch(shot, { method: "POST", body: blob });
      }, Number(Q.get("wait") ?? 6000));
    },
    render,
    /** Resolves when lights.json and the relit room pictures hold what is on screen (the video steps read them). */
    saved: async () => { await pending; await new Promise((r) => setTimeout(r, 0)); clearTimeout(refTimer); refsDone = renderRefs(); await refsDone; },
    get doc() { return doc; },
    get active() { return lightsActive(doc); },
    /** A shell that goes wherever `source` goes: it casts and receives shadows there. `geometry` is in world
     *  coordinates as loaded; `offset` moves it into the source's own frame (minus its pivot). */
    follow(source: THREE.Object3D, geometry: THREE.BufferGeometry, offset: Vec3 = [0, 0, 0]) {
      const mesh = new THREE.Mesh(geometry, placeholder);
      mesh.castShadow = mesh.receiveShadow = true;
      mesh.matrixAutoUpdate = false;
      mesh.frustumCulled = false;
      proxyScene.add(mesh);
      followers.push({ mesh, source, offset: new THREE.Matrix4().makeTranslation(...offset) });
      shadowSig = "";
    },
    /** For checks: where a light's handles are on the page, in CSS pixels. */
    where(id: string) {
      const l = doc.lights.find((x) => x.id === id), b = canvas.getBoundingClientRect();
      if (!l) return null;
      const px = (p: Vec3) => { P.set(...p).project(camera); return [Math.round((P.x * 0.5 + 0.5) * b.width + b.left), Math.round((-P.y * 0.5 + 0.5) * b.height + b.top)]; };
      return { bulb: px(l.position), foot: px([l.position[0], 0, l.position[2]]), aim: px(l.target) };
    },
    /** For checks: replace the lighting without the panel. */
    set(next: unknown) { doc = cleanLights(next); selected = doc.lights[0]?.id ?? null; changed(); },
  };
  (window as unknown as Record<string, unknown>).__lighting = api;
  return api;
}
