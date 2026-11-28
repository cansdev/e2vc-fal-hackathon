// shared/lights.ts: the lights a user places in a scene. Pure TS, used by the page, the studio and the server.
// Saved as scenes/<name>/lights.json. World: metres, Y up, floor y = 0 (shared/scene.ts).
//
// One unit of light: `room` = 1 is the room's own light exactly as captured; a light of `intensity` 1 adds the
// same amount again on a surface that faces it from REF_DISTANCE metres (lamp, spot) or at any distance (sun).
import type { Vec3 } from "./scene";

export type LightKind = "lamp" | "spot" | "sun";
export interface LightDoc {
  id: string;
  name: string;
  kind: LightKind;          // lamp: shines all round. spot: a cone toward `target`. sun: parallel light from `position` toward `target`
  on: boolean;
  color: string;            // #rrggbb
  intensity: number;        // 0..MAX_INTENSITY
  position: Vec3;
  target: Vec3;             // spot and sun only
  coneDeg: number;          // spot only: full angle of the cone
  shadows: boolean;
}
export interface LightsDoc {
  version: 1;
  room: number;             // the room's own light: 0 = off, 1 = as captured, up to MAX_ROOM
  softness: number;         // 0..1: how soft the shadow edges are
  lights: LightDoc[];
}

export const REF_DISTANCE = 2, MAX_INTENSITY = 4, MAX_ROOM = 1.5, MAX_LIGHTS = 6;
// What goes to the finish model must stay readable (fal Agent, not yet measured): the grey video keeps at
// least this much of its own flat light, and the relit room picture is never darker than this share of the original.
export const GREY_FLOOR = 0.35, REF_FLOOR = 0.28;
export const emptyLights = (): LightsDoc => ({ version: 1, room: 1, softness: 0.4, lights: [] });

/** Anything read from disk or the network -> a valid document (unknown fields dropped, numbers clamped). */
export function cleanLights(raw: unknown): LightsDoc {
  const d = (raw ?? {}) as Partial<LightsDoc>, num = (x: unknown, lo: number, hi: number, dflt: number) => (typeof x === "number" && Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : dflt);
  const vec = (v: unknown, dflt: Vec3): Vec3 => (Array.isArray(v) && v.length === 3 && v.every((x) => typeof x === "number" && Number.isFinite(x)) ? [+v[0].toFixed(3), +v[1].toFixed(3), +v[2].toFixed(3)] : dflt);
  const lights = (Array.isArray(d.lights) ? d.lights : []).slice(0, MAX_LIGHTS).map((l, k): LightDoc => ({
    id: typeof l?.id === "string" && /^[\w-]{1,40}$/.test(l.id) ? l.id : `light-${k + 1}`,
    name: typeof l?.name === "string" ? l.name.slice(0, 40) : `Light ${k + 1}`,
    kind: l?.kind === "spot" || l?.kind === "sun" ? l.kind : "lamp",
    on: l?.on !== false,
    color: typeof l?.color === "string" && /^#[0-9a-f]{6}$/i.test(l.color) ? l.color.toLowerCase() : "#ffffff",
    intensity: num(l?.intensity, 0, MAX_INTENSITY, 1),
    position: vec(l?.position, [0, 2, 0]),
    target: vec(l?.target, [0, 0, 0]),
    coneDeg: num(l?.coneDeg, 8, 120, 45),
    shadows: l?.shadows !== false,
  }));
  // Two lights must never share an id (everything is keyed by it).
  const seen = new Set<string>();
  for (const l of lights) { let n = 1; while (seen.has(l.id)) l.id = `light-${n++}`; seen.add(l.id); }
  return { version: 1, room: num(d.room, 0, MAX_ROOM, 1), softness: num(d.softness, 0, 1, 0.4), lights };
}

/** False while the scene looks exactly as captured: nothing has to be rendered, described or paid for again. */
export const lightsActive = (d: LightsDoc | null | undefined): d is LightsDoc => !!d && (Math.abs(d.room - 1) > 0.005 || d.lights.some((l) => l.on && l.intensity > 0.005));

/** The same lighting gives the same string: used in the names of renders and relit pictures. */
export const lightsKey = (d: LightsDoc) => JSON.stringify(cleanLights(d));

export function rgbOf(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** Colour temperature in kelvin -> #rrggbb (Tanner Helland's fit; good from 1500 K to 10000 K). */
export function kelvin(k: number): string {
  const t = Math.min(10000, Math.max(1500, k)) / 100, c = (x: number) => Math.round(Math.min(255, Math.max(0, x)));
  const r = t <= 66 ? 255 : 329.698727446 * (t - 60) ** -0.1332047592;
  const g = t <= 66 ? 99.4708025861 * Math.log(t) - 161.1195681661 : 288.1221695283 * (t - 60) ** -0.0755148492;
  const b = t >= 66 ? 255 : t <= 19 ? 0 : 138.5177312231 * Math.log(t - 10) - 305.0447927307;
  return "#" + [r, g, b].map((x) => c(x).toString(16).padStart(2, "0")).join("");
}

/** "#ffb060" -> "warm amber". Names a finish model understands; no numbers. */
export function colorWord(hex: string): string {
  const [r, g, b] = rgbOf(hex).map((x) => x / 255), max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
  const sat = max === 0 ? 0 : d / max;
  let h = d === 0 ? 0 : max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  h = (h * 60 + 360) % 360;
  if (sat < 0.1) return "neutral white";
  if (sat < 0.38) return h < 75 || h > 330 ? "warm white" : h < 170 ? "pale green" : h < 265 ? "cool bluish white" : "pale lilac";
  const deep = sat > 0.75;
  if (h < 14 || h >= 345) return deep ? "deep red" : "soft red";
  if (h < 30) return deep ? "orange" : "warm orange";
  if (h < 48) return deep ? "amber" : "warm amber";
  if (h < 70) return "yellow";
  if (h < 160) return "green";
  if (h < 200) return "cyan";
  if (h < 255) return deep ? "deep blue" : "blue";
  if (h < 290) return "violet";
  if (h < 325) return "magenta";
  return "pink";
}

const dist = (a: Vec3, b: Vec3) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const m = (x: number) => (x < 0.95 ? `${Math.round(x * 10) * 10} cm` : `${x.toFixed(1).replace(/\.0$/, "")} m`);

/** The lighting in plain words, for the finish prompt. No camera words, no left or right (they depend on the
 *  view); where the shadows fall is in the grey video itself. `product`: where the product stands on the floor. */
export function lightWords(doc: LightsDoc, product: Vec3 = [0, 0, 0]): string {
  // Wording follows the fal Agent's advice (inputs/agent/16-movable-lights.md): brightest light first, each light
  // named by what it is in the room, and one line that protects the product's own colours.
  const on = doc.lights.filter((l) => l.on && l.intensity > 0.005).sort((a, b) => b.intensity - a.intensity), parts: string[] = [];
  const room = doc.room;
  if (room < 0.08) parts.push(on.length ? "The room's own light is off: the room is dark except for the lights described here." : "The room's own light is off: the room is almost black.");
  else if (room < 0.9) parts.push(`The room's own light is dimmed to about ${Math.round(room * 10) * 10} percent of the reference: ${room < 0.45 ? "a dark, moody room" : "a subdued room"}.`);
  else if (room > 1.1) parts.push("The room's own light is brighter than in the reference.");
  for (const l of on) {
    const strength = l.intensity < 0.45 ? "faint" : l.intensity < 0.9 ? "soft" : l.intensity < 1.8 ? "bright" : "very bright";
    const col = colorWord(l.color), h = l.position[1], away = Math.hypot(l.position[0] - product[0], l.position[2] - product[2]);
    const where = away < 0.5 ? "directly above the product" : `${m(away)} from the product`;
    if (l.kind === "sun") {
      const d = dist(l.position, l.target), elev = Math.round((Math.asin(Math.max(-1, Math.min(1, (l.position[1] - l.target[1]) / (d || 1)))) * 180) / Math.PI / 5) * 5;
      parts.push(`${cap(strength)} ${col} directional light, like sun through a window, falls from about ${Math.max(5, elev)} degrees above the floor and casts ${elev < 35 ? "long" : "short"} parallel shadows.`);
    } else if (l.kind === "spot") {
      const aim = Math.hypot(l.target[0] - product[0], l.target[2] - product[2]) < 0.4 ? "aimed at the product" : `aimed at the floor ${m(Math.hypot(l.target[0] - product[0], l.target[2] - product[2]))} from the product`;
      parts.push(`A ${strength} ${col} spotlight, ${m(h)} above the floor and ${where}, ${aim}: a ${l.coneDeg < 35 ? "narrow" : "wide"} pool of light with a soft edge.`);
    } else {
      const kind = h < 0.6 ? "a low lamp near the floor" : h < 1.7 ? "a lamp at table height" : "a lamp hanging from above";
      parts.push(`${cap(strength)} ${col} light from ${kind}, ${m(h)} above the floor and ${where}; it fades with distance.`);
    }
  }
  if (!parts.length) return "";
  const dim = room < 0.9 ? " Areas away from these lights stay dim but readable." : "";
  return `Lighting: ${parts.join(" ")} Shadows fall where the grey video shows them; the light's colour and mood follow the second reference image.${on.length ? dim : ""} No other light sources. The product keeps its true colours.`;
}
const cap = (s: string) => s[0].toUpperCase() + s.slice(1);
