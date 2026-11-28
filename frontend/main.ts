// Set check (build step 2): render the set from the photo camera and overlay the plate. They must line up.
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import type { SceneManifest } from "../backend/shared/scene";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const name = new URLSearchParams(location.search).get("scene") ?? "loft";
const manifest = (await (await fetch(`/${name}/scene.json`)).json()) as Pick<SceneManifest, "set" | "safeVolume">;
const photo = manifest.set.photoCamera;

const stage = $("stage");
const plate = $<HTMLImageElement>("plate");
plate.src = manifest.set.plateUrl;

const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
stage.prepend(renderer.domElement);
const scene = new THREE.Scene();
scene.background = new THREE.Color(0xdfe3ea); // holes in the set show as this colour
const camera = new THREE.PerspectiveCamera(photo.fovY, photo.aspect, 0.05, 200);
const controls = new OrbitControls(camera, renderer.domElement);
const render = () => renderer.render(scene, camera);
controls.addEventListener("change", render);

const helpers = new THREE.Group();
const grid = new THREE.GridHelper(10, 10, 0x00ffaa, 0x00ffaa); // 1 m cells on the floor
grid.position.y = 0.002;
(grid.material as THREE.Material).transparent = true;
(grid.material as THREE.Material).opacity = 0.5;
helpers.add(grid, new THREE.AxesHelper(1)); // subject anchor; blue (+Z) points at the photo camera
scene.add(helpers);

function toPhotoCamera() {
  camera.position.set(...photo.position);
  camera.up.set(0, 1, 0);
  camera.lookAt(...photo.target);
  camera.rotateZ(-THREE.MathUtils.degToRad(photo.rollDeg ?? 0)); // OrbitControls drops the roll on first drag
  controls.target.set(...photo.target);
  render();
}

function resize() {
  const w = Math.min(window.innerWidth - 24, 1200);
  stage.style.width = `${w}px`;
  stage.style.height = `${w / photo.aspect}px`;
  renderer.setPixelRatio(window.devicePixelRatio);
  renderer.setSize(w, w / photo.aspect, false);
  render();
}
window.addEventListener("resize", resize);

$<HTMLInputElement>("opacity").addEventListener("input", (e) => (plate.style.opacity = (e.target as HTMLInputElement).value));
$<HTMLSelectElement>("blend").addEventListener("change", (e) => (plate.style.mixBlendMode = (e.target as HTMLSelectElement).value));
$<HTMLInputElement>("grid").addEventListener("change", (e) => { helpers.visible = (e.target as HTMLInputElement).checked; render(); });
$("reset").addEventListener("click", toPhotoCamera);
plate.style.opacity = "0";

// Test hooks: ?overlay=0.5&blend=difference&grid=0
const qs = new URLSearchParams(location.search);
if (qs.has("overlay")) plate.style.opacity = $<HTMLInputElement>("opacity").value = qs.get("overlay")!;
if (qs.has("blend")) plate.style.mixBlendMode = $<HTMLSelectElement>("blend").value = qs.get("blend")!;
if (qs.get("grid") === "0") { helpers.visible = false; $<HTMLInputElement>("grid").checked = false; }

const gltf = await new GLTFLoader().loadAsync(`/${name}/${manifest.set.glbUrl}`);
scene.add(gltf.scene);
let tris = 0;
gltf.scene.traverse((o) => { const m = o as THREE.Mesh; if (m.isMesh) tris += (m.geometry.index?.count ?? 0) / 3; });
$("title").textContent = `set check: ${name}`;
$("info").textContent = `${tris.toLocaleString()} tris, photo camera ${photo.position.map((v) => v.toFixed(2)).join(", ")} m, fovY ${photo.fovY}`;
resize();
toPhotoCamera();
document.body.dataset.ready = "1";
