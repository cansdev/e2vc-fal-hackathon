# Handoff: Claude Code <-> fal Agent

## Use Claude Code for
- Writing and refactoring code, running npm/tsc, fixing errors.
- Single fal calls during development (via your scripts or the fal MCP), schema lookups, pricing lookups.
- Anything that needs your files or your machine.

- Text questions to fal Agent without leaving the repo: `npm run fal-agent -- ask "..."` (free, no
  generation; transcript in `docs/fal/consults/`). Paste the transcript into the chat if you want the
  chat agent to see it.

## Come back to the fal Agent chat when
1. You need eyes on a result: raw vs finished frames, did the camera path hold, did the product keep its
   identity, does the set have parallax. Paste the fal URLs; I build comparison sheets and check them.
2. You want to compare models (finish or sound shootout). I run them as a side-by-side batch.
3. A decision in ARCHITECTURE.md looks wrong, or you ask "is there a model on fal that...". I search the
   catalog and decide; then update ARCHITECTURE.md.
4. You're about to spend > $3 in one call (the hero finish). I'll confirm the price and run it, or approve your run.
5. You want test footage before your renderer works: I can stage a 3D scene and export an orbit clip.
6. Pitch material: diagrams, the final endpoint/cost table, side-by-side proof video.

## What to paste when you come back
- The fal output URLs (I can read fal-hosted files directly).
- The relevant `calls.jsonl` lines (I need endpoint, input, requestId, seconds for the table).
- One line on what you want judged.
I can't see your repo or Claude Code session; I only know what you paste.

## Open items right now
- Product photo + its real size: needed for the subject stage.
- SAM-3 output format (splat vs GLB): first call decides section 4.
- Raw-render path is the riskiest build item: start step 5 early.
