// Producer tool definitions. Same definitions are used two ways:
//  1) native OpenAI-style `tools` on the fal OpenRouter chat endpoint (if verified in Build step P1)
//  2) fallback JSON envelope: the model replies {"thought": "...", "calls": [{"name": ..., "args": {...}}]}
// The server validates every call, executes it against the CameraDoc, and returns results.

import type { Angle, Framing, Move, ShotIntent, StyleGuide, Transition, Easing } from "./camera";

export const FRAMINGS: Framing[] = ["EWS", "WS", "MS", "MCU", "CU", "ECU"];
export const ANGLES: Angle[] = ["eye", "low", "high", "overhead", "ground"];
export const MOVES: Move[] = ["static", "push_in", "pull_out", "orbit_left", "orbit_right", "crane_up", "crane_down", "truck_left", "truck_right", "pedestal_up", "pedestal_down", "dolly_zoom"];

const intentSchema = {
  type: "object",
  properties: {
    framing: { type: "string", enum: FRAMINGS },
    angle: { type: "string", enum: ANGLES },
    azimuthDeg: { type: "number", description: "0 = subject front, positive swings camera to subject's left. Must respect safeZone." },
    lensMm: { type: "number", minimum: 14, maximum: 200 },
    move: { type: "string", enum: MOVES },
    moveAmount: { type: "number", description: "orbit degrees, crane/pedestal metres, push factor (>1), truck fraction of distance" },
    focus: {
      type: "object",
      description: "{kind:'subject'} | {kind:'subject_part',part} | {kind:'point',pointId} (pointId from a Director click)",
      properties: {
        kind: { type: "string", enum: ["subject", "subject_part", "point"] },
        part: { type: "string", enum: ["top", "bottom", "left", "right", "front", "back"] },
        pointId: { type: "string" },
      },
      required: ["kind"],
    },
    dutchDeg: { type: "number" },
    easing: { type: "string", enum: ["linear", "ease-in", "ease-out", "ease-in-out"] },
  },
  required: ["framing", "angle", "azimuthDeg", "lensMm", "move", "focus"],
};

const fn = (name: string, description: string, properties: object, required: string[] = []) =>
  ({ type: "function" as const, function: { name, description, parameters: { type: "object", properties, required } } });

export const PRODUCER_TOOLS = [
  fn("get_state", "Current camera doc: shots (id, name, duration, intent, locked, transition), total duration, style guide, clicked points, validation issues.", {}),
  fn("get_scene_facts", "Read-only scene facts: subject name, centre, real size in metres, front direction, floor height, photo camera, safe zone, light direction.", {}),
  fn("set_style", "Create or replace the style guide from the brief. Call once per brief before adding shots; later calls revise it.", {
    style: { type: "object", description: "StyleGuide: logline, mood[], pacing, avgShotSeconds, lensRangeMm[2], movePalette[], palette[] hex, references[], endOn, finishPromptHints" },
  }, ["style"]),
  fn("add_shot", "Insert a shot. Code compiles the intent into exact keyframes and validates it.", {
    name: { type: "string" }, intent: intentSchema, duration: { type: "number", description: "seconds; snapped to 1/24" },
    transitionIn: { type: "string", enum: ["cut", "continuous"] },
    index: { type: "integer", description: "insert position; default end" }, notes: { type: "string", description: "one-line producer reason" },
  }, ["name", "intent", "duration"]),
  fn("edit_shot", "Patch an unlocked shot's intent (partial fields) and/or name/notes. Recompiles keys.", {
    shotId: { type: "string" }, intent: { type: "object", description: "partial ShotIntent" }, name: { type: "string" }, notes: { type: "string" },
  }, ["shotId"]),
  fn("nudge_camera", "Small relative adjustment to an unlocked shot's start, end or both poses. Use after a preview to fix framing.", {
    shotId: { type: "string" }, which: { type: "string", enum: ["start", "end", "both"] },
    orbitDeg: { type: "number" }, dollyM: { type: "number", description: "+ moves toward target" },
    pedestalM: { type: "number" }, truckM: { type: "number" }, tiltDeg: { type: "number" }, panDeg: { type: "number" },
    fovDelta: { type: "number" }, rollDeg: { type: "number" },
  }, ["shotId", "which"]),
  fn("retime_shot", "Change a shot's duration (keys scale proportionally). Locked shots may be retimed only if the Director asked.", {
    shotId: { type: "string" }, duration: { type: "number" },
  }, ["shotId", "duration"]),
  fn("set_transition", "Set how a shot begins: cut, or continuous (starts exactly at the previous shot's end pose).", {
    shotId: { type: "string" }, transitionIn: { type: "string", enum: ["cut", "continuous"] },
  }, ["shotId", "transitionIn"]),
  fn("set_easing", "Set the easing of an unlocked shot's move.", { shotId: { type: "string" }, easing: { type: "string", enum: ["linear", "ease-in", "ease-out", "ease-in-out"] } }, ["shotId", "easing"]),
  fn("reorder_shots", "Reorder all shots. Must list every shot id once.", { order: { type: "array", items: { type: "string" } } }, ["order"]),
  fn("delete_shot", "Delete an unlocked shot.", { shotId: { type: "string" } }, ["shotId"]),
  fn("render_preview", "Render preview frames of a shot in Spark and return them as images with framing metrics (fill, cut-off edges, centre offset). Use to check your own work.", {
    shotId: { type: "string" }, at: { type: "array", items: { type: "number" }, description: "fractions 0..1 of the shot, max 3; default [0,0.5,1]" },
  }, ["shotId"]),
  fn("render_contact_sheet", "One image with the first, middle and last frame of every shot, labelled. Use for whole-cut review and continuity.", {}),
  fn("check_coverage", "Report coverage against the style guide: hero/establishing, detail, end-on shot present, framing variety, pacing vs avgShotSeconds, total vs max duration, axis jumps between consecutive cuts.", {}),
  fn("ask_director", "Ask the Director one short question when the brief is genuinely ambiguous. Ends the turn.", {
    question: { type: "string" }, options: { type: "array", items: { type: "string" } },
  }, ["question"]),
  fn("finish_turn", "End the turn with a short summary of what changed and why (shown to the Director).", { summary: { type: "string" } }, ["summary"]),
];

export type ToolName =
  | "get_state" | "get_scene_facts" | "set_style" | "add_shot" | "edit_shot" | "nudge_camera" | "retime_shot"
  | "set_transition" | "set_easing" | "reorder_shots" | "delete_shot" | "render_preview" | "render_contact_sheet"
  | "check_coverage" | "ask_director" | "finish_turn";

export interface ToolArgs {
  set_style: { style: StyleGuide };
  add_shot: { name: string; intent: ShotIntent; duration: number; transitionIn?: Transition; index?: number; notes?: string };
  edit_shot: { shotId: string; intent?: Partial<ShotIntent>; name?: string; notes?: string };
  nudge_camera: { shotId: string; which: "start" | "end" | "both"; orbitDeg?: number; dollyM?: number; pedestalM?: number; truckM?: number; tiltDeg?: number; panDeg?: number; fovDelta?: number; rollDeg?: number };
  retime_shot: { shotId: string; duration: number };
  set_transition: { shotId: string; transitionIn: Transition };
  set_easing: { shotId: string; easing: Easing };
  reorder_shots: { order: string[] };
  delete_shot: { shotId: string };
  render_preview: { shotId: string; at?: number[] };
  ask_director: { question: string; options?: string[] };
  finish_turn: { summary: string };
}

/** Tool results always use this shape so the model gets facts, not prose. */
export interface ToolResult {
  ok: boolean;
  error?: string;                // e.g. "shot s3 is locked by the Director"
  issues?: { shotId: string; severity: string; code: string; message: string }[];
  data?: unknown;
  images?: string[];             // data URLs or fal URLs, appended as image parts
}

/** Everything the Director can send. Browser -> server. */
export type DirectorEvent =
  | { type: "message"; text: string; imageUrls?: string[] }        // prompt, optional style references
  | { type: "click"; pointId: string; position: [number, number, number]; normal: [number, number, number];
      surface: "subject" | "floor" | "wall" | "set" | "sky"; label?: string;
      screenshotUrl: string;                                         // viewport with a marker on the hit
      activeShotId?: string; text?: string }                          // e.g. "make this the end frame"
  | { type: "frustum_drag"; shotId: string; which: "start" | "end"; position: [number, number, number]; target: [number, number, number]; fovY: number }
  | { type: "timeline_edit"; op: "retime" | "reorder" | "transition" | "delete"; payload: unknown };
// frustum_drag and timeline_edit are applied by code immediately (Director wins), the shot is locked,
// and the Producer is told on its next turn as a diff. They do not start a Producer turn by themselves.
