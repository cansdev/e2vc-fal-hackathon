"""Inputs for completing the segmented objects with fal-ai/sam-3/3d-objects (the paid call itself is the
`objectsComplete` stage, so it goes through server/fal.ts like every other fal call).

One call per image that shows objects:
  sweep scene:     the still, with every object's mask.
  panorama scene:  each flat view (cut from the panorama) in which objects were seen best, with their masks.

Writes scenes/<name>/objects/sam3d/:
  <key>.png             the image of a panorama view (a sweep scene uses the still's URL)
  <key>_mask_<id>.png   one mask per object (white = object), eroded a little so wall pixels do not leak in
  <key>_pointmap.npy    float32 H x W x 3: metric XYZ of every pixel in that image's camera frame,
                        PyTorch3D axes (x LEFT, y UP, z forward). Taken from the scene splat.
  input.json            the calls: image, camera, masks, point map

Usage (from backend/):  <venv>/python local-gpu/prepare_sam3d.py gen-living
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


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("scene")
    ap.add_argument("--erode", type=int, default=2, help="pixels to shrink each mask by")
    ap.add_argument("--min-pixels", type=int, default=600, help="objects smaller than this in their image are not completed")
    a = ap.parse_args()

    scene = Path("scenes") / a.scene
    obj_dir = scene / "objects"
    out = obj_dir / "sam3d"
    out.mkdir(parents=True, exist_ok=True)
    det = json.load(open(obj_dir / "detections.json"))
    doc = json.load(open(scene / "objects.json"))
    manifest = json.load(open(scene / "scene.json"))
    kept = {o["id"] for o in doc["objects"]}

    props, data = read_ply(scene / manifest["set"].get("splatUrl", "scene.ply"))
    col = {p: k for k, p in enumerate(props)}
    pos = data[:, [col["x"], col["y"], col["z"]]].astype(np.float64)
    pc = manifest["set"]["photoCamera"]
    cam_pos, R = still_camera(pc)
    calls, skipped = [], []

    def add_call(key, ids, Rc, fov_y, aspect, w, h, image=None, image_url=None):
        fyn = 0.5 / math.tan(math.radians(fov_y) / 2)
        fxn = fyn / aspect
        masks = []
        for o in det["objects"]:
            if o["name"] not in kept or o["id"] not in ids["want"]:
                continue
            m = ids["map"] == o["id"]
            if a.erode:
                m = ndimage.binary_erosion(m, iterations=a.erode)
            if m.sum() < a.min_pixels or m[0].any() or m[-1].any() or m[:, 0].any() or m[:, -1].any():
                skipped.append(f"{o['name']} ({'too small' if m.sum() < a.min_pixels else 'cut by the edge of its view'})")
                continue
            f = out / f"{key}_mask_{o['id']}.png"
            Image.fromarray((m * 255).astype(np.uint8), mode="L").save(f)
            masks.append({"id": o["name"], "file": f.as_posix(), "pixels": int(m.sum())})
        if not masks:
            return
        pm, holes = pointmap(pos, cam_pos, Rc, fxn, fyn, w, h)
        np.save(out / f"{key}_pointmap.npy", pm)
        calls.append({"key": key, "image": image, "image_url": image_url, "size": [w, h], "fovY": fov_y, "aspect": aspect,
                      "R": [[round(float(x), 7) for x in row] for row in Rc], "position": [round(float(x), 5) for x in cam_pos],
                      "masks": masks, "pointmap": (out / f"{key}_pointmap.npy").as_posix()})
        print(f"  {key}: {len(masks)} objects ({', '.join(m['id'] for m in masks)}); point map depth {pm[..., 2].min():.2f}..{pm[..., 2].max():.2f} m, {holes * 100:.0f}% filled from a neighbour")

    if det.get("kind") == "panorama":
        from segment_objects import cut_view, view_rotation  # the same view maths the masks were made with

        pano = np.asarray(Image.open(scene / det["panorama"]).convert("RGB"))
        eq = np.asarray(Image.open(obj_dir / det["mask"]))
        for v in det["views"]:
            want = {o["id"] for o in det["objects"] if o["view"] == v["view"]}
            if not want:
                continue
            Rv = view_rotation(v["yawDeg"], v["pitchDeg"])
            size, key = v["size"], f"view{v['view']}"
            # The id map of this view: nearest-neighbour lookup of the panorama's id map along each pixel's ray.
            t = math.tan(math.radians(v["fovDeg"]) / 2)
            g = ((np.arange(size) + 0.5) / size - 0.5) * 2 * t
            d = np.stack(np.broadcast_arrays(g[None, :], -g[:, None], -1.0), axis=-1) @ Rv.T
            lon, lat = np.arctan2(d[..., 0], -d[..., 2]), np.arcsin(d[..., 1] / np.linalg.norm(d, axis=-1))
            ids = eq[np.clip(((0.5 - lat / math.pi) * eq.shape[0]).astype(np.int64), 0, eq.shape[0] - 1),
                     np.clip(((lon / (2 * math.pi) + 0.5) * eq.shape[1]).astype(np.int64), 0, eq.shape[1] - 1)]
            img = out / f"{key}.png"
            Image.fromarray(cut_view(pano, Rv, size, v["fovDeg"])).save(img)
            add_call(key, {"map": ids, "want": want}, R @ Rv, v["fovDeg"], 1.0, size, size, image=img.as_posix())
    else:
        w, h = det["stillSize"]
        ids = np.asarray(Image.open(obj_dir / "masks" / "00000.png").resize((w, h), Image.NEAREST))
        add_call("still", {"map": ids, "want": {o["id"] for o in det["objects"]}}, R, pc["fovY"], pc["aspect"], w, h,
                 image=(scene / "capture" / "still.png").as_posix(), image_url=manifest["generated"]["stillUrl"])

    json.dump({"scene": a.scene, "kind": det.get("kind", "sweep"), "calls": calls, "skipped": skipped,
               "pointmapConvention": "float32 HxWx3, metres, camera frame, x left, y up, z forward (PyTorch3D)"}, open(out / "input.json", "w"), indent=2)
    if skipped:
        print(f"  not completed, they stay captured shells: {', '.join(skipped)}")
    print(f"wrote {out}/input.json: {len(calls)} call(s), {sum(len(c['masks']) for c in calls)} objects")


if __name__ == "__main__":
    main()
