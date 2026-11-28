// server/objectsBuild.ts: split one scene into movable furniture, start to finish, in one go. The steps are the
// ones local-gpu/README.md lists (segment on the GPU, split, label, complete, place, retry, fill); this runs them in
// order for one scene and skips what is already done, so anyone can (re)build any scene's furniture from the scene
// page (web/objectsApi.ts) or the command line:
//   npm run stage -- objectsBuild '{"scene":"pano-living"}'
//
// Paid steps reuse what is stored when their input has not changed (labels/result.json, sam3d/*/response.json,
// fill/clean*.png), so rebuilding a scene whose results are committed costs nothing; a new scene pays about
// $0.30 to $0.70 (completion $0.02 per call, erase $0.04 per image, labels a fraction of a cent).
// Progress goes to scenes/<name>/objects/status.json, the full log to scenes/<name>/objects/build.log.
//
// Needs the Python environment of local-gpu/README.md (CUDA PyTorch, SAM 2, transformers): PYTHON_GPU in .env,
// or the README's default %USERPROFILE%\.venvs\coverage-gpu.
import "dotenv/config";
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { objectsComplete } from "./postprocess/objectsComplete.js";
import { objectsErase } from "./postprocess/objectsErase.js";
import { objectsLabel } from "./postprocess/objectsLabel.js";

export interface ObjectsBuildInput {
  scene: string;
  fresh?: boolean;   // segment again and make every paid call again, even when results are stored
  labels?: string;   // what to look for, "sofa. lamp. ..." (default: what the last segmentation used, else the script's list)
}

export function pythonGpu(): string {
  return process.env.PYTHON_GPU ?? join(homedir(), ".venvs", "coverage-gpu", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
}

interface Status { scene: string; state: "running" | "done" | "failed"; step: string; k: number; n: number; started: number; finished?: number; error?: string; objects?: number }

export async function objectsBuild(i: ObjectsBuildInput) {
  if (!/^[\w-]+$/.test(i.scene) || !existsSync(join("scenes", i.scene, "scene.json"))) throw new Error(`unknown scene "${i.scene}"`);
  if (!existsSync(join("scenes", i.scene, "scene.ply"))) throw new Error(`scenes/${i.scene}/scene.ply is missing: build the room first`);
  const py = pythonGpu();
  if (!existsSync(py)) throw new Error(`the furniture step needs the Python environment of local-gpu/README.md (not found: ${py}; set PYTHON_GPU in .env)`);
  const dir = join("scenes", i.scene, "objects"), log = join(dir, "build.log");
  mkdirSync(dir, { recursive: true });
  writeFileSync(log, "");
  const say = (line: string) => { appendFileSync(log, line.endsWith("\n") ? line : line + "\n"); console.log(line.trimEnd()); };
  const python = (script: string, ...args: string[]) => new Promise<void>((ok, fail) => {
    say(`$ python local-gpu/${script} ${args.join(" ")}`);
    const child = spawn(py, ["-u", join("local-gpu", script), ...args], { cwd: process.cwd(), windowsHide: true, env: { ...process.env, PYTHONIOENCODING: "utf-8" } });
    child.stdout.on("data", (d) => appendFileSync(log, d));
    child.stderr.on("data", (d) => appendFileSync(log, d));
    child.on("error", fail);
    child.on("exit", (code) => (code === 0 ? ok() : fail(new Error(`${script} stopped (exit ${code}); see ${log}`))));
  });

  // The labels the last segmentation looked for: a rebuild finds the same objects with the same ids.
  const detections = join(dir, "detections.json");
  const labels = i.labels ?? (existsSync(detections) ? (JSON.parse(readFileSync(detections, "utf8")).labels as string | undefined) : undefined);
  const segmented = existsSync(detections) && (existsSync(join(dir, "masks", "equirect.png")) || existsSync(join(dir, "masks", "00000.png")));

  const steps: [string, () => Promise<unknown>][] = [
    ["Finding the furniture (GPU)", () => (segmented && !i.fresh ? Promise.resolve(say("segmentation: masks already there")) : python("segment_objects.py", i.scene, ...(labels ? ["--labels", labels] : [])))],
    ["Splitting the room into pieces", () => python("split_splat.py", i.scene)],
    ["Checking what each piece is", async () => { await python("label_sheet.py", i.scene); say(JSON.stringify(await objectsLabel({ scene: i.scene, fresh: i.fresh }))); }],
    ["Completing each piece", async () => { await python("prepare_sam3d.py", i.scene); say(JSON.stringify(await objectsComplete({ scene: i.scene, fresh: i.fresh }))); await python("place_sam3d.py", i.scene); }],
    ["Completing what failed, zoomed in", async () => { await python("prepare_sam3d.py", i.scene, "--retry"); say(JSON.stringify(await objectsComplete({ scene: i.scene, fresh: i.fresh }))); await python("place_sam3d.py", i.scene); }],
    ["Filling the holes behind the pieces", async () => { await python("fill_background.py", "prepare", i.scene); say(JSON.stringify(await objectsErase({ scene: i.scene, fresh: i.fresh }))); await python("fill_background.py", "apply", i.scene); }],
  ];
  const status: Status = { scene: i.scene, state: "running", step: "", k: 0, n: steps.length, started: Date.now() };
  const write = () => writeFileSync(join(dir, "status.json"), JSON.stringify(status, null, 2));
  try {
    for (const [k, [name, run]] of steps.entries()) {
      Object.assign(status, { step: name, k: k + 1 });
      write();
      say(`\n== ${k + 1}/${steps.length} ${name}`);
      await run();
    }
    const doc = JSON.parse(readFileSync(join("scenes", i.scene, "objects.json"), "utf8")) as { objects: unknown[] };
    Object.assign(status, { state: "done", finished: Date.now(), objects: doc.objects.length });
    write();
    return status;
  } catch (e) {
    Object.assign(status, { state: "failed", finished: Date.now(), error: String((e as Error).message ?? e) });
    write();
    throw e;
  }
}
