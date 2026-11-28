// server/plan.ts: one sentence from the user -> a shot plan in fixed words (shared/planVocab.ts).
// ONE chat call, no tools, no coordinates: the model only picks words; shared/plan.ts turns them into cameras.
// Goes through fal.ts like every other call, so it is logged in calls.jsonl and an identical request (same
// text, same scene, same current plan) is answered from the cache for free. That cache is the demo replay.
//
// Co-piloting: cameras the user placed by hand are sent as FIXED shots, described in words. The planner keeps
// their ids and never removes them; the page puts their positions back after the reply (web/shots.ts).
import { z } from "zod";
import { run } from "./fal";
import { ANGLES, DEFAULT_BRIEF, FOCUSES, FRAMINGS, HEIGHTS, JOINS, LENSES, MOVES, PLAN_LIMITS, type PlanBrief, type SceneSummary } from "../shared/planVocab";

const ENDPOINT = "openrouter/router/openai/v1/chat/completions";
const MODELS = (process.env.PLAN_MODELS ?? "anthropic/claude-sonnet-5,google/gemini-3.8-flash").split(",").map((s) => s.trim()).filter(Boolean);
const PLANNER_SHOTS = 4; // the planner's own shots; the user may add more by hand, up to PLAN_LIMITS.maxShots

/** A camera the user placed, as the planner is told about it. */
export interface FixedShot { id: string; where: string }
export interface PlanRequest { text: string; scene: SceneSummary; current?: PlanBrief | null; fixed?: FixedShot[] }
export interface PlanReply { brief: PlanBrief; model: string | null; seconds: number; cached: boolean; fallback: string | null; usage?: unknown }

const Shot = z.object({
  id: z.string().nullish(),
  framing: z.enum(FRAMINGS),
  angle: z.enum(ANGLES).catch("front"),
  height: z.enum(HEIGHTS).catch("eye"),
  focus: z.enum(FOCUSES).catch("center"),
  lens: z.enum(LENSES).catch("normal"),
  move: z.enum(MOVES).catch("static"),
  orbitDeg: z.number().nullish(),
  endFraming: z.enum(FRAMINGS).nullish().catch(null),
  durationS: z.number().catch(3),
  transitionIn: z.enum(JOINS).nullish().catch("cut"),
  travelS: z.number().nullish().catch(null),
  note: z.string().nullish(),
});
const Brief = z.object({ title: z.string().catch("Untitled"), mood: z.string().catch(""), shots: z.array(Shot).min(1), placement: z.string().nullish().catch(null) });

const nullable = (schema: Record<string, unknown>) => ({ anyOf: [schema, { type: "null" }] });
const SCHEMA = {
  type: "object", additionalProperties: false, required: ["title", "mood", "placement", "shots"],
  properties: {
    title: { type: "string" },
    placement: { anyOf: [{ type: "string" }, { type: "null" }], description: "Where the product should be in the room, if the message says so; otherwise null." },
    mood: { type: "string", description: "One line: light, pace and sound of the ad." },
    shots: {
      type: "array",
      items: {
        type: "object", additionalProperties: false,
        required: ["id", "framing", "angle", "height", "focus", "lens", "move", "orbitDeg", "endFraming", "durationS", "transitionIn", "travelS", "note"],
        properties: {
          id: { type: "string" },
          framing: { type: "string", enum: FRAMINGS }, angle: { type: "string", enum: ANGLES }, height: { type: "string", enum: HEIGHTS },
          focus: { type: "string", enum: FOCUSES }, lens: { type: "string", enum: LENSES }, move: { type: "string", enum: MOVES },
          orbitDeg: nullable({ type: "number" }), endFraming: nullable({ type: "string", enum: FRAMINGS }),
          durationS: { type: "number" }, transitionIn: { type: "string", enum: JOINS }, travelS: nullable({ type: "number" }), note: { type: "string" },
        },
      },
    },
  },
};

function system(s: SceneSummary) {
  const L = PLAN_LIMITS;
  return `You plan the camera coverage for a short product ad. You are given the brief and facts about a fixed 3D scene with ONE product standing on the floor. You only choose words from the lists below; software turns them into exact camera positions. Never write coordinates, distances or millimetres.

Each shot:
- id: keep the id of every shot you were given; for a new shot write "new".
- framing: wide (product small, room visible) | medium | close (product fills most of the frame) | detail (part of the product fills the frame)
- angle: where the camera stands relative to the product's front. front | front34L | front34R | sideL | sideR | back. L and R are the camera's own left and right.
- height: low (near the floor) | eye (a little above the product) | high (looking down on it)
- focus: center | top | base (the part of the product the camera aims at)
- lens: wide (deep, room feels big) | normal | tele (flat, background compressed and soft)
- move: static | orbit | dolly_in | dolly_out | crane_up | crane_down | to_next (the camera glides from this shot's position to where the next shot starts: no cut, one continuous move; not for the last shot)
- orbitDeg: only for orbit, otherwise null. 10 to 90. Positive = the camera travels to its own right, negative = to its left.
- endFraming: only for dolly_in / dolly_out, the framing the move ends on, otherwise null.
- durationS: ${L.minShotS} to ${L.maxShotS} seconds.
- transitionIn: how this shot is reached from the one before. cut = a hard cut. move = no cut: the camera travels from where the previous shot ended to where this one starts. The first shot is always cut.
- travelS: only when transitionIn is move: ${L.travelS[0]} to ${L.travelS[1]} seconds for the travel, otherwise null.
- note: one short line saying what the shot is for.

Rules:
- 1 to ${PLANNER_SHOTS} shots of your own, ${L.maxTotalS} seconds in total at most including travels. Shots marked FIXED do not count toward your ${PLANNER_SHOTS}.
- Do what the brief asks. If it names how the ad should start or end, the first or last shot does exactly that. If it asks for one continuous camera, join the shots with move.
- Prefer cut unless the brief asks for a continuous or flowing camera. At most 3 shots in a row joined by move.
- Change framing or angle between neighbouring shots; two near-identical shots in a row read as a mistake.
- A move needs time: no orbit over 30 degrees in under 3 seconds.
- Words about the camera map to moves: closing in, pushing in, getting closer = dolly_in; pulling back, getting further back, revealing = dolly_out; circling, going around = orbit; rising = crane_up; a continuous camera from one view to the next = to_next. A fixed camera can move too: its move starts where it stands.
- Plan inside what this scene can show (below). A word outside it is pulled back to the nearest possible view, so choosing it wastes the shot.
- FIXED shots are cameras the user placed by hand. Keep every one of them, with its id; their position never changes (their angle and height are ignored). If the message names a fixed shot, or describes the whole sequence, you may reorder fixed shots and change their framing, lens, move, duration and join to fit it; otherwise leave their words as they are. Add shots of your own for whatever the fixed ones cannot cover. Decide quickly.
- When you are given the current plan, change only what the new message asks for and return the whole plan again.
- placement: if the message says where the product should be in the room ("hang it on the bulletin board", "put it on the desk"), copy that instruction as one short sentence; software moves the product there before the cameras are solved. Otherwise null. Never put it in a shot's note.

This scene:
- kind: ${s.kind}. ${s.note}
- product: ${s.product.name}, ${s.product.sizeM.join(" x ")} m (width x height x depth)
- angles the scene can show: ${s.reachableAngles.join(", ") || "only the one view the room allows; use front"}
- heights it can show: ${s.reachableHeights.join(", ") || "eye"}
- widest possible orbit: about ${s.maxOrbitDeg} degrees

Reply with one JSON object only: {"title": string, "mood": string, "placement": string | null, "shots": [ ... ]}.`;
}

function parse(content: unknown, known: Set<string>): PlanBrief {
  const text = typeof content === "string" ? content : Array.isArray(content) ? content.map((p) => (p as { text?: string }).text ?? "").join("") : "";
  const a = text.indexOf("{"), b = text.lastIndexOf("}");
  if (a < 0 || b <= a) throw new Error("the planner did not return JSON");
  const out = Brief.parse(JSON.parse(text.slice(a, b + 1)));
  // Ids: a known id is kept (that is how a shot keeps its identity across edits); anything else gets a new one.
  const used = new Set<string>();
  let n = 1;
  const fresh = () => { while (known.has(`s${n}`) || used.has(`s${n}`)) n++; return `s${n}`; };
  return {
    title: out.title, mood: out.mood, placement: out.placement?.trim() || null,
    shots: out.shots.slice(0, PLAN_LIMITS.maxShots).map((s, i) => {
      const id = s.id && known.has(s.id) && !used.has(s.id) ? s.id : fresh();
      used.add(id);
      const move = i > 0 && s.transitionIn === "move";
      return {
        id, framing: s.framing, angle: s.angle, height: s.height, focus: s.focus, lens: s.lens, move: s.move,
        orbitDeg: s.move === "orbit" ? (s.orbitDeg ?? 30) : null, endFraming: s.move === "dolly_in" || s.move === "dolly_out" ? (s.endFraming ?? null) : null,
        durationS: s.durationS, transitionIn: move ? "move" : "cut", travelS: move ? (s.travelS ?? PLAN_LIMITS.travelDefaultS) : null, note: s.note ?? "",
      };
    }),
  };
}

export async function planBrief(req: PlanRequest): Promise<PlanReply> {
  const fixed = req.fixed ?? [];
  const fixedText = fixed.length ? `\n\nFIXED shots (placed by the user):\n${fixed.map((f) => `- ${f.id}: ${f.where}`).join("\n")}` : "";
  // The current plan without positions: the planner works in words only.
  const current = req.current?.shots.length ? { ...req.current, shots: req.current.shots.map(({ place: _p, ...s }) => s) } : null;
  const user = current
    ? `Current plan:\n${JSON.stringify(current)}${fixedText}\n\nChange it like this: ${req.text}`
    : `Brief: ${req.text}${fixedText}`;
  const known = new Set([...(current?.shots.map((s) => s.id) ?? []), ...fixed.map((f) => f.id)]);
  const errors: string[] = [];
  for (const model of MODELS) {
    // First with a strict schema; if the model or the router refuses that, once more with the prompt alone.
    for (const strict of [true, false]) {
      const input: Record<string, unknown> = {
        // The models think before answering, and that thinking counts against max_tokens. Cap it, and leave room
        // for the whole plan: with 2000 tokens in all, a hard request was cut off mid-way through `shots`.
        model, temperature: 0, max_tokens: 6000, reasoning: { max_tokens: 1024 },
        messages: [{ role: "system", content: system(req.scene) }, { role: "user", content: user }],
        ...(strict ? { response_format: { type: "json_schema", json_schema: { name: "shot_plan", strict: true, schema: SCHEMA } } } : {}),
      };
      try {
        const r = await run<{ choices?: { message?: { content?: unknown }; finish_reason?: string }[]; usage?: unknown; error?: { message?: string } }>("plan", ENDPOINT, input);
        if (r.data.error) throw new Error(r.data.error.message ?? "the router returned an error");
        if (r.data.choices?.[0]?.finish_reason === "length") throw new Error("the reply was cut off before the plan was complete (token limit)");
        return { brief: parse(r.data.choices?.[0]?.message?.content, known), model, seconds: r.seconds, cached: r.cached, fallback: null, usage: r.data.usage };
      } catch (e) {
        errors.push(`${model}${strict ? "" : " (no schema)"}: ${String((e as Error).message ?? e).slice(0, 300)}`);
      }
    }
  }
  // The page must never be left empty-handed on stage: a fixed three-shot plan, clearly labelled as such.
  return { brief: DEFAULT_BRIEF, model: null, seconds: 0, cached: false, fallback: errors.join(" | ") };
}
