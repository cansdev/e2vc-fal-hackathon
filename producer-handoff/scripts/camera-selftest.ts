// npx tsx scripts/camera-selftest.ts  -> prints PASS/FAIL lines, exits 1 on failure
import { readFileSync } from "node:fs";
import { CameraDoc, SceneFacts, compileIntent, frameAlign, sampleDoc, sampleShot, validateDoc, framingMetrics, toTake, resolveContinuity, totalDuration, lensToFovY, sampleAllFrames } from "../shared/camera";

const facts: SceneFacts = JSON.parse(readFileSync(new URL("../fixtures/scene-facts.loft.json", import.meta.url), "utf8"));
const doc: CameraDoc = { version: 1, aspect: 16 / 9, maxDuration: 15, shots: [], style: null, points: [] };
let fail = 0;
const check = (name: string, ok: boolean, extra = "") => { console.log(`${ok ? "PASS" : "FAIL"} ${name} ${extra}`); if (!ok) fail++; };

const mk = (id: string, intent: any, dur: number, transitionIn: "cut" | "continuous" = "cut") => {
  const duration = frameAlign(dur);
  doc.shots.push({ id, name: id, duration, transitionIn, intent, keys: compileIntent(intent, duration, facts, doc), locked: false, createdBy: "producer" });
};
mk("s1", { framing: "WS", angle: "eye", azimuthDeg: -15, lensMm: 35, move: "push_in", focus: { kind: "subject" } }, 5);
mk("s2", { framing: "CU", angle: "low", azimuthDeg: 20, lensMm: 85, move: "orbit_right", moveAmount: 20, focus: { kind: "subject_part", part: "top" } }, 5);
mk("s3", { framing: "MS", angle: "eye", azimuthDeg: 0, lensMm: 50, move: "static", focus: { kind: "subject" } }, 5);
resolveContinuity(doc);

check("total 15 s", Math.abs(totalDuration(doc) - 15) < 1e-9, totalDuration(doc).toFixed(3));
check("lens 50mm ~ 27 deg", Math.abs(lensToFovY(50) - 26.99) < 0.05);
const ms = framingMetrics(sampleShot(doc.shots[2], 0), facts, doc.aspect);
check("MS fill ~0.65", Math.abs(ms.heightFill - 0.65) < 0.12, ms.heightFill.toFixed(2));
check("MS not cut off", !Object.values(ms.cutOff).some(Boolean));
const a = sampleDoc(doc, 5 - 1e-6), b = sampleDoc(doc, 5);
check("hard cut at 5 s", a.shotIndex === 0 && b.shotIndex === 1);
const o0 = sampleShot(doc.shots[1], 0).position, o1 = sampleShot(doc.shots[1], 2.5).position, c = facts.subject.center;
const r0 = Math.hypot(o0[0] - c[0], o0[2] - c[2]), r1 = Math.hypot(o1[0] - c[0], o1[2] - c[2]);
check("orbit keeps radius", Math.abs(r0 - r1) < 0.05, `${r0.toFixed(3)} vs ${r1.toFixed(3)}`);
const issues = validateDoc(doc, facts);
check("no validation errors", !issues.some(i => i.severity === "error"), JSON.stringify(issues));
const bad = structuredClone(doc); bad.shots[0].keys[1].position = [6, 1, -5];
check("validator catches out-of-zone", validateDoc(bad, facts).some(i => i.code.startsWith("outside")));
const take = toTake(doc);
check("take has 2 cuts", take.filter((k: any) => k.cutFrom).length === 2, `${take.length} keys`);
check("take times increase", take.every((k: any, i: number) => i === 0 || k.time > take[i - 1].time));
check("360 frames", sampleAllFrames(doc).length === 360);
process.exit(fail ? 1 : 0);
