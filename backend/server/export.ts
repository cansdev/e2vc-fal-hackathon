// server/export.ts: render a shot template to renders/<scene>/<shots>.mp4 without touching the browser.
// Usage: npm run export -- <scene> <shots> [photo|grey]      (needs `npm run web` running)
// Drives the studio page in headless Chrome; the page encodes every frame and POSTs the mp4 back.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [scene = "loft", shots = "test-orbit", look = "photo"] = process.argv.slice(2); // look: photo | grey
const chrome = process.env.CHROME_PATH ?? "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const name = look === "grey" ? `${shots}-grey` : shots;
const out = join("renders", scene, `${name}.mp4`);
const port = process.env.STUDIO_PORT ?? "5173"; // override when 5173 is taken by another dev server
const url = `http://localhost:${port}/studio.html?scene=${scene}&shots=${shots}&look=${look}&export=1`;

if (!existsSync(chrome)) throw new Error(`Chrome not found at ${chrome}; set CHROME_PATH`);
if (!(await fetch(url).then((r) => r.ok, () => false))) throw new Error("studio is not reachable: start it with `npm run web`");
rmSync(out, { force: true });
rmSync(join("renders", scene, `${name}.json`), { force: true });

const profile = mkdtempSync(join(tmpdir(), "coverage-chrome-"));
const proc = spawn(chrome, ["--headless=new", "--disable-gpu", "--enable-unsafe-swiftshader", "--window-size=1304,860", `--user-data-dir=${profile}`, url], { stdio: "ignore" });
const t0 = Date.now();
try {
  while (!existsSync(out)) {
    if (Date.now() - t0 > 10 * 60_000) throw new Error("export timed out after 10 minutes");
    if (proc.exitCode !== null) throw new Error(`Chrome exited early with code ${proc.exitCode}`);
    await new Promise((r) => setTimeout(r, 1000));
  }
  await new Promise((r) => setTimeout(r, 1000)); // let the write finish
  console.log(`${out}  ${(statSync(out).size / 1e6).toFixed(2)} MB  in ${((Date.now() - t0) / 1000).toFixed(0)} s`);
} finally {
  proc.kill();
  setTimeout(() => rmSync(profile, { recursive: true, force: true }), 500);
}
