// server/objectRefs.ts: pictures of the room's own objects (a painting, the bench, the tree), each cut out on white,
// for the finish model to colour the grey preview's shapes from. Cut-outs, not frames: a reference that shows the
// room from a viewpoint gets copied as a shot's first frame (measured twice), one object on white does not (the
// product reference has always been one).
//   1. Sonnet lists the room's main visible objects from the prompt it was generated from (cached per room).
//   2. fal-ai/sam-3/image finds each object in true-colour frames of the preview (the page keeps a few of them while
//      it renders the grey preview); the best match across frames is cut out (mask) and put on white.
// Runs only when the user has confirmed the paid final video: one chat call + one $0.005 call per object and frame.
import { existsSync, writeFileSync } from "node:fs";
import sharp from "sharp";
import { z } from "zod";
import { run, upload } from "./fal";
import { fetchAsset } from "./set";

const CHAT = "openrouter/router/openai/v1/chat/completions";
const SEGMENT = "fal-ai/sam-3/image";
const MODEL = process.env.PLACE_MODEL ?? "anthropic/claude-sonnet-5";
const MAX_EACH = 3; // pictures of one kind of object (three different paintings)
const MAX_REFS = 7; // the finish takes 8 reference images; the product's picture is the first
const SIDE = 512; // the pictures are written SIDE x SIDE
const MIN_PX = 100; // a match whose longer side is shorter than this in the frame is too blurry to help

/** The room's main objects, as a segmentation model would name them, most important first (at most 4). */
export async function roomObjects(roomPrompt: string): Promise<string[]> {
  const schema = { type: "object", additionalProperties: false, required: ["objects"], properties: { objects: { type: "array", items: { type: "string" } } } };
  const r = await run<{ choices?: { message?: { content?: string }; finish_reason?: string }[] }>("room_objects", CHAT, {
    model: MODEL, temperature: 0, max_tokens: 2000, reasoning: { max_tokens: 1024 },
    messages: [
      { role: "system", content: "List the main visible objects of a room from its description, the ones whose look matters in a picture: artworks, furniture, plants, lamps, rugs, windows. Not walls, floor or ceiling. Each 1 to 3 words, a concrete noun a segmentation model can find (\"painting\", \"wooden bench\", \"olive tree\"). At most 4, most distinctive first. Reply with JSON: {\"objects\": [...]}" },
      { role: "user", content: roomPrompt },
    ],
    response_format: { type: "json_schema", json_schema: { name: "objects", strict: true, schema } },
  });
  const text = r.data.choices?.[0]?.message?.content ?? "";
  const out = z.object({ objects: z.array(z.string()) }).parse(JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)));
  return [...new Set(out.objects.map((s) => s.trim().toLowerCase()).filter(Boolean))].slice(0, 4);
}

interface SamOut { masks: { url: string }[]; scores?: (number | null)[] | null; boxes?: (number[] | null)[] | null }
export interface ObjectRef { object: string; path: string; frame: string; score: number | null }

/** Find each object in the frames and cut the best match out onto white. Returns the pictures written. */
/** `names`: the objects the scene's segmentation found and checked (scenes/<name>/objects.json, local-gpu/); without
 *  them, Sonnet names them from the room's description. */
export async function objectRefs(i: { roomPrompt: string; frames: string[]; outBase: string; names?: string[] }): Promise<ObjectRef[]> {
  if (!i.frames.length) return [];
  const objects = i.names?.length ? [...new Set(i.names.map((n) => n.trim().toLowerCase()).filter(Boolean))].slice(0, 4) : await roomObjects(i.roomPrompt);
  const urls = await Promise.all(i.frames.map((f) => upload(f, "image/jpeg")));
  const refs: ObjectRef[] = [];
  type Found = { frame: string; mask: string; box: number[]; score: number; rank: number };
  for (const object of objects) {
    // Every confident match per frame. Several matches in ONE frame are surely different objects (three paintings
    // on the walls); the same painting in two frames cannot be told apart, so the pictures all come from one frame.
    let bestFrame: Found[] = [], bestSum = 0;
    for (let k = 0; k < i.frames.length; k++) {
      const r = await run<SamOut>("object_ref", SEGMENT, {
        image_url: urls[k], prompt: object, apply_mask: false, return_multiple_masks: true, max_masks: 3, include_scores: true, include_boxes: true, output_format: "png",
      });
      const found: Found[] = [];
      const fm = await sharp(i.frames[k]).metadata();
      r.data.masks.forEach((m, j) => {
        const box = r.data.boxes?.[j], score = r.data.scores?.[j] ?? 0;
        if (!box || score < 0.4) return;
        const [cx, cy, w, h] = box;
        if (Math.max(w * fm.width!, h * fm.height!) < MIN_PX) return; // too few pixels to show what it looks like
        // Prefer a confident, large, whole object: not one touching the frame's edge.
        const cut = cx - w / 2 < 0.01 || cx + w / 2 > 0.99 || cy - h / 2 < 0.01 || cy + h / 2 > 0.99;
        found.push({ frame: i.frames[k], mask: m.url, box, score, rank: score * Math.sqrt(w * h) * (cut ? 0.5 : 1) });
      });
      found.sort((a, b) => b.rank - a.rank);
      const sum = found.slice(0, MAX_EACH).reduce((a, f) => a + f.rank, 0);
      if (sum > bestSum) { bestSum = sum; bestFrame = found.slice(0, MAX_EACH); }
    }
    for (const [n, b] of bestFrame.entries()) {
    if (refs.length >= MAX_REFS) break;
    const slug = object.replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") + (n ? `-${n + 1}` : "");
    const path = `${i.outBase}.obj-${slug}.jpg`;
    if (!existsSync(path)) {
      const meta = await sharp(b.frame).metadata(), W = meta.width!, H = meta.height!;
      const [cx, cy, w, h] = b.box, m = 0.06;
      const left = Math.max(0, Math.floor((cx - w / 2 - m * w) * W)), top = Math.max(0, Math.floor((cy - h / 2 - m * h) * H));
      const width = Math.min(W - left, Math.ceil(w * (1 + 2 * m) * W)), height = Math.min(H - top, Math.ceil(h * (1 + 2 * m) * H));
      const region = { left, top, width, height };
      const rgb = await sharp(b.frame).extract(region).removeAlpha().toBuffer();
      const alpha = await sharp(await fetchAsset(b.mask, ".png")).resize(W, H, { fit: "fill" }).greyscale().extract(region).toBuffer();
      // The object on white, like the product picture: nothing of the room's viewpoint around it.
      const cutout = await sharp(rgb).joinChannel(alpha).png().toBuffer();
      // Square on white, like the product picture; the finish refuses pictures under 256x256 (fal: image_too_small).
      const fit = Math.round(SIDE * 0.88);
      const scaled = await sharp(cutout).resize(fit, fit, { fit: "inside", kernel: "lanczos3" }).flatten({ background: "#ffffff" }).toBuffer();
      writeFileSync(path, await sharp({ create: { width: SIDE, height: SIDE, channels: 3, background: "#ffffff" } })
        .composite([{ input: scaled, gravity: "centre" }]).jpeg({ quality: 92 }).toBuffer());
    }
    refs.push({ object, path, frame: b.frame, score: b.score });
    }
  }
  return refs;
}
