import { run } from "./fal.js";
import {
  EP,
  type SubjectInput, type SubjectOutput,
  type SubjectHunyuanInput, type SubjectHunyuanOutput,
  type SetPlateInput, type SetPlateOutput,
  type SetGeometryInput, type SetGeometryOutput,
  type FinishInput, type FinishOutput,
  type FinishFallbackInput, type FinishFallbackOutput,
  type SoundInput, type SoundOutput,
} from "./endpoints.js";

const R = (x: object) => x as Record<string, unknown>;
const dot = () => process.stdout.write(".");

// PREP (before the demo, cached)
export const subject = (i: SubjectInput) => run<SubjectOutput>("subject", EP.subject, R(i), dot);
export const subjectHunyuan = (i: SubjectHunyuanInput) =>
  run<SubjectHunyuanOutput>("subject", EP.subjectHunyuan, R(i), dot);
export const plate = (i: SetPlateInput) =>
  run<SetPlateOutput>("set_plate", EP.setPlate, R({ aspect_ratio: "16:9", ...i }), dot);
export const moge = (i: SetGeometryInput) => run<SetGeometryOutput>("set_geometry", EP.setGeometry, R(i), dot);

// FINISH (pre-baked for the demo; one call per ad, never per shot).
// 768P is the model's native size; 1080P only refines a 768P render. Pass 480P explicitly for cheap tests.
export const finish = (i: FinishInput) => run<FinishOutput>("finish", EP.finish, R({ resolution: "768P", ...i }), dot);
export const finishFallback = (i: FinishFallbackInput) =>
  run<FinishFallbackOutput>(
    "finish", EP.finishFallback,
    R({ resolution: "768P", aspect_ratio: "16:9", prompt_expansion_mode: "disabled", ...i }), dot,
  );
export const sound = (i: SoundInput) =>
  run<SoundOutput>("sound", EP.sound, R({ num_samples: 1, preserve_speech: false, negative_prompt: "speech, voice", ...i }), dot);
