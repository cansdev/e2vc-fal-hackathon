import { defineConfig } from "vite";

// scenes/<name>/{scene.json,set.glb} are served at /<name>/... until the server hosts them.
export default defineConfig({ publicDir: "../scenes", server: { port: 5173, strictPort: true } });
