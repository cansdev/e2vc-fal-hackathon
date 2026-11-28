# Coverage

One product photo + a written brief -> a multi-shot ad rendered from one metric 3D scene with exact camera paths.
Rules and endpoint table: `CLAUDE.md`. Settled design: `docs/ARCHITECTURE.md`. Who does what: `docs/HANDOFF.md`.

Everything lives in `backend/`; run all commands from there.

    cd backend
    npm i
    cp .env.example .env                              # add FAL_KEY (server side only)
    npm run stage -- moge "@inputs/moge-loft.json"    # stages: subject, plate, moge, finish, sound
    npm run stage -- set "@inputs/set-loft.json"      # MoGe mesh -> scenes/loft/{set.glb,scene.json,set.report.json}
    npm run web                                       # http://localhost:5173/?scene=loft  set vs photo overlay check
    npm run typecheck

## Layout
    server/   fal calls (fal.ts), endpoint types, pipeline stages, set builder (set.ts), CLI
    web/      Vite + three.js viewer (set check only so far)
    scenes/   built scenes, one folder each
    shared/   scene.ts: types shared by server and web
    inputs/   JSON inputs for the CLI stages
    .cache/   response cache, one file per sha256(endpoint + canonical input); downloaded assets in .cache/assets

## How calls behave
- Same endpoint + same input -> served from `.cache`, no network, no charge.
- `DEMO=1` -> cache only; an uncached call throws instead of spending.
- Every paid call appends one row to `calls.jsonl` (ts, stage, endpoint, input, requestId, seconds, status).
  Cost comes from the fal dashboard by requestId.
- A run that dies after submit leaves `.cache/<key>.pending.json`; the next run resumes that job instead of paying twice.
