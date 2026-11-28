import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { defineConfig, type Plugin } from "vite";

// POST /api/render?scene=loft&name=test-orbit&ext=mp4|json -> backend/renders/<scene>/<name>.<ext>
// (dev-only stand-in until the server owns exports; see ARCHITECTURE 1)
const saveRenders: Plugin = {
  name: "save-renders",
  configureServer(server) {
    server.middlewares.use("/api/render", (req, res) => {
      const q = new URL(req.url ?? "", "http://x").searchParams;
      const [scene, name, ext] = [q.get("scene") ?? "", q.get("name") ?? "", q.get("ext") ?? ""];
      const ok = req.method === "POST" && /^[\w-]+$/.test(scene) && /^[\w-]+$/.test(name) && (ext === "mp4" || ext === "json");
      if (!ok) { res.statusCode = 400; res.end("bad request"); return; }
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const dir = resolve(__dirname, "..", "renders", scene);
        mkdirSync(dir, { recursive: true });
        const body = Buffer.concat(chunks);
        writeFileSync(join(dir, `${name}.${ext}`), body);
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ path: `renders/${scene}/${name}.${ext}`, bytes: body.length }));
      });
    });
  },
};

// scenes/<name>/{scene.json,set.glb} are served at /<name>/... until the server hosts them.
export default defineConfig({ publicDir: "../scenes", server: { port: 5173, strictPort: true }, plugins: [saveRenders] });
