import { run, upload } from "./fal.js";
import {
  EP,
  type SubjectInput, type SubjectOutput,
  type SubjectHunyuanInput, type SubjectHunyuanOutput,
  type SubjectRodinInput, type SubjectRodinOutput,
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
export const subjectRodin = (i: SubjectRodinInput) =>
  run<SubjectRodinOutput>("subject", EP.subjectRodin, R({ geometry_file_format: "glb", material: "PBR", tier: "Gen-2.5-High", ...i }), dot);
export const plate = (i: SetPlateInput) =>
  run<SetPlateOutput>("set_plate", EP.setPlate, R({ aspect_ratio: "16:9", ...i }), dot);
export const moge = (i: SetGeometryInput) => run<SetGeometryOutput>("set_geometry", EP.setGeometry, R(i), dot);

// FINISH (pre-baked for the demo; one call per ad, never per shot).
// 768P is the model's native size; 1080P only refines a 768P render. Pass 480P explicitly for cheap tests.
export const finish = (i: FinishInput) => run<FinishOutput>("finish", EP.finish, R({ resolution: "768P", ...i }), dot);
/** Finish a local raw render: uploads the mp4 (once per file), then makes the single finish call. */
export const finishRender = async ({ video, ...rest }: { video: string } & Omit<FinishInput, "video_url">) =>
  finish({ ...rest, video_url: await upload(video, "video/mp4") });
export const finishFallback =(i: FinishFallbackInput) =>
  run<FinishFallbackOutput>(
    "finish", EP.finishFallback,
    R({ resolution: "768P", aspect_ratio: "16:9", prompt_expansion_mode: "disabled", ...i }), dot,
  );
export const sound = (i: SoundInput) =>
  run<SoundOutput>("sound", EP.sound, R({ num_samples: 1, preserve_speech: false, negative_prompt: "speech, voice", ...i }), dot);
