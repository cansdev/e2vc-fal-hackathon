// A 3D model made outside the app (Meshy, Blender, a marketplace, a CAD export) -> one GLB, in the browser.
// three.js has a loader for every common format; the page loads the file the user picked, together with any files
// it refers to (an .obj's .mtl and textures, a .gltf's .bin), and writes it out as a single GLB with GLTFExporter.
// The server then treats it like any other product model (server/product.ts productModel): normalised, simplified,
// a grey stand-in, reference pictures on white. Nothing is sent to a model; it is free.
import * as THREE from "three";
import { ColladaLoader } from "three/addons/loaders/ColladaLoader.js";
import { DRACOLoader } from "three/addons/loaders/DRACOLoader.js";
import { FBXLoader } from "three/addons/loaders/FBXLoader.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { MTLLoader } from "three/addons/loaders/MTLLoader.js";
import { OBJLoader } from "three/addons/loaders/OBJLoader.js";
import { PLYLoader } from "three/addons/loaders/PLYLoader.js";
import { STLLoader } from "three/addons/loaders/STLLoader.js";
import { ThreeMFLoader } from "three/addons/loaders/3MFLoader.js";
import { TDSLoader } from "three/addons/loaders/TDSLoader.js";
import { USDZLoader } from "three/addons/loaders/USDZLoader.js";
import { GLTFExporter } from "three/addons/exporters/GLTFExporter.js";
import { MeshoptDecoder } from "three/addons/libs/meshopt_decoder.module.js";

/** The formats the picker accepts: the model itself, then files a model may refer to. */
export const MODEL_EXTS = ["glb", "gltf", "obj", "fbx", "stl", "ply", "dae", "3mf", "usdz", "3ds"] as const;
export const SIDE_EXTS = ["mtl", "bin", "png", "jpg", "jpeg", "webp", "tga", "bmp", "ktx2"] as const;
export const ACCEPT = [...MODEL_EXTS, ...SIDE_EXTS].map((e) => `.${e}`).join(",");
/** STL and 3MF come from CAD and 3D printing, where Z is up; everything else is usually Y up. */
export const defaultUp = (file: string): "y" | "z" => (/\.(stl|3mf)$/i.test(file) ? "z" : "y");

const ext = (name: string) => name.split(".").pop()!.toLowerCase();
const base = (url: string) => decodeURIComponent(url.split(/[?#]/)[0].split(/[\\/]/).pop() ?? "").toLowerCase();

export interface Imported { glb: Blob; name: string; triangles: number; size: [number, number, number]; textures: number; missing: string[] }

export async function toGlb(files: File[], up: "y" | "z"): Promise<Imported> {
  const main = files.find((f) => (MODEL_EXTS as readonly string[]).includes(ext(f.name)));
  if (!main) throw new Error(`Pick a 3D model: ${MODEL_EXTS.map((e) => `.${e}`).join(", ")} (with its .mtl, .bin or texture files, if it has any).`);
  // Every other picked file is served under its own name, so the model's references to it resolve.
  const urls = new Map(files.map((f) => [f.name.toLowerCase(), URL.createObjectURL(f)]));
  const manager = new THREE.LoadingManager();
  let loaded = 0, total = 0; // textures keep loading after the model itself has come back
  manager.onStart = manager.onProgress = (_u, l, t) => { loaded = l; total = t; };
  const missing = new Set<string>();
  const ours = new Set(urls.values());
  manager.setURLModifier((url) => {
    // Our own file URLs and inline data pass through. Anything else (a texture named in an .mtl, a .gltf's .bin,
    // even one resolved against a blob: address) is matched to a picked file by its name.
    if (url.startsWith("data:") || ours.has(url)) return url;
    const hit = urls.get(base(url));
    if (!hit) missing.add(base(url));
    return hit ?? url;
  });
  const mainUrl = urls.get(main.name.toLowerCase())!;
  let root: THREE.Object3D;
  try {
    switch (ext(main.name)) {
      case "glb": case "gltf": {
        const draco = new DRACOLoader(manager).setDecoderPath("/vendor/draco/");
        root = (await new GLTFLoader(manager).setDRACOLoader(draco).setMeshoptDecoder(MeshoptDecoder).loadAsync(mainUrl)).scene;
        draco.dispose();
        break;
      }
      case "obj": {
        const obj = new OBJLoader(manager), mtl = files.find((f) => ext(f.name) === "mtl");
        if (mtl) { const m = await new MTLLoader(manager).loadAsync(urls.get(mtl.name.toLowerCase())!); m.preload(); obj.setMaterials(m); }
        root = await obj.loadAsync(mainUrl);
        break;
      }
      case "fbx": root = await new FBXLoader(manager).loadAsync(mainUrl); break;
      case "dae": {
        const dae = await new ColladaLoader(manager).loadAsync(mainUrl);
        if (!dae) throw new Error("This .dae file could not be read.");
        root = dae.scene;
        break;
      }
      case "3mf": root = await new ThreeMFLoader(manager).loadAsync(mainUrl); break;
      case "usdz": root = await new USDZLoader(manager).loadAsync(mainUrl); break;
      case "3ds": root = await new TDSLoader(manager).loadAsync(mainUrl); break;
      case "stl": case "ply": {
        const geo = await (ext(main.name) === "stl" ? new STLLoader(manager) : new PLYLoader(manager)).loadAsync(mainUrl);
        if (!geo.index && geo.getAttribute("position").count % 3 !== 0) throw new Error("This file is a point cloud, not a surface. Use a mesh.");
        if (!geo.getAttribute("normal")) geo.computeVertexNormals();
        const colours = !!geo.getAttribute("color");
        root = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ color: colours ? 0xffffff : 0xb8b8b8, vertexColors: colours, roughness: 0.8 }));
        break;
      }
      default: throw new Error(`.${ext(main.name)} is not supported`);
    }
  } finally {
    for (const u of urls.values()) setTimeout(() => URL.revokeObjectURL(u), 30_000); // textures may still be decoding
  }

  // Only the model: no lights, cameras or helpers it was saved with.
  const drop: THREE.Object3D[] = [];
  root.traverse((o) => { if ((o as THREE.Light).isLight || (o as THREE.Camera).isCamera) drop.push(o); });
  for (const o of drop) o.removeFromParent();
  let triangles = 0, meshes = 0;
  const textures = new Set<THREE.Texture>();
  root.traverse((o) => {
    const m = o as THREE.Mesh;
    if (!m.isMesh) return;
    meshes++;
    const g = m.geometry;
    triangles += (g.index ? g.index.count : g.getAttribute("position").count) / 3;
    for (const mat of ([] as THREE.Material[]).concat(m.material)) for (const v of Object.values(mat)) if ((v as THREE.Texture)?.isTexture) textures.add(v as THREE.Texture);
  });
  if (!meshes) throw new Error("The file has no surfaces in it.");
  // Z up (CAD, 3D printing): stand it up the way the app expects, Y up.
  const holder = new THREE.Group();
  if (up === "z") holder.rotation.x = -Math.PI / 2;
  holder.add(root);
  holder.updateMatrixWorld(true);
  const size = new THREE.Box3().setFromObject(holder).getSize(new THREE.Vector3());
  if (!(Math.max(size.x, size.y, size.z) > 0)) throw new Error("The model has no size.");
  // Wait for textures that are still loading before writing them out (at most 10 s).
  for (let i = 0; i < 100 && loaded < total; i++) await new Promise((r) => setTimeout(r, 100));
  // GLB stores standard (PBR) materials. Older kinds (OBJ/MTL, FBX, 3DS: Phong, Lambert) are turned into standard
  // ones keeping colour, texture, transparency; a texture whose picture never loaded is dropped, not fatal.
  const usable = (t: THREE.Texture | null | undefined) => { const im = t?.image as { width?: number; data?: unknown } | undefined; return !!t && !!im && ((im.width ?? 0) > 0 || !!im.data); };
  holder.traverse((o) => {
    const m = o as THREE.Mesh;
    if (!m.isMesh) return;
    const fix = (mat: THREE.Material): THREE.Material => {
      const src = mat as THREE.MeshPhongMaterial;
      for (const k of ["map", "normalMap", "alphaMap", "emissiveMap", "aoMap", "bumpMap", "specularMap"] as const) {
        const t = (src as unknown as Record<string, THREE.Texture | null>)[k];
        if (t && !usable(t)) { (src as unknown as Record<string, THREE.Texture | null>)[k] = null; missing.add(t.name || k); }
      }
      // Models from other tools are often wound the wrong way in places: show both sides so nothing goes missing.
      mat.side = THREE.DoubleSide;
      if ((mat as THREE.MeshStandardMaterial).isMeshStandardMaterial || (mat as THREE.MeshBasicMaterial).isMeshBasicMaterial) return mat;
      return new THREE.MeshStandardMaterial({
        name: mat.name, color: src.color ?? new THREE.Color(0xb8b8b8), map: src.map ?? null, normalMap: src.normalMap ?? null, alphaMap: src.alphaMap ?? null,
        emissive: src.emissive ?? new THREE.Color(0), emissiveMap: src.emissiveMap ?? null, transparent: mat.transparent, opacity: mat.opacity, side: THREE.DoubleSide,
        vertexColors: mat.vertexColors, roughness: 0.8, metalness: 0,
      });
    };
    m.material = Array.isArray(m.material) ? m.material.map(fix) : fix(m.material);
  });
  const out = await new GLTFExporter().parseAsync(holder, { binary: true, onlyVisible: true, maxTextureSize: 2048 }) as ArrayBuffer;
  return { glb: new Blob([out], { type: "model/gltf-binary" }), name: main.name.replace(/\.[^.]+$/, ""), triangles: Math.round(triangles), size: [size.x, size.y, size.z], textures: textures.size, missing: [...missing] };
}
