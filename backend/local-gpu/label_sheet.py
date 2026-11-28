"""A numbered contact sheet of every object of a scene, for a vision model to name (`objectsLabel` stage).

The detector's labels are guesses: a sideboard came out as "table", a radiator as "sideboard". Each crop shows
one object in its surroundings, outlined in magenta, with its number in the corner.

Writes scenes/<name>/objects/labels/sheet.png and input.json (number -> object id and the detector's label).
Usage (from backend/):  <venv>/python local-gpu/label_sheet.py gen-living
CPU only. No fal call.
"""
import argparse
import json
import math
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFont
from scipy import ndimage

CELL, COLS = 320, 5


def font(size: int):
    for name in ("arialbd.ttf", "arial.ttf", "DejaVuSans-Bold.ttf"):
        try:
            return ImageFont.truetype(name, size)
        except OSError:
            pass
    return ImageFont.load_default()


def crop_cell(img: np.ndarray, mask: np.ndarray, n: int) -> Image.Image:
    ys, xs = np.nonzero(mask)
    x0, x1, y0, y1 = xs.min(), xs.max() + 1, ys.min(), ys.max() + 1
    m = max(40, int(0.35 * max(x1 - x0, y1 - y0)))                     # show some of the surroundings
    x0, y0, x1, y1 = max(0, x0 - m), max(0, y0 - m), min(img.shape[1], x1 + m), min(img.shape[0], y1 + m)
    out = img[y0:y1, x0:x1].copy()
    k = mask[y0:y1, x0:x1]
    t = max(1, round(max(out.shape[:2]) / 160))                        # outline thickness scales with the crop
    edge = ndimage.binary_dilation(k, iterations=t) & ~ndimage.binary_erosion(k, iterations=t)
    out[edge] = (255, 0, 255)
    im = Image.fromarray(out)
    im.thumbnail((CELL, CELL), Image.LANCZOS)
    cell = Image.new("RGB", (CELL, CELL), (255, 255, 255))
    cell.paste(im, ((CELL - im.width) // 2, (CELL - im.height) // 2))
    d = ImageDraw.Draw(cell)
    d.rectangle([0, 0, 52, 40], fill=(0, 0, 0))
    d.text((8, 3), str(n), fill=(255, 255, 255), font=font(30))
    return cell


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("scene")
    a = ap.parse_args()
    scene = Path("scenes") / a.scene
    obj_dir = scene / "objects"
    det = json.load(open(obj_dir / "detections.json"))
    doc = json.load(open(scene / "objects.json"))
    by_name = {o["name"]: o for o in det["objects"]}
    out = obj_dir / "labels"
    out.mkdir(parents=True, exist_ok=True)

    pano = det.get("kind") == "panorama"
    if pano:
        from segment_objects import cut_view, view_rotation

        panorama = np.asarray(Image.open(scene / det["panorama"]).convert("RGB"))
        eq = np.asarray(Image.open(obj_dir / det["mask"]))
        views = {v["view"]: v for v in det["views"]}
        cache: dict = {}

        def source(o):
            v = views[o["view"]]
            if v["view"] not in cache:
                Rv, size = view_rotation(v["yawDeg"], v["pitchDeg"]), v["size"]
                t = math.tan(math.radians(v["fovDeg"]) / 2)
                g = ((np.arange(size) + 0.5) / size - 0.5) * 2 * t
                d = np.stack(np.broadcast_arrays(g[None, :], -g[:, None], -1.0), axis=-1) @ Rv.T
                lon, lat = np.arctan2(d[..., 0], -d[..., 2]), np.arcsin(d[..., 1] / np.linalg.norm(d, axis=-1))
                ids = eq[np.clip(((0.5 - lat / math.pi) * eq.shape[0]).astype(np.int64), 0, eq.shape[0] - 1),
                         np.clip(((lon / (2 * math.pi) + 0.5) * eq.shape[1]).astype(np.int64), 0, eq.shape[1] - 1)]
                cache[v["view"]] = (cut_view(panorama, Rv, size, v["fovDeg"]), ids)
            return cache[v["view"]]
    else:
        w, h = det["stillSize"]
        still = np.asarray(Image.open(scene / "capture" / "still.png").convert("RGB").resize((w, h)))
        ids0 = np.asarray(Image.open(obj_dir / "masks" / "00000.png").resize((w, h), Image.NEAREST))
        source = lambda o: (still, ids0)

    cells, items = [], []
    for o in doc["objects"]:
        d = by_name.get(o["id"])
        if d is None:
            continue
        img, ids = source(d)
        mask = ids == d["id"]
        if mask.sum() < 20:
            continue
        n = len(items) + 1
        cells.append(crop_cell(img, mask, n))
        items.append({"n": n, "id": o["id"], "label": o["label"]})
    cols = min(COLS, len(cells))
    rows = math.ceil(len(cells) / cols)
    sheet = Image.new("RGB", (cols * CELL, rows * CELL), (255, 255, 255))
    for k, c in enumerate(cells):
        sheet.paste(c, ((k % cols) * CELL, (k // cols) * CELL))
    sheet.save(out / "sheet.png")
    json.dump({"scene": a.scene, "sheet": (out / "sheet.png").as_posix(), "items": items}, open(out / "input.json", "w"), indent=2)
    print(f"wrote {out}/sheet.png: {len(items)} objects, {sheet.width}x{sheet.height}")


if __name__ == "__main__":
    main()
