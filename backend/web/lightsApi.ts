// Routes for the lights of a scene (web/lighting.ts). Dev-only, like the other plugins in vite.config.ts.
//   POST /api/lights?scene=<name>                        the lights document -> scenes/<name>/lights.json
//   POST /api/lights/ref?scene=<name>&view=<v>&key=<k>   a relit picture of the room (PNG) -> scenes/<name>/lights/<v>.png
//                                                        `key` names the lighting it was rendered with (lights/refs.json)
// `sceneLights` is what the video routes (web/shotsApi.ts) ask: is the scene relit, how to say it, which picture shows it.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import type { Plugin } from "vite";
import { cleanLights, lightsActive, lightsKey, lightWords, type LightsDoc } from "../shared/lights";
import type { Vec3 } from "../shared/scene";

const json = (res: ServerResponse, code: number, body: unknown) => {
  res.statusCode = code;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(body));
};
const readBody = (req: IncomingMessage, max: number) => new Promise<Buffer>((ok, fail) => {
  const chunks: Buffer[] = [];
  let n = 0;
  req.on("data", (c: Buffer) => { n += c.length; if (n > max) { fail(new Error("too large")); req.destroy(); } else chunks.push(c); });
  req.on("end", () => ok(Buffer.concat(chunks)));
  req.on("error", fail);
});
const readJson = (f: string) => { try { return JSON.parse(readFileSync(f, "utf8")); } catch { return null; } };
const safe = (s: unknown): s is string => typeof s === "string" && /^[\w.-]+$/.test(s) && !s.includes("..");
const keyOf = (doc: LightsDoc) => createHash("sha256").update(lightsKey(doc)).digest("hex").slice(0, 16); // same as `sha` in web/lighting.ts

/** The lighting of a scene as the video steps need it. `active` false: the scene is as captured, nothing changes. */
export function sceneLights(ROOT: string, scene: string) {
  const raw = readJson(join(ROOT, "scenes", scene, "lights.json"));
  const doc = raw ? cleanLights(raw) : null;
  if (!lightsActive(doc)) return { active: false as const, doc: null, key: null, words: () => "", picture: () => null };
  const key = keyOf(doc), refs = (readJson(join(ROOT, "scenes", scene, "lights", "refs.json")) ?? {}) as Record<string, string>;
  return {
    active: true as const, doc, key,
    /** The lighting in words, for the finish prompt. */
    words: (product?: Vec3) => lightWords(doc, product),
    /** The relit picture of the room for one view ("front", "left", ..., "still"), if it shows THIS lighting. */
    picture: (view: string) => (refs[view] === key && existsSync(join(ROOT, "scenes", scene, "lights", `${view}.png`)) ? `scenes/${scene}/lights/${view}.png` : null),
  };
}

export function lightsApi(ROOT: string): Plugin {
  return {
    name: "lights-api",
    configureServer(server) {
      server.middlewares.use("/api/lights", async (req, res) => {
        const u = new URL(req.url ?? "", "http://x"), scene = u.searchParams.get("scene") ?? "";
        const dir = join(ROOT, "scenes", scene);
        if (req.method !== "POST" || !safe(scene) || !existsSync(join(dir, "scene.json"))) return json(res, 400, { error: "POST /api/lights?scene=<existing scene>" });
        try {
          if (u.pathname.replace(/\/+$/, "") === "/ref") {
            const view = u.searchParams.get("view") ?? "", key = u.searchParams.get("key") ?? "";
            if (!/^[a-z]{1,12}$/.test(view) || !/^[0-9a-f]{16}$/.test(key)) return json(res, 400, { error: "view and key are needed" });
            const png = await readBody(req, 30_000_000);
            if (png.length < 100 || png.readUInt32BE(0) !== 0x89504e47) return json(res, 400, { error: "the body must be a PNG" });
            mkdirSync(join(dir, "lights"), { recursive: true });
            writeFileSync(join(dir, "lights", `${view}.png`), png);
            const refs = (readJson(join(dir, "lights", "refs.json")) ?? {}) as Record<string, string>;
            refs[view] = key;
            writeFileSync(join(dir, "lights", "refs.json"), JSON.stringify(refs, null, 2));
            return json(res, 200, { ok: true, path: `scenes/${scene}/lights/${view}.png` });
          }
          const doc = cleanLights(JSON.parse((await readBody(req, 200_000)).toString("utf8")));
          writeFileSync(join(dir, "lights.json"), JSON.stringify(doc, null, 2));
          json(res, 200, { ok: true, active: lightsActive(doc) });
        } catch (e) { json(res, 400, { error: String((e as Error).message ?? e) }); }
      });
    },
  };
}
