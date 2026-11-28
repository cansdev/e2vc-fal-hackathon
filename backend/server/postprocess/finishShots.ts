// server/postprocess/finishShots.ts: finish a raw render ONE TAKE PER CALL and join the results locally, so every cut
// (a take is a shot, or a run of shots joined by camera moves: a shot whose transitionIn is "move" joins the take before)
// lands on the same frame as in the raw render (ARCHITECTURE 13: a single call for the whole clip lands
// cuts 8 to 14 frames late). Then sound, a raw | finished proof video and a measured cut report.
//
// Usage: npm run stage -- finishShots "@inputs/finish-shots-test.json"
// Re-runs are free: clips are split once (same bytes -> same upload URL -> cached fal response).
import { ApiError } from "@fal-ai/client";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Brief, ShotList } from "../../shared/scene.js";
import type { FinishInput } from "../endpoints.js";
import { upload } from "../fal.js";
import { cutNear, ffmpeg, findCuts, labelFont, probe } from "./ffmpeg.js";
import { finishRender, sound } from "../pipeline.js";

export interface FinishShotsInput {
  render: string;                    // renders/<scene>/<name>.json from the exporter; the mp4 sits beside it
  video?: string;                    // raw mp4, if it is not <render>.mp4
  reference_image_urls?: string[];   // identical for every shot; URLs or local image paths (uploaded)
  prompt?: string;                   // identical for every shot; what the proxies represent, no camera words
  resolution?: FinishInput["resolution"]; // default 480P (dev). 768P is the model's native size
  padToS?: number;                   // hold the last frame so every clip is at least this long, trim afterwards.
                                     // Left unset, padding to 5 s is used only if fal rejects a short clip.
  sound?: false | { text_prompt?: string; seed?: number }; // default: the brief's mood line
  // Consistency across shots: finish the hero shot first, then give one of its frames to every other shot as
  // an extra reference (fal Agent's order: product, hero frame, plate). Pick a frame whose viewpoint differs
  // from the other shots' opening frames, or the model may treat it as a keyframe and ignore the camera.
  chain?: {
    hero: string;                    // shot id
    frame?: number;                  // frame inside the hero shot, default its middle
    crop?: [number, number, number, number]; // x, y, w, h as fractions of the frame; default the whole frame
    at?: number;                     // index among the references; default 1 if there are 2+ references, else 0
  };
  tag?: string;                      // appended to the output names, so experiments do not overwrite each other
  // scenes/<name>/objects.json: the objects found in the scene (local-gpu/). Their labels and sizes are added to
  // the prompt as a closed list, so the finish model knows what each grey proxy is, even a thin or rough one,
  // and every shot gets the same furniture.
  objects?: string;
}

const COUNT = ["no", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];
/** "The furniture in the room, shown as grey proxies: one sofa about 2.9 m long, two potted plants 0.9 to 1.6 m tall. ..." */
export function objectInventory(file: string): string {
  const doc = JSON.parse(readFileSync(file, "utf8")) as { objects: { label: string; fixed?: boolean; bbox: { min: number[]; max: number[] }; completed?: { bbox: { min: number[]; max: number[] } } }[] };
  const groups = new Map<string, { tall: boolean; size: number }[]>();
  for (const o of doc.objects) {
    if (o.fixed) continue; // a radiator is part of the room, not furniture
    const b = (o.completed ?? o).bbox, w = Math.max(b.max[0] - b.min[0], b.max[2] - b.min[2]), h = b.max[1] - b.min[1];
    if (!groups.has(o.label)) groups.set(o.label, []);
    groups.get(o.label)!.push({ tall: h >= w, size: Math.max(w, h) });
  }
  const m = (x: number) => x.toFixed(1).replace(/\.0$/, "");
  const parts = [...groups].map(([label, g]) => {
    const lo = Math.min(...g.map((x) => x.size)), hi = Math.max(...g.map((x) => x.size));
    const dim = g.filter((x) => x.tall).length * 2 >= g.length ? "tall" : "long";
    const size = m(lo) === m(hi) ? `about ${m(hi)} m ${dim}` : `${m(lo)} to ${m(hi)} m ${dim}`;
    return `${COUNT[g.length] ?? g.length} ${label}${g.length > 1 ? "s" : ""} ${size}`;
  });
  if (!parts.length) return "";
  return `The furniture in the room, shown as grey proxies: ${parts.join(", ")}. Nothing else stands in the room.`;
}

const RATE = { "480P": 0.05, "768P": 0.08, "1080P": 0.16 } as const; // $/s, CLAUDE.md endpoint table
const MIN_BILLED_S = 5;
const SOUND_RATE = 0.01;                                            // $/s per sample
const pad2 = (n: number) => String(n).padStart(2, "0");
const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const rejected = (e: unknown): e is ApiError<unknown> => e instanceof ApiError && (e.status === 400 || e.status === 422);

async function download(url: string, file: string) {
  if (existsSync(file)) return;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`download failed ${res.status}: ${url}`);
  writeFileSync(file, Buffer.from(await res.arrayBuffer()));
}

export async function finishShots(i: FinishShotsInput) {
  const meta = JSON.parse(readFileSync(i.render, "utf8")) as { shotList: ShotList; brief?: Brief };
  const raw = i.video ?? i.render.replace(/\.json$/, ".mp4");
  const { fps } = meta.shotList;
  const resolution = i.resolution ?? "480P";
  const name = basename(i.render, ".json");
  const outDir = join(dirname(i.render), "finish");
  const work = join(outDir, `${name}_${resolution}_shots`);
  mkdirSync(work, { recursive: true });
  const tag = i.tag ? `-${i.tag}` : "";
  // One prompt for every shot: what the proxies are, plus the object list when the scene has one.
  const prompt = [i.prompt, i.objects ? objectInventory(i.objects) : ""].filter(Boolean).join(" ") || undefined;
  if (prompt && prompt.length > 2000) throw new Error(`the finish prompt is ${prompt.length} characters; the limit is 2000`);
  // References may be local files (e.g. product renders): uploaded once, cached by content.
  const MIME: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp" };
  const baseRefs = i.reference_image_urls && await Promise.all(i.reference_image_urls.map((u) =>
    /^https?:\/\//.test(u) ? u : upload(u, MIME[u.split(".").pop()!.toLowerCase()] ?? "application/octet-stream")));
  const out = (suffix: string) => join(outDir, `${name}_${resolution}_shots${tag}${suffix}`);

  // Local files are rebuilt only when what they were made from changes. This matters for money: a re-encoded
  // clip with different bytes would upload to a new URL and miss the fal response cache.
  const manifestPath = join(work, "manifest.json");
  const manifest: Record<string, string> = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, "utf8")) : {};
  const make = async (file: string, key: unknown, build: () => Promise<void>) => {
    const k = sha(JSON.stringify(key));
    if (existsSync(file) && manifest[basename(file)] === k) return;
    await build();
    manifest[basename(file)] = k;
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  };

  // 1. Exact frame ranges from the shot list.
  const frame = (s: number) => {
    const f = Math.round(s * fps);
    if (Math.abs(f - s * fps) > 1e-4) throw new Error(`shot time ${s} s is not on a frame boundary at ${fps} fps`);
    return f;
  };
  const all = meta.shotList.shots.map((s, k) => ({ k, id: s.id, start: frame(s.startS), end: frame(s.endS), join: s.transitionIn === "move" }));
  all.forEach((s, k) => {
    if (s.start !== (k ? all[k - 1].end : 0) || s.end <= s.start) throw new Error(`shot ${s.id}: frames ${s.start}-${s.end} are not contiguous`);
  });
  // One finish call per TAKE. Only cuts split the video; a camera move into a shot keeps it in the same call.
  const shots: { k: number; id: string; start: number; end: number }[] = [];
  for (const s of all) {
    const last = shots[shots.length - 1];
    if (s.join && last) { last.end = s.end; if (!s.id.endsWith("-in")) last.id += `+${s.id}`; }
    else shots.push({ k: shots.length, id: s.id, start: s.start, end: s.end });
  }
  const total = shots[shots.length - 1].end;
  const rawInfo = await probe(raw);
  if (rawInfo.frames !== total) throw new Error(`${raw} has ${rawInfo.frames} frames, the shot list says ${total}`);
  const rawHash = sha(readFileSync(raw));
  const cuts = shots.slice(1).map((s) => s.start);

  // 2. Split frame-accurately (decode + re-encode; a stream copy can only cut on keyframes).
  const split = async (s: (typeof shots)[number], padFrames: number) => {
    const n = s.end - s.start;
    const sent = Math.max(n, padFrames);
    const file = join(work, `${pad2(s.k)}-${s.id}.raw${sent > n ? `.pad${sent}` : ""}.mp4`);
    await make(file, { rawHash, start: s.start, end: s.end, sent, v: 1 }, async () => {
      const vf = [`trim=start_frame=${s.start}:end_frame=${s.end}`, "setpts=PTS-STARTPTS"];
      if (sent > n) vf.push(`tpad=stop_mode=clone:stop=${sent - n}`); // held last frame
      await ffmpeg(["-i", raw, "-an", "-vf", vf.join(","), "-r", String(fps), "-c:v", "libx264", "-preset", "slow",
        "-crf", "12", "-movflags", "+faststart", "-fflags", "+bitexact", "-flags:v", "+bitexact", file]);
      const got = (await probe(file)).frames;
      if (got !== sent) throw new Error(`${file}: split gave ${got} frames, wanted ${sent}`);
    });
    return { file, sent };
  };

  // 3. One finish call per shot, identical references and prompt.
  let padFrames = i.padToS ? Math.round(i.padToS * fps) : 0;
  const notes: string[] = [];
  const finishOne = async (s: (typeof shots)[number], refs = baseRefs) => {
    const call = async (pad: number) => {
      const clip = await split(s, pad);
      const billedS = Math.max(MIN_BILLED_S, clip.sent / fps);
      if (billedS * RATE[resolution] > 3) throw new Error(`shot ${s.id}: one call would cost about $${(billedS * RATE[resolution]).toFixed(2)} (> $3). Ask first.`);
      const r = await finishRender({ video: clip.file, reference_image_urls: refs, prompt, resolution });
      return { clip, r, billedS };
    };
    let res;
    try {
      res = await call(padFrames);
    } catch (e) {
      const short = (s.end - s.start) / fps < MIN_BILLED_S;
      if (!rejected(e) || padFrames || !short) {
        // fal's reason in words ("Image dimensions are too small..."), not a nested [Object] in the log.
        const why = (e as { body?: { detail?: { msg?: string; loc?: unknown[] }[] } }).body?.detail;
        if (Array.isArray(why)) throw new Error(`shot ${s.id}: fal refused it: ${why.map((d) => `${d.msg} (${(d.loc ?? []).join(".")})`).join("; ")}`);
        throw e;
      }
      notes.push(`shot ${s.id} (${((s.end - s.start) / fps).toFixed(2)} s) was rejected unpadded: ${e.status} ${JSON.stringify(e.body)}. Padding short clips to ${MIN_BILLED_S} s with held frames.`);
      padFrames = MIN_BILLED_S * fps;
      res = await call(padFrames);
    }
    const file = join(work, `${pad2(s.k)}-${s.id}.finish.${res.r.requestId.slice(0, 8)}.mp4`);
    await download(res.r.data.video.url, file);
    return { ...s, ...res, file, info: await probe(file), refs: refs ?? [] };
  };

  // One shot goes first, alone; then the rest together.
  // Chained: the hero shot, whose frame becomes a reference for the others.
  // Otherwise: the shortest shot, as the test of whether fal takes a clip this short.
  const order = [...shots].sort((a, b) => (a.end - a.start) - (b.end - b.start));
  let restRefs = baseRefs;
  let chain: { hero: string; frame: number; file: string; url: string } | undefined;
  if (i.chain) {
    const k = order.findIndex((s) => s.id === i.chain!.hero);
    if (k < 0) throw new Error(`chain.hero "${i.chain.hero}" is not a shot id (${shots.map((s) => s.id).join(", ")})`);
    order.unshift(...order.splice(k, 1));
  }
  const first = await finishOne(order[0]);
  if (i.chain) {
    const n = first.end - first.start;
    const f = i.chain.frame ?? n >> 1;
    if (f < 0 || f >= Math.min(n, first.info.frames)) throw new Error(`chain.frame ${f} is outside the hero shot (0-${n - 1})`);
    const crop = i.chain.crop;
    const file = join(work, `hero.${first.r.requestId.slice(0, 8)}.f${f}${crop ? `.c${crop.join("_")}` : ""}.png`);
    await make(file, { req: first.r.requestId, f, crop, v: 1 }, () =>
      ffmpeg(["-i", first.file, "-vf",
        `select='eq(n,${f})'` + (crop ? `,crop=iw*${crop[2]}:ih*${crop[3]}:iw*${crop[0]}:ih*${crop[1]}` : ""),
        "-frames:v", "1", "-update", "1", file]));
    const url = await upload(file, "image/png");
    const refs = [...(baseRefs ?? [])];
    refs.splice(i.chain.at ?? (refs.length > 1 ? 1 : 0), 0, url);
    if (refs.length > 8) throw new Error("more than 8 reference images with the hero frame added");
    restRefs = refs;
    chain = { hero: first.id, frame: f, file, url };
  }
  const rest = await Promise.all(order.slice(1).map((s) => finishOne(s, restRefs)));
  const done = [first, ...rest].sort((a, b) => a.k - b.k);

  // 4. Trim every result to its exact frame count and join. One encode, straight from the fal outputs.
  const W = done[0].info.width, H = done[0].info.height;
  const joined = join(work, `joined${tag}.mp4`);
  const graph = done.map((d, k) => {
    const n = d.end - d.start;
    const avail = Math.floor((d.info.frames * fps) / d.info.fps + 1e-6);
    const chain = [`fps=${fps}`, `trim=end_frame=${n}`, "setpts=PTS-STARTPTS", `scale=${W}:${H}:flags=lanczos`, "setsar=1"];
    if (avail < n) {
      chain.push(`tpad=stop_mode=clone:stop=${n - avail}`);
      notes.push(`shot ${d.id}: fal returned ${d.info.frames} frames at ${d.info.fps} fps, ${n} needed; the last frame is held for ${n - avail} frames.`);
    }
    if (d.info.frames !== d.clip.sent || d.info.fps !== fps) {
      notes.push(`shot ${d.id}: sent ${d.clip.sent} frames at ${fps} fps, got ${d.info.frames} at ${d.info.fps} fps.`);
    }
    return `[${k}:v]${chain.join(",")}[v${k}]`;
  });
  graph.push(`${done.map((_, k) => `[v${k}]`).join("")}concat=n=${done.length}:v=1:a=0[v]`);
  await make(joined, { parts: done.map((d) => [d.r.requestId, d.start, d.end, d.clip.sent]), W, H, v: 1 }, async () => {
    await ffmpeg([...done.flatMap((d) => ["-i", d.file]), "-filter_complex", graph.join(";"), "-map", "[v]", "-an",
      "-r", String(fps), "-c:v", "libx264", "-preset", "slow", "-crf", "14", "-pix_fmt", "yuv420p",
      ...(cuts.length ? ["-force_key_frames", cuts.map((c) => (c / fps).toFixed(6)).join(",")] : []),
      "-movflags", "+faststart", "-fflags", "+bitexact", "-flags:v", "+bitexact", joined]);
  });
  const joinedInfo = await probe(joined);
  if (joinedInfo.frames !== total) throw new Error(`joined video has ${joinedInfo.frames} frames, wanted ${total}`);

  // 5. Sound on the joined clip, duration = clip length. Only the AUDIO is taken from the sound model's file;
  //    the picture stays our own frames, so the sound stage cannot move a cut.
  const final = out(".mp4");
  let soundCall: { requestId: string; seconds: number; cached: boolean; url: string } | undefined;
  if (i.sound !== false) {
    const s = await sound({
      video_url: await upload(joined, "video/mp4"),
      duration: total / fps,
      text_prompt: i.sound?.text_prompt ?? meta.brief?.mood,
      seed: i.sound?.seed,
    });
    const url = s.data.video[0].url;
    const sFile = join(work, `sound.${s.requestId.slice(0, 8)}.mp4`);
    await download(url, sFile);
    if (!(await probe(sFile)).hasAudio) throw new Error(`the sound stage returned a file without audio: ${url}`);
    await ffmpeg(["-i", joined, "-i", sFile, "-map", "0:v:0", "-map", "1:a:0", "-c", "copy", "-t", (total / fps).toFixed(6), "-movflags", "+faststart", final]);
    soundCall = { requestId: s.requestId, seconds: s.seconds, cached: s.cached, url };
  } else {
    await ffmpeg(["-i", joined, "-c", "copy", "-movflags", "+faststart", final]);
  }
  const finalInfo = await probe(final);
  if (finalInfo.frames !== total) throw new Error(`${final} has ${finalInfo.frames} frames, wanted ${total}`);

  // 6. Proof: raw on the left, finished on the right, frame numbers burned in; plus a still sheet of each cut.
  const font = labelFont();
  const label = (t: string) =>
    font ? `,drawtext=fontfile=${font}:text='${t}  frame %{frame_num}':x=12:y=12:fontsize=22:fontcolor=white:box=1:boxcolor=black@0.6:boxborderw=6` : "";
  const proof = out("_proof.mp4");
  await ffmpeg(["-i", raw, "-i", final, "-filter_complex",
    `[0:v]scale=-2:${H}:flags=lanczos,setsar=1,format=yuv420p${label("RAW")}[l];` +
    `[1:v]setsar=1,format=yuv420p${label("FINISHED")}[r];[l][r]hstack=inputs=2[v]`,
    "-map", "[v]", "-map", "1:a?", "-r", String(fps), "-c:v", "libx264", "-preset", "slow", "-crf", "16", "-pix_fmt", "yuv420p",
    "-c:a", "copy", "-movflags", "+faststart", proof]);

  let cutSheet: string | undefined;
  if (cuts.length) {
    cutSheet = out("_cuts.png");
    const sel = cuts.flatMap((c) => [c - 1, c]).map((n) => `eq(n,${n})`).join("+");
    const row = (src: number, t: string) =>
      `[${src}:v]select='${sel}',scale=416:234:force_original_aspect_ratio=decrease,pad=416:234:(ow-iw)/2:(oh-ih)/2,setsar=1,format=rgb24` +
      `${font ? `,drawtext=fontfile=${font}:text='${t}':x=8:y=8:fontsize=16:fontcolor=white:box=1:boxcolor=black@0.6:boxborderw=4` : ""}` +
      `,tile=${cuts.length * 2}x1[r${src}]`;
    await ffmpeg(["-i", raw, "-i", final, "-filter_complex", `${row(0, "RAW")};${row(1, "FINISHED")};[r0][r1]vstack[v]`,
      "-map", "[v]", "-frames:v", "1", "-update", "1", cutSheet]);
  }

  // 7. Measured report: where each cut actually is, in both videos.
  const window = Math.max(2, Math.min(24, ...shots.map((s) => (s.end - s.start) >> 1)));
  const cutReport = cuts.map((c) => {
    const r = cutNear(rawInfo.diffs, c, window), f = cutNear(finalInfo.diffs, c, window);
    return { expectedFrame: c, rawFrame: r.frame, finishedFrame: f.frame, offsetFrames: f.frame - r.frame, rawStrength: r, finishedStrength: f };
  });
  const extraCuts = findCuts(finalInfo.diffs).filter((k) => !cuts.includes(k));
  if (extraCuts.length) notes.push(`the finished video has cut-like jumps the raw render does not have, at frames ${extraCuts.join(", ")}.`);

  const report = {
    raw, final, proof, cutSheet, work, prompt,
    fps, frames: total, seconds: total / fps, size: `${W}x${H}`, resolution,
    shots: done.map((d) => ({
      id: d.id, frames: [d.start, d.end], sentFrames: d.clip.sent, padded: d.clip.sent > d.end - d.start,
      returned: { frames: d.info.frames, fps: d.info.fps, size: `${d.info.width}x${d.info.height}` },
      requestId: d.r.requestId, seconds: +d.r.seconds.toFixed(1), cached: d.r.cached, url: d.r.data.video.url,
      references: d.refs,
      estCostUsd: +(d.billedS * RATE[resolution]).toFixed(3),
    })),
    sound: soundCall && { ...soundCall, seconds: +soundCall.seconds.toFixed(1), estCostUsd: +((total / fps) * SOUND_RATE).toFixed(3) },
    chain,
    cuts: cutReport,
    cutsExact: cutReport.every((c) => c.offsetFrames === 0 && c.finishedFrame === c.expectedFrame),
    // Estimate from the public price table (min 5 s billed per finish call); the fal dashboard has the real numbers.
    estCostUsd: +(done.reduce((a, d) => a + d.billedS * RATE[resolution], 0) + (soundCall ? (total / fps) * SOUND_RATE : 0)).toFixed(3),
    notes,
  };
  writeFileSync(out(".json"), JSON.stringify(report, null, 2));
  return report;
}
