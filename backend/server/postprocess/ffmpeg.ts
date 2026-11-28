// server/postprocess/ffmpeg.ts: local video work for the finish stage (split, trim, join, measure). No fal calls here.
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";

let bin: string | undefined;
/** FFMPEG_PATH, then `ffmpeg` on PATH, then the ffmpeg-static dev dependency. */
export function ffmpegPath(): string {
  if (bin) return bin;
  for (const c of [process.env.FFMPEG_PATH, "ffmpeg"]) {
    if (c && spawnSync(c, ["-version"], { stdio: "ignore" }).status === 0) return (bin = c);
  }
  try {
    const p = createRequire(import.meta.url)("ffmpeg-static") as string | null;
    if (p && existsSync(p)) return (bin = p);
  } catch { /* not installed */ }
  throw new Error("ffmpeg not found: put it on PATH, set FFMPEG_PATH, or run `npm i -D ffmpeg-static`");
}

function exec(args: string[], wantStdout: boolean): Promise<{ code: number; stdout: Buffer; stderr: string }> {
  return new Promise((resolve, reject) => {
    const p = spawn(ffmpegPath(), args, { stdio: ["ignore", wantStdout ? "pipe" : "ignore", "pipe"] });
    const out: Buffer[] = [];
    let err = "";
    p.stdout?.on("data", (d: Buffer) => out.push(d));
    p.stderr!.on("data", (d: Buffer) => { err = (err + d.toString()).slice(-20_000); });
    p.on("error", reject);
    p.on("close", (code) => resolve({ code: code ?? 1, stdout: Buffer.concat(out), stderr: err }));
  });
}

/** Run ffmpeg (overwrites outputs). Throws with ffmpeg's own message on failure. */
export async function ffmpeg(args: string[]): Promise<void> {
  const r = await exec(["-hide_banner", "-loglevel", "error", "-y", ...args], false);
  if (r.code !== 0) throw new Error(`ffmpeg failed (${r.code}): ${r.stderr.trim()}\nargs: ${args.join(" ")}`);
}

export interface VideoInfo {
  width: number;
  height: number;
  fps: number;
  hasAudio: boolean;
  frames: number;        // decoded frame count (exact, not from the container header)
  diffs: number[];       // diffs[k] = mean absolute luma change from frame k-1 to k (0..255); diffs[0] = 0
}

const PW = 64, PH = 36;

/** Decode the whole video once at thumbnail size: exact frame count plus a per-frame change curve. */
export async function probe(file: string): Promise<VideoInfo> {
  const head = (await exec(["-hide_banner", "-i", file], false)).stderr;
  const v = /Stream #.*Video:.*?(\d{2,5})x(\d{2,5}).*?([\d.]+) fps/.exec(head);
  if (!v) throw new Error(`no video stream in ${file}`);
  const r = await exec(
    ["-hide_banner", "-loglevel", "error", "-i", file, "-map", "0:v:0", "-vf", `scale=${PW}:${PH},format=gray`,
      "-fps_mode", "passthrough", "-f", "rawvideo", "pipe:1"],
    true,
  );
  if (r.code !== 0) throw new Error(`ffmpeg could not decode ${file}: ${r.stderr.trim()}`);
  const size = PW * PH;
  const frames = Math.floor(r.stdout.length / size);
  const diffs = new Array<number>(frames).fill(0);
  for (let k = 1; k < frames; k++) {
    let sum = 0;
    const a = (k - 1) * size, b = k * size;
    for (let p = 0; p < size; p++) sum += Math.abs(r.stdout[b + p] - r.stdout[a + p]);
    diffs[k] = sum / size;
  }
  return { width: +v[1], height: +v[2], fps: +v[3], hasAudio: /Stream #.*Audio:/.test(head), frames, diffs };
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[s.length >> 1] : 0;
};

export interface CutHit { frame: number; diff: number; timesMedian: number }

/** The strongest frame-to-frame change within +-window frames of where a cut is expected.
 *  `frame` is the first frame of the new shot. */
export function cutNear(diffs: number[], expected: number, window: number): CutHit {
  let best = Math.max(1, expected - window);
  for (let k = best; k <= Math.min(diffs.length - 1, expected + window); k++) if (diffs[k] > diffs[best]) best = k;
  const med = median(diffs.slice(1));
  return { frame: best, diff: +diffs[best].toFixed(2), timesMedian: +(diffs[best] / Math.max(med, 1e-6)).toFixed(1) };
}

/** Every frame that looks like a hard cut: far above its neighbours and above an absolute floor. */
export function findCuts(diffs: number[], floor = 6, ratio = 5): number[] {
  const hits: number[] = [];
  for (let k = 1; k < diffs.length; k++) {
    const near = diffs.slice(Math.max(1, k - 8), k).concat(diffs.slice(k + 1, k + 9));
    if (diffs[k] > floor && diffs[k] > ratio * Math.max(median(near), 0.2)) hits.push(k);
  }
  return hits;
}

/** A font for burned-in labels, or undefined (labels are then skipped). Escaped for use inside a filtergraph. */
export function labelFont(): string | undefined {
  const f = [
    process.env.LABEL_FONT,
    "C:/Windows/Fonts/arial.ttf",
    "/System/Library/Fonts/Supplemental/Arial.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
  ].find((p) => p && existsSync(p));
  return f ? `'${f.replace(/\\/g, "/").replace(/:/g, "\\:")}'` : undefined;
}
