# ZeroShot

One product photo + a written brief -> a multi-shot ad rendered from one metric 3D scene with exact camera paths.
Rules and endpoint table: `CLAUDE.md`. Settled design: `docs/ARCHITECTURE.md`. Who does what: `docs/HANDOFF.md`.

Everything lives in `backend/`; run all commands from there.

    cd backend
    npm i
    cp .env.example .env                              # add FAL_KEY (server side only)
    npm run stage -- moge "@inputs/moge-loft.json"    # stages: subject, plate, moge, finish, sound
    npm run stage -- set "@inputs/set-loft.json"      # MoGe mesh -> scenes/loft/{set.glb,shell.glb,scene.json,set.report.json}
    npm run web                                       # http://localhost:5173/?scene=loft  set vs photo overlay check
    # studio: shots, camera paths, export.  http://localhost:5173/studio.html?scene=loft&shots=test-orbit
    npm run export -- loft test-orbit                 # headless: renders/loft/test-orbit.mp4 + .json (exact cameras)
    npm run stage -- finishRender "@inputs/finish-test.json"   # upload the raw mp4, ONE finish call (paid)
    npm run stage -- finishShots "@inputs/finish-shots-test.json"  # one finish call PER SHOT, joined frame-exact,
                                                      # + sound + raw|finished proof (paid; ffmpeg via ffmpeg-static)
    npm run stage -- productRefs "@inputs/product-refs-cap.json"   # product GLB -> reference images on white
                                                      # + grey proxy GLB for the raw render (free, headless Chrome)
    npm run stage -- sceneBuild "@inputs/scene-capture-test.json"  # text prompt -> scenes/<name>/scene.ply, a Gaussian
                                                      # splat of a generated room (free for this input; docs/SCENE.md)
    # scene page: type a prompt, generate, orbit the splat.  http://localhost:5173/scene.html
    npm run ask -- "@inputs/agent/01-open-questions.md"        # ask the fal Agent; log in agent.jsonl
    npm run typecheck
    npm run fal-agent -- ask "question"               # ask fal Agent (free, generation blocked) -> docs/fal/consults/

fal docs mirror (offline, start at `docs/fal/README.md`) and fal MCP for Claude Code:

    claude mcp add --transport http --scope user fal https://mcp.fal.ai/mcp-relay   # then /mcp -> fal -> Authenticate

`fal-agent` needs a key with the AGENT (or full) preset in `.env`. It uses the Agent SDK alpha, installed as the
alias `fal-agent-sdk`, so `server/` keeps the stable `@fal-ai/client`.

Shot templates live in `inputs/shots/*.json` (intents only, no coordinates). `shared/compile.ts` turns them
into camera keyframes; the same function drives the preview, the path overlay and the export.

## Layout
    server/   fal calls (fal.ts), endpoint types, pipeline stages, set builder (set.ts), CLI
    web/      Vite + three.js: index.html = set check, studio.html = shots + export
    scenes/   built scenes, one folder each
    renders/  raw renders and their compiled shot lists
    shared/   scene.ts: types shared by server and web
    inputs/   JSON inputs for the CLI stages
    .cache/   response cache, one file per sha256(endpoint + canonical input); downloaded assets in .cache/assets

## How calls behave
- Same endpoint + same input -> served from `.cache`, no network, no charge.
- `DEMO=1` -> cache only; an uncached call throws instead of spending.
- Every paid call appends one row to `calls.jsonl` (ts, stage, endpoint, input, requestId, seconds, status).
  Cost comes from the fal dashboard by requestId.
- A run that dies after submit leaves `.cache/<key>.pending.json`; the next run resumes that job instead of paying twice.
