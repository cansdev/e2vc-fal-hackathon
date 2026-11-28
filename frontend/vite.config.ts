// Dev server for the ZeroShot pages in this folder.
// The routes they call (/api/..., /products, /renders, the scene folders at /<scene>/...) are the backend's own,
// unchanged: the plugins of backend/web/vite.config.ts are mounted here as they are. Their fal calls resolve .env,
// .cache and calls.jsonl from the working directory, so Vite runs with backend/ as its working directory:
// `npm run dev` here starts it that way, with this file passed as --config (which also keeps Vite's restarts here).
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin, type UserConfig } from "vite";
import backend from "../backend/web/vite.config";

const HERE = dirname(fileURLToPath(import.meta.url));
const BACKEND = resolve(HERE, "../backend");

if (resolve(process.cwd()) !== BACKEND)
  throw new Error(`Start the dev server with \`npm run dev\` in frontend/: it must run from ${BACKEND}, not ${process.cwd()}`);

export default defineConfig({
  root: HERE,
  publicDir: resolve(BACKEND, "scenes"),
  server: { port: 5173, strictPort: true },
  plugins: ((backend as UserConfig).plugins ?? []) as Plugin[],
});
