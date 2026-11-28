// web/lightRig.ts: a lights document (shared/lights.ts) -> three.js lights with shadows.
// The same rig is used twice, so the live view and the video show the same light:
//   - web/lighting.ts lights a white copy of the room with it and multiplies the splat view by the result;
//   - web/studio.ts lights the grey-box render with it (white lights only: colour goes to the finish model
//     through the prompt and the relit room picture, see shared/lights.ts and docs/LIGHTING.md).
import * as THREE from "three";
import { cleanLights, REF_DISTANCE, type LightDoc, type LightsDoc } from "../backend/shared/lights";

export interface RigOptions {
  unit: number;        // three.js intensity of a directional light that counts as "1" for this material (see callers)
  neutral?: boolean;   // white lights whatever their colour (the grey-box video)
  gentle?: boolean;    // above 1, brightness rolls off (the grey-box video must not burn out: the model reads shapes from it)
  mapSize?: number;    // shadow map size of a lamp; spots get 2x, the sun 4x
}

/** scenes/<name>/lights.json, or null when the scene has none (the dev server answers a missing file with a page). */
export async function fetchLights(scene: string): Promise<LightsDoc | null> {
  try {
    const r = await fetch(`/${scene}/lights.json?t=${Date.now()}`);
    if (!r.ok || !(r.headers.get("content-type") ?? "").includes("json")) return null;
    return cleanLights(await r.json());
  } catch { return null; }
}

export function createRig(opts: RigOptions) {
  const group = new THREE.Group();
  group.name = "light-rig";
  const made = new Map<string, { kind: LightDoc["kind"]; light: THREE.PointLight | THREE.SpotLight | THREE.DirectionalLight }>();
  const size = opts.mapSize ?? 1024;
  const level = (x: number) => (opts.gentle && x > 1 ? 1 + (x - 1) / (1 + (x - 1) / 1.2) : x);

  function make(l: LightDoc) {
    const light = l.kind === "lamp" ? new THREE.PointLight() : l.kind === "spot" ? new THREE.SpotLight() : new THREE.DirectionalLight();
    if (!(light instanceof THREE.PointLight)) group.add(light.target);
    if (light instanceof THREE.DirectionalLight) {
      // One shadow map for the whole room: 9 m to every side of where the light points.
      Object.assign(light.shadow.camera, { left: -9, right: 9, top: 9, bottom: -9 });
      light.shadow.mapSize.set(size * 4, size * 4);
    } else {
      light.decay = 2;
      light.distance = 0;
      Object.assign(light.shadow.camera, { near: 0.05, far: 40 });
      light.shadow.mapSize.set(light instanceof THREE.SpotLight ? size * 2 : size, light instanceof THREE.SpotLight ? size * 2 : size);
    }
    light.shadow.camera.updateProjectionMatrix();
    group.add(light);
    return light;
  }

  /** Bring the three.js lights in line with the document. Cheap: lights are reused while their kind stays. */
  function update(doc: LightsDoc) {
    const keep = new Set<string>();
    for (const l of doc.lights) {
      keep.add(l.id);
      let m = made.get(l.id);
      if (m && m.kind !== l.kind) { remove(l.id); m = undefined; }
      if (!m) { m = { kind: l.kind, light: make(l) }; made.set(l.id, m); }
      const light = m.light;
      light.visible = l.on && l.intensity > 0.005;
      light.color.set(opts.neutral ? "#ffffff" : l.color);
      light.castShadow = l.shadows;
      // Shadow edges: a wider filter, and for the sun a longer reach of the same filter.
      light.shadow.radius = 1 + doc.softness * 7;
      light.shadow.bias = -0.0008;
      light.shadow.normalBias = 0.03;
      if (light instanceof THREE.DirectionalLight) {
        // Parallel light from the bulb toward the target. Only what lies between the bulb and the target casts
        // shadows: the sun is meant to come in through a window, so the wall behind the bulb must not block it.
        const dir = new THREE.Vector3(...l.position).sub(new THREE.Vector3(...l.target));
        if (dir.lengthSq() < 1e-6) dir.set(0, 1, 0);
        const reach = Math.max(0.5, dir.length());
        light.target.position.set(...l.target);
        light.position.copy(light.target.position).addScaledVector(dir.normalize(), reach);
        Object.assign(light.shadow.camera, { near: 0.02, far: reach + 30 });
        light.shadow.camera.updateProjectionMatrix();
        light.intensity = opts.unit * level(l.intensity);
      } else {
        light.position.set(...l.position);
        // A lamp of intensity 1 gives one unit on a surface facing it from REF_DISTANCE metres.
        light.intensity = opts.unit * level(l.intensity) * REF_DISTANCE * REF_DISTANCE;
        if (light instanceof THREE.SpotLight) {
          light.target.position.set(...l.target);
          light.angle = THREE.MathUtils.degToRad(l.coneDeg / 2);
          light.penumbra = 0.25 + doc.softness * 0.5;
        }
      }
    }
    for (const id of [...made.keys()]) if (!keep.has(id)) remove(id);
    group.updateMatrixWorld(true);
  }
  function remove(id: string) {
    const m = made.get(id);
    if (!m) return;
    group.remove(m.light);
    if (!(m.light instanceof THREE.PointLight)) group.remove(m.light.target);
    m.light.shadow.dispose();
    m.light.dispose();
    made.delete(id);
  }
  return { group, update, dispose: () => { for (const id of [...made.keys()]) remove(id); } };
}

// The grey-box render (web/studio.ts): a light of intensity 1 adds a little more than the render's own flat light
// (hemisphere 1.6) on a surface that faces it. Set by eye on the two test scenes; not tuned against the finish model.
export const STUDIO_UNIT = 1.8;
