# ZeroShot frontend

The ZeroShot pages, served by Vite. The routes they call (`/api/...`, `/products`, `/renders`, `/vendor/draco`, the
scene folders) are the backend's own: `vite.config.ts` mounts the plugins of `backend/web/vite.config.ts` unchanged.
Types and camera maths shared with the backend are imported from `../backend/shared`.

    cd backend && npm install      # once: the routes and their dependencies
    cd ../frontend && npm install  # once
    npm run dev                    # http://localhost:5173/  (runs Vite from backend/, see vite.config.ts)

| Page | What it is |
|---|---|
| `index.html` | Home page; the hero is a live 3D stage (`hero.ts`, model in `assets/hero/`) |
| `scene.html` | Studio: room, product, shots, video, lights, furniture |
| `objects.html` | Movable objects of a room split into furniture |
| `studio.html` | Shot preview and mp4 export (also loaded in a hidden frame by the video step) |
| `check.html` | Set check: the set rendered from the photo camera over the photo (`?scene=loft`) |

- The pages and their modules started as copies of `backend/web/` (as of a13faa0), restyled: ZeroShot name and logo,
  light and dark mode (`theme.ts`), camera contours and speed-coloured camera paths in the Shots step.
- `assets/brand/`: the logo. `logo-light.png` / `logo-dark.png` are 256 px crops of the two source files next to them.
- `assets/video/billboard_demo.mp4`: the film on the home page.
