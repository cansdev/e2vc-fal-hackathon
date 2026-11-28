// server/director/intents.ts: written brief -> Brief (shot INTENTS, closed vocabulary, no coordinates).
// ARCHITECTURE 6: the LLM never outputs coordinates; shared/compile.ts turns intents into cameras.
// openrouter/router has no JSON mode, so JSON is enforced by prompt + zod validation + one retry.
import { z } from "zod";
import { run } from "../fal.js";
import { EP, type DirectorInput, type DirectorOutput } from "../endpoints.js";
import type { Brief } from "../../shared/scene.js";

const Intent = z.object({
  id: z.string().regex(/^[a-z0-9_-]{1,24}$/),
  framing: z.enum(["wide", "medium", "close", "detail"]),
  anchor: z.enum(["front", "front34L", "front34R", "side", "top", "hero_low"]),
  move: z.enum(["static", "orbit", "dolly_in", "dolly_out", "crane_up", "crane_down", "bullet_time", "push_through"]),
  durationS: z.number().min(1.5).max(15),
  transitionIn: z.enum(["cut", "move"]),
  orbitDeg: z.number().min(-90).max(90).optional(),
  note: z.string().max(200).optional(),
});
export const BriefSchema = z.object({
  text: z.string().min(1).max(2000),
  mood: z.string().min(1).max(400),
  shots: z.array(Intent).min(1).max(8),
}).refine((b) => b.shots.reduce((a, s) => a + s.durationS, 0) <= 15.0001, "total duration must be <= 15 s");

const SYSTEM = `You are a commercial director planning camera coverage of ONE product placed in a real room.
You do NOT output coordinates. You pick from a closed vocabulary; a compiler turns it into exact cameras.
Return ONLY one JSON object, no prose, no code fences:
{"text": string (the brief, one or two sentences),
 "mood": string (one line: light, atmosphere and sound, e.g. "warm afternoon loft, soft room tone, a gentle whoosh on each cut"),
 "shots": [{"id": string (lowercase, a-z 0-9 _ -),
            "framing": "wide"|"medium"|"close"|"detail",
            "anchor": "front"|"front34L"|"front34R"|"side"|"top"|"hero_low",
            "move": "static"|"orbit"|"dolly_in"|"dolly_out"|"crane_up"|"crane_down"|"bullet_time"|"push_through",
            "durationS": number (>= 1.5),
            "transitionIn": "cut",
            "orbitDeg": number (only for orbit/bullet_time, -60..60),
            "note": string (optional, one short line)}]}
Rules: 2 to 5 shots; durations sum to at most 12 s; every transitionIn is "cut"; open wide, end on a hero frame
(hero_low or a close front). Keep the camera on the photographed side: avoid "side" and "top" unless the brief asks.`;

const MODEL = "google/gemini-3.8-flash"; // ARCHITECTURE 11: the director default

function parse(text: string): Brief {
  const json = text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1);
  const b = BriefSchema.parse(JSON.parse(json));
  // the compiler clamps too; normalise here so the saved template is what renders
  return { ...b, shots: b.shots.map((s, k) => ({ ...s, transitionIn: k === 0 ? "cut" : s.transitionIn })) } as Brief;
}

/** One LLM call (cached by input); on invalid JSON one retry with a different temperature (a new cache key). */
export async function directIntents(i: { brief: string; product?: string; room?: string; model?: string }): Promise<Brief & { requestIds: string[] }> {
  const prompt = [i.product && `Product: ${i.product}`, i.room && `Room: ${i.room}`, `Brief: ${i.brief}`].filter(Boolean).join("\n");
  const requestIds: string[] = [];
  let lastError: unknown;
  for (const temperature of [0.4, 0.2]) {
    // reasoning: openrouter/router rejects gemini-3.8-flash with reasoning=false (422 "Reasoning is mandatory",
    // request 01a221ef, 28 Nov). Reasoning tokens count against max_tokens, hence the headroom.
    const input: DirectorInput = { model: i.model ?? MODEL, system_prompt: SYSTEM, prompt, temperature, max_tokens: 6000, reasoning: true };
    const { data, requestId } = await run<DirectorOutput>("director", EP.director, input as unknown as Record<string, unknown>);
    requestIds.push(requestId);
    if (data.error) { lastError = new Error(`director model error: ${data.error}`); continue; }
    try { return { ...parse(data.output), requestIds }; } catch (e) { lastError = e; }
  }
  throw new Error(`the director did not return a valid shot list after 2 tries: ${lastError}`);
}
