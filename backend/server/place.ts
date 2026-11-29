// server/place.ts: "hang this piece on the billboard" -> where in the room picture the product goes.
// Two calls (fal Agent's design, inputs/agent/16-place-by-words.md):
//   1. Sonnet (text only) turns the sentence into a short noun phrase a segmenter can find ("desk", "bulletin
//      board"), a few other words for it, which one if there are several ("left", "largest"), where the product
//      goes relative to it (on, against, beside, in front of, under, above), plus a phrase for the finish prompt.
//   2. fal-ai/sam-3/image finds that object in a picture of the room: the view the user is looking at (sent by
//      the page), guided by the point they clicked if they did. Older callers send the room's own picture.
// The page does the 3D part (web/product.ts): it casts rays through the returned pixels from the camera that
// took the picture into the room (the splat, and set.glb), fits a plane to the hits, and puts the product there.
// A click without words never comes here: the page places the product at the clicked spot itself, for free.
// Both calls go through fal.ts: logged, cached (the same sentence in the same room is free the second time).
import sharp from "sharp";
import { z } from "zod";
import { run } from "./fal";
import { fetchAsset } from "./set";

const CHAT = "openrouter/router/openai/v1/chat/completions";
const SEGMENT = "fal-ai/sam-3/image"; // $0.005 a request (published price)
const MODEL = process.env.PLACE_MODEL ?? "anthropic/claude-sonnet-5";

export const QUALIFIERS = ["left", "right", "center", "top", "bottom", "largest", "smallest"] as const;
// Where the product goes relative to the target. on: on top of it. against: flat against it (hung on a wall or board,
// leaning on a door). beside / in_front / under: on the floor next to it, in front of it (toward the room's
// camera), beneath it. above: in the air just above it.
export const RELATIONS = ["on", "against", "beside", "in_front", "under", "above"] as const;
export interface PlaceIntent {
  target: string;                    // a short noun phrase to find in the picture, e.g. "cork board"
  synonyms: string[];                // tried in turn when the target is not found
  qualifier: (typeof QUALIFIERS)[number] | null;
  relation: (typeof RELATIONS)[number];
  side: "left" | "right" | null;     // beside: which side, as seen in the room picture
  phrase: string;                    // for the finish prompt, e.g. "pinned flat to the cork board on the left wall"
}
export interface PlaceFound {
  intent: PlaceIntent;
  phrase: string;                    // the words the segmenter actually found
  score: number | null;
  box: [number, number, number, number]; // normalised cx, cy, w, h in the room picture
  anchor: [number, number];          // normalised u, v: the point deepest inside the object
  samples: [number, number][];       // normalised points well inside it, for fitting its plane
  matches: number;
  plateUrl: string;
  maskUrl: string;
}

const Intent = z.object({
  target: z.string().min(1),
  synonyms: z.array(z.string()).catch([]),
  qualifier: z.enum(QUALIFIERS).nullable().catch(null),
  relation: z.enum(RELATIONS).catch("on"),
  side: z.enum(["left", "right"]).nullable().catch(null),
  phrase: z.string().catch(""),
});
const SCHEMA = {
  type: "object", additionalProperties: false, required: ["target", "synonyms", "qualifier", "relation", "side", "phrase"],
  properties: {
    target: { type: "string" }, synonyms: { type: "array", items: { type: "string" } },
    qualifier: { anyOf: [{ type: "string", enum: QUALIFIERS }, { type: "null" }] },
    relation: { type: "string", enum: RELATIONS }, side: { anyOf: [{ type: "string", enum: ["left", "right"] }, { type: "null" }] }, phrase: { type: "string" },
  },
};

/** The sentence -> what to look for and how the product goes there. */
export async function parsePlacement(text: string, room: string, product: string) {
  const system = `You place one product in a room. The room was generated from this description: "${room}". The product is: ${product}.
The user says where the product should go. Reply with one JSON object:
- target: the object or surface the product goes relative to, 1 to 4 words, as a segmentation model would name it in a photo of the room (a concrete noun: "desk", "sofa", "floor", "window", "plant", "shelf", "rug"). When the user's word differs from the room description's, use the description's word.
- synonyms: 2 or 3 other names for the same thing, best first.
- qualifier: if the user picks one of several ("the left desk", "the big plant"): left, right, center, top, bottom, largest or smallest. Otherwise null.
- relation: where the product goes relative to the target. on = on top of it (a table, a shelf, a seat, the floor). against = flat against it, hung, pinned or leaning (a wall, a board, a door, a window). beside = on the floor next to it. in_front = on the floor in front of it. under = on the floor beneath it. above = in the air just above it. Something placed, put, pinned, stuck or hung "on" an upright surface (a wall, a bulletin board, a whiteboard, a door, a window, a fridge) is against, never on.
- side: only for beside, left or right as the user said; otherwise null.
- phrase: how the product sits there, for an image model, 6 to 14 words, no camera words (for example "standing on the wooden desk next to the monitor").`;
  const input = {
    model: MODEL, temperature: 0, max_tokens: 3000, reasoning: { max_tokens: 1024 }, // thinking counts against max_tokens
    messages: [{ role: "system", content: system }, { role: "user", content: text }],
    response_format: { type: "json_schema", json_schema: { name: "placement", strict: true, schema: SCHEMA } },
  };
  const r = await run<{ choices?: { message?: { content?: string } }[]; error?: { message?: string } }>("place_parse", CHAT, input);
  if (r.data.error) throw new Error(r.data.error.message ?? "the planner returned an error");
  if ((r.data.choices?.[0] as { finish_reason?: string } | undefined)?.finish_reason === "length") throw new Error("the reply was cut off (token limit)");
  const content = r.data.choices?.[0]?.message?.content ?? "";
  const json = content.slice(content.indexOf("{"), content.lastIndexOf("}") + 1);
  return { intent: Intent.parse(JSON.parse(json)) as PlaceIntent, seconds: r.seconds, cached: r.cached };
}

interface SamOut { masks: { url: string; width?: number | null; height?: number | null }[]; scores?: (number | null)[] | null; boxes?: (number[] | null)[] | null }

/** Find the target in a picture of the room. Tries the target, then its synonyms; with a clicked point (pixels),
 *  the match under that point wins; otherwise the qualifier (left, largest...) or the best score decides. */
export async function findInRoom(plateUrl: string, intent: PlaceIntent, point?: [number, number] | null): Promise<PlaceFound | null> {
  for (const phrase of [intent.target, ...intent.synonyms].map((s) => s.trim()).filter(Boolean).slice(0, 4)) {
    const r = await run<SamOut>("place_find", SEGMENT, {
      image_url: plateUrl, prompt: phrase, apply_mask: false, return_multiple_masks: true, max_masks: 4, include_scores: true, include_boxes: true, output_format: "png",
      ...(point ? { point_prompts: [{ x: Math.round(point[0]), y: Math.round(point[1]), label: 1 }] } : {}),
    });
    const found = r.data.masks.map((m, i) => ({ url: m.url, score: r.data.scores?.[i] ?? null, box: (r.data.boxes?.[i] ?? null) as [number, number, number, number] | null }))
      .filter((m) => m.box && (m.score ?? 1) > 0.25);
    if (!found.length) continue;
    const by: Record<string, (b: [number, number, number, number]) => number> = {
      left: (b) => -b[0], right: (b) => b[0], top: (b) => -b[1], bottom: (b) => b[1], center: (b) => -Math.hypot(b[0] - 0.5, b[1] - 0.5),
      largest: (b) => b[2] * b[3], smallest: (b) => -b[2] * b[3],
    };
    const key = intent.qualifier ? by[intent.qualifier] : null;
    let pick = found.reduce((best, m) => ((key ? key(m.box!) > key(best.box!) : (m.score ?? 0) > (best.score ?? 0)) ? m : best), found[0]);
    if (point) {
      // The match under the clicked point, if any of them is.
      for (const m of found) if (await maskHas(await fetchAsset(m.url, ".png"), point)) { pick = m; break; }
    }
    const { anchor, samples } = await maskPoints(await fetchAsset(pick.url, ".png"));
    return { intent, phrase, score: pick.score, box: pick.box!, anchor, samples, matches: found.length, plateUrl, maskUrl: pick.url };
  }
  return null;
}

/** Is the pixel (in the picture's own pixels) inside the mask? */
async function maskHas(file: string, [x, y]: [number, number]) {
  const img = sharp(file).greyscale(), meta = await img.metadata();
  const { data, info } = await img.raw().toBuffer({ resolveWithObject: true });
  const px = Math.min(info.width - 1, Math.max(0, Math.round((x / (meta.width ?? info.width)) * info.width))), py = Math.min(info.height - 1, Math.max(0, Math.round((y / (meta.height ?? info.height)) * info.height)));
  return data[(py * info.width + px) * info.channels] > 127;
}

/** The point deepest inside the mask (largest distance to its edge), and points well inside it. */
async function maskPoints(file: string) {
  const W = 256;
  const { data, info } = await sharp(file).greyscale().resize({ width: W, kernel: "nearest" }).raw().toBuffer({ resolveWithObject: true });
  const w = info.width, h = info.height, INF = 1e9;
  const d = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) d[i] = data[i * info.channels] > 127 ? INF : 0;
  // Two-pass chamfer distance (3-4), good enough to find the middle of a shape.
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    if (!d[i]) continue;
    let v = d[i];
    if (x > 0) v = Math.min(v, d[i - 1] + 3);
    if (y > 0) { v = Math.min(v, d[i - w] + 3); if (x > 0) v = Math.min(v, d[i - w - 1] + 4); if (x < w - 1) v = Math.min(v, d[i - w + 1] + 4); }
    d[i] = v;
  }
  for (let y = h - 1; y >= 0; y--) for (let x = w - 1; x >= 0; x--) {
    const i = y * w + x;
    if (!d[i]) continue;
    let v = d[i];
    if (x < w - 1) v = Math.min(v, d[i + 1] + 3);
    if (y < h - 1) { v = Math.min(v, d[i + w] + 3); if (x < w - 1) v = Math.min(v, d[i + w + 1] + 4); if (x > 0) v = Math.min(v, d[i + w - 1] + 4); }
    d[i] = v;
  }
  let best = 0, at = 0;
  for (let i = 0; i < w * h; i++) if (d[i] > best && d[i] < INF) { best = d[i]; at = i; }
  if (!best) throw new Error("the object's outline is empty");
  const uv = (i: number): [number, number] => [((i % w) + 0.5) / w, (Math.floor(i / w) + 0.5) / h];
  // Points at least half as deep as the deepest one: away from the edges, where depth is unreliable.
  const inner: number[] = [];
  for (let i = 0; i < w * h; i++) if (d[i] >= best * 0.5 && d[i] < INF) inner.push(i);
  const step = Math.max(1, Math.floor(inner.length / 80));
  return { anchor: uv(at), samples: inner.filter((_, k) => k % step === 0).slice(0, 80).map(uv) };
}

export async function place(i: { text: string; room: string; product: string; plateUrl: string; point?: [number, number] | null }) {
  const parsed = await parsePlacement(i.text, i.room, i.product);
  const found = await findInRoom(i.plateUrl, parsed.intent, i.point);
  return { intent: parsed.intent, found };
}
