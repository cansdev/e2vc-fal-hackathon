"""Inputs for completing the segmented objects with fal-ai/sam-3/3d-objects (the paid call itself is the
`objectsComplete` stage, so it goes through server/fal.ts like every other fal call).

First pass, one call per image that shows objects:
  sweep scene:     the still, with every object's mask.
  panorama scene:  each flat view (cut from the panorama) in which objects were seen best, with their masks.
Second pass (--retry), after place_sam3d.py: every object that still has no completed version (rejected by the
fit check, or too small in its image) gets a call of its own on a crop zoomed onto it. Image, mask and point
map are cropped together, so the camera frame, and with it the placement, stays that of the full image.

Writes scenes/<name>/objects/sam3d/:
  <key>.png             the image of a panorama view (a sweep scene uses the still's URL)
  <key>_mask_<id>.png   one mask per object (white = object). Shrunk a little so wall pixels do not leak in,
                        unless that would eat a thin object (a lamp pole).
  <key>_pointmap.npy    float32 H x W x 3: metric XYZ of every pixel in that image's camera frame,
                        PyTorch3D axes (x LEFT, y UP, z forward). Taken from the scene splat.
  retry-<id>_*          the zoomed crop of a retry call
  input.json            the calls: image, camera, masks, point map

Usage (from backend/):  <venv>/python local-gpu/prepare_sam3d.py gen-living [--retry]
CPU only. No fal call.
"""
import argparse
import json
import math
from pathlib import Path

import numpy as np
from PIL import Image
from scipy import ndimage

from split_splat import read_ply, still_camera


def pointmap(pos, cam_pos, Rc, fxn, fyn, w, h):
    """Nearest scene point under every pixel of a pinhole camera (Rc: camera-to-world, looks down -Z, Y up).
    Returned in PyTorch3D camera axes. Measured: sent with OpenCV axes (x right, y down) the objects come back
    at the right place and size but turned 180 degrees about the view axis."""
    c = (pos - cam_pos) @ Rc
    d = -c[:, 2]
    ok = d > 0.05
    u = 0.5 + fxn * c[:, 0] / np.where(ok, d, 1)
    v = 0.5 - fyn * c[:, 1] / np.where(ok, d, 1)
    ok &= (u >= 0) & (u < 1) & (v >= 0) & (v < 1)
    idx = np.nonzero(ok)[0]
    idx = idx[np.argsort(-d[idx], kind="stable")]              # far first, so the nearest point is written last
    xyz = np.stack([-c[idx, 0], c[idx, 1], d[idx]], axis=1).astype(np.float32)
    # The splat can be sparser than the image (plain walls are merged into large Gaussians): sample it on a
    # coarser grid until most cells hold a point, then enlarge. Empty cells take the nearest filled one.
    for step in (1, 2, 3, 4, 6):
        gw, gh = max(1, w // step), max(1, h // step)
        pm = np.full((gh, gw, 3), np.nan, dtype=np.float32)
        pm[np.minimum((v[idx] * gh).astype(np.int64), gh - 1), np.minimum((u[idx] * gw).astype(np.int64), gw - 1)] = xyz
        hole = np.isnan(pm[..., 0])
        if hole.mean() < 0.15:
            break
    _, (iy, ix) = ndimage.distance_transform_edt(hole, return_indices=True)
    pm = pm[iy, ix]
    pm = pm[np.minimum(np.arange(h) * gh // h, gh - 1)][:, np.minimum(np.arange(w) * gw // w, gw - 1)]
    return np.ascontiguousarray(pm), float(hole.mean())


def shrink(m: np.ndarray, px: int) -> np.ndarray:
    """Shrink a mask, but not a thin object: if shrinking removes more than 30% of it, keep it whole."""
    if not px:
        return m
    e = ndimage.binary_erosion(m, iterations=px)
    return e if e.sum() >= 0.7 * m.sum() else m


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("scene")
    ap.add_argument("--erode", type=int, default=2, help="pixels to shrink each mask by")
    ap.add_argument("--min-pixels", type=int, default=600, help="first pass: objects smaller than this in their image wait for the retry pass")
    ap.add_argument("--retry", action="store_true", help="add zoomed single-object calls for objects without a completed version")
    ap.add_argument("--zoom-size", type=int, default=768, help="retry: longer side of the zoomed crop")
    a = ap.parse_args()

    scene = Path("scenes") / a.scene
    obj_dir = scene / "objects"
    out = obj_dir / "sam3d"
    out.mkdir(parents=True, exist_ok=True)
    det = json.load(open(obj_dir / "detections.json"))
    doc = json.load(open(scene / "objects.json"))
    manifest = json.load(open(scene / "scene.json"))
    by_id = {o["id"]: o for o in doc["objects"]}
    wanted = [o for o in det["objects"] if o["name"] in by_id and not by_id[o["name"]].get("fixed")]

    props, data = read_ply(scene / manifest["set"].get("splatUrl", "scene.ply"))
    col = {p: k for k, p in enumerate(props)}
    pos = data[:, [col["x"], col["y"], col["z"]]].astype(np.float64)
    pc = manifest["set"]["photoCamera"]
    cam_pos, R = still_camera(pc)
    r7 = lambda m: [[round(float(x), 7) for x in row] for row in m]

    # ---- the images objects are seen in: key, id map, camera, pixels ----
    sources = {}
    if det.get("kind") == "panorama":
        from segment_objects import cut_view, view_rotation  # the same view maths the masks were made with

        pano = np.asarray(Image.open(scene / det["panorama"]).convert("RGB"))
        eq = np.asarray(Image.open(obj_dir / det["mask"]))
        for v in det["views"]:
            ids_here = [o for o in wanted if o["view"] == v["view"]]
            if not ids_here:
                continue
            Rv, size, key = view_rotation(v["yawDeg"], v["pitchDeg"]), v["size"], f"view{v['view']}"
            t = math.tan(math.radians(v["fovDeg"]) / 2)
            g = ((np.arange(size) + 0.5) / size - 0.5) * 2 * t
            d = np.stack(np.broadcast_arrays(g[None, :], -g[:, None], -1.0), axis=-1) @ Rv.T
            lon, lat = np.arctan2(d[..., 0], -d[..., 2]), np.arcsin(d[..., 1] / np.linalg.norm(d, axis=-1))
            ids = eq[np.clip(((0.5 - lat / math.pi) * eq.shape[0]).astype(np.int64), 0, eq.shape[0] - 1),
                     np.clip(((lon / (2 * math.pi) + 0.5) * eq.shape[1]).astype(np.int64), 0, eq.shape[1] - 1)]
            img = cut_view(pano, Rv, size, v["fovDeg"])
            Image.fromarray(img).save(out / f"{key}.png")
            sources[key] = {"ids": ids, "objects": ids_here, "Rc": R @ Rv, "fovY": v["fovDeg"], "aspect": 1.0, "w": size, "h": size,
                            "img": img, "image": (out / f"{key}.png").as_posix(), "image_url": None}
    else:
        w, h = det["stillSize"]
        still = scene / "capture" / "still.png"
        sources["still"] = {"ids": np.asarray(Image.open(obj_dir / "masks" / "00000.png").resize((w, h), Image.NEAREST)), "objects": wanted,
                            "Rc": R, "fovY": pc["fovY"], "aspect": pc["aspect"], "w": w, "h": h, "img": np.asarray(Image.open(still).convert("RGB").resize((w, h))),
                            "image": still.as_posix(), "image_url": manifest["generated"]["stillUrl"]}

    def camera(s):
        fyn = 0.5 / math.tan(math.radians(s["fovY"]) / 2)
        return fyn / s["aspect"], fyn

    def entry(key, s, masks, pm_file, extra=None):
        return {"key": key, "image": s["image"], "image_url": s["image_url"], "size": [s["w"], s["h"]], "fovY": s["fovY"], "aspect": s["aspect"],
                "R": r7(s["Rc"]), "position": [round(float(x), 5) for x in cam_pos], "masks": masks, "pointmap": pm_file, **(extra or {})}

    file = out / "input.json"
    if not a.retry:
        # ---- first pass: one call per image ----
        calls, waiting = [], []
        for key, s in sources.items():
            masks = []
            for o in s["objects"]:
                m = shrink(s["ids"] == o["id"], a.erode)
                if m.sum() < a.min_pixels or m[0].any() or m[-1].any() or m[:, 0].any() or m[:, -1].any():
                    waiting.append(f"{o['name']} ({'small' if m.sum() < a.min_pixels else 'cut by the edge of its view'})")
                    continue
                f = out / f"{key}_mask_{o['id']}.png"
                Image.fromarray((m * 255).astype(np.uint8), mode="L").save(f)
                masks.append({"id": o["name"], "file": f.as_posix(), "pixels": int(m.sum())})
            if not masks:
                continue
            fxn, fyn = camera(s)
            pm, holes = pointmap(pos, cam_pos, s["Rc"], fxn, fyn, s["w"], s["h"])
            np.save(out / f"{key}_pointmap.npy", pm)
            calls.append(entry(key, s, masks, (out / f"{key}_pointmap.npy").as_posix()))
            print(f"  {key}: {len(masks)} objects ({', '.join(m['id'] for m in masks)}); point map depth {pm[..., 2].min():.2f}..{pm[..., 2].max():.2f} m")
        if waiting:
            print(f"  left for the retry pass: {', '.join(waiting)}")
    else:
        # ---- retry pass: a zoomed call for every object that has no completed version yet ----
        calls = [c for c in json.load(open(file))["calls"] if not c["key"].startswith("retry-")]
        for key, s in sources.items():
            todo = [o for o in s["objects"] if "completed" not in by_id[o["name"]]]
            if not todo:
                continue
            fxn, fyn = camera(s)
            pm, _ = pointmap(pos, cam_pos, s["Rc"], fxn, fyn, s["w"], s["h"])
            for o in todo:
                m = s["ids"] == o["id"]
                if m.sum() < 40:
                    continue
                ys, xs = np.nonzero(m)
                pad = max(48, int(0.6 * max(xs.max() - xs.min(), ys.max() - ys.min())))
                x0, y0 = max(0, xs.min() - pad), max(0, ys.min() - pad)
                x1, y1 = min(s["w"], xs.max() + 1 + pad), min(s["h"], ys.max() + 1 + pad)
                f = min(6.0, max(1.0, a.zoom_size / max(x1 - x0, y1 - y0)))
                zw, zh = round((x1 - x0) * f), round((y1 - y0) * f)
                yi, xi = np.minimum(np.arange(zh) * (y1 - y0) // zh, y1 - y0 - 1), np.minimum(np.arange(zw) * (x1 - x0) // zw, x1 - x0 - 1)
                name = f"retry-{o['name']}"
                Image.fromarray(s["img"][y0:y1, x0:x1]).resize((zw, zh), Image.LANCZOS).save(out / f"{name}_image.png")
                Image.fromarray((m[y0:y1, x0:x1][yi][:, xi] * 255).astype(np.uint8), mode="L").save(out / f"{name}_mask.png")
                np.save(out / f"{name}_pointmap.npy", np.ascontiguousarray(pm[y0:y1, x0:x1][yi][:, xi]))
                full = out / f"{name}_fullmask.png"   # in the full image: used to check the fit and match the colours
                Image.fromarray((m * 255).astype(np.uint8), mode="L").save(full)
                calls.append(entry(name, s, [{"id": o["name"], "file": full.as_posix(), "pixels": int(m.sum())}], (out / f"{name}_pointmap.npy").as_posix(),
                                   {"fal": {"image": (out / f"{name}_image.png").as_posix(), "masks": [(out / f"{name}_mask.png").as_posix()], "pointmap": (out / f"{name}_pointmap.npy").as_posix()},
                                    "crop": [int(x0), int(y0), int(x1), int(y1)], "zoom": round(f, 2)}))
                print(f"  {name}: {int(m.sum()):,} px in its image, zoomed x{f:.1f} to {zw}x{zh}")

    json.dump({"scene": a.scene, "kind": det.get("kind", "sweep"), "calls": calls,
               "pointmapConvention": "float32 HxWx3, metres, camera frame, x left, y up, z forward (PyTorch3D)"}, open(file, "w"), indent=2)
    print(f"wrote {file}: {len(calls)} call(s), {sum(len(c['masks']) for c in calls)} objects")


if __name__ == "__main__":
    main()
