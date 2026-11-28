"""Fill the holes that objects leave in the background splat when they are moved.

The scene was lifted from one image (the still of a sweep scene, the panorama of a 360 scene), so behind every
object there is nothing. Two steps around one paid call:

  prepare   mask = every object in that image, grown a little (takes the contact shadows with it)
            -> objects/fill/mask.png + input.json
  (stage)   npm run stage -- objectsErase '{"scene":"<name>"}'    fal-ai/bria/eraser, one call, $0.04
            -> objects/fill/clean.png: the same image with the objects erased
  apply     depth for the erased pixels, continued from the surfaces around the hole:
              along each image row, between the background on the left and on the right of the hole
              (1/depth is linear along an image line on a plane; for a panorama the horizontal distance is used),
              and never below the floor.
            One Gaussian per erased pixel, coloured from the clean image. Background Gaussians under the mask
            are replaced. -> objects/background.filled.ply, recorded in objects.json (background.filled)

Usage (from backend/):
  <venv>/python local-gpu/fill_background.py prepare gen-living
  npm run stage -- objectsErase "@inputs/objects-erase-gen-living.json"
  <venv>/python local-gpu/fill_background.py apply gen-living
"""
import argparse
import json
import math
import sys
from pathlib import Path

import numpy as np
from PIL import Image
from scipy import ndimage
from scipy.spatial.transform import Rotation

from split_splat import SH0, read_ply, render, render_equirect, still_camera, write_ply


def load(scene: Path):
    det = json.load(open(scene / "objects" / "detections.json"))
    doc = json.load(open(scene / "objects.json"))
    manifest = json.load(open(scene / "scene.json"))
    return det, doc, manifest, det.get("kind") == "panorama"


def object_mask(scene: Path, det, doc, pano: bool):
    """Every object that became its own chunk, on the scene's image."""
    kept = {o["id"] for o in doc["objects"]}
    want = [o["id"] for o in det["objects"] if o["name"] in kept]
    if pano:
        ids = np.asarray(Image.open(scene / "objects" / det["mask"]))
    else:
        w, h = det["stillSize"]
        ids = np.asarray(Image.open(scene / "objects" / "masks" / "00000.png").resize((w, h), Image.NEAREST))
    return np.isin(ids, want)


def grow(mask: np.ndarray, px: int, wrap: bool) -> np.ndarray:
    if wrap:  # a panorama wraps around: left and right edges are neighbours
        m = np.concatenate([mask[:, -px:], mask, mask[:, :px]], axis=1)
        return ndimage.binary_dilation(m, iterations=px)[:, px:-px]
    return ndimage.binary_dilation(mask, iterations=px)


def rays(pano: bool, w: int, h: int, R: np.ndarray, pc):
    """World direction of every pixel. Sweep: not normalised, so that t along the ray is the depth along the
    view axis. Panorama: unit length, so t is the distance."""
    if pano:
        lon = ((np.arange(w) + 0.5) / w - 0.5) * 2 * math.pi
        lat = (0.5 - (np.arange(h) + 0.5) / h) * math.pi
        d = np.stack([np.sin(lon)[None, :] * np.cos(lat)[:, None], np.broadcast_to(np.sin(lat)[:, None], (h, w)), -np.cos(lon)[None, :] * np.cos(lat)[:, None]], axis=-1)
    else:
        fyn = 0.5 / math.tan(math.radians(pc["fovY"]) / 2)
        fxn = fyn / pc["aspect"]
        u, v = (np.arange(w) + 0.5) / w, (np.arange(h) + 0.5) / h
        d = np.stack(np.broadcast_arrays((u[None, :] - 0.5) / fxn, -(v[:, None] - 0.5) / fyn, -1.0), axis=-1)
    return d @ R.T


def project(pos, cam_pos, R, pano: bool, w: int, h: int, pc):
    """Pixel and ray parameter t of world points, plus which of them land in the image."""
    c = (pos - cam_pos) @ R
    if pano:
        t = np.linalg.norm(c, axis=1)
        ok = t > 0.05
        lon, lat = np.arctan2(c[:, 0], -c[:, 2]), np.arcsin(np.clip(c[:, 1] / np.maximum(t, 1e-9), -1, 1))
        u, v = lon / (2 * math.pi) + 0.5, 0.5 - lat / math.pi
    else:
        fyn = 0.5 / math.tan(math.radians(pc["fovY"]) / 2)
        fxn = fyn / pc["aspect"]
        t = -c[:, 2]
        ok = t > 0.05
        u = 0.5 + fxn * c[:, 0] / np.where(ok, t, 1)
        v = 0.5 - fyn * c[:, 1] / np.where(ok, t, 1)
    ok &= (u >= 0) & (u < 1) & (v >= 0) & (v < 1)
    return np.minimum((u * w).astype(np.int64), w - 1), np.minimum((v * h).astype(np.int64), h - 1), t, ok


def prepare(a) -> None:
    scene = Path("scenes") / a.scene
    det, doc, manifest, pano = load(scene)
    out = scene / "objects" / "fill"
    out.mkdir(parents=True, exist_ok=True)
    mask = object_mask(scene, det, doc, pano)
    px = a.grow or max(6, round(0.012 * mask.shape[1]))
    big = grow(mask, px, pano)
    Image.fromarray((big * 255).astype(np.uint8), mode="L").save(out / "mask.png")
    gen = manifest.get("generated", {})
    info = {"scene": a.scene, "kind": "panorama" if pano else "sweep", "size": [mask.shape[1], mask.shape[0]], "mask": (out / "mask.png").as_posix(), "grownByPx": px,
            "image": (scene / (det["panorama"] if pano else "capture/still.png")).as_posix(), "image_url": None if pano else gen.get("stillUrl")}
    json.dump(info, open(out / "input.json", "w"), indent=2)
    print(f"mask: {mask.mean() * 100:.1f}% of the image is objects, {big.mean() * 100:.1f}% after growing by {px} px -> {out}/mask.png")


def apply(a) -> None:
    scene = Path("scenes") / a.scene
    det, doc, manifest, pano = load(scene)
    obj_dir = scene / "objects"
    fill_dir = obj_dir / "fill"
    info = json.load(open(fill_dir / "input.json"))
    if not (fill_dir / "clean.png").exists():
        sys.exit(f"{fill_dir}/clean.png is missing: run the objectsErase stage first")
    w, h = info["size"]
    mask = np.asarray(Image.open(fill_dir / "mask.png")) > 127
    clean = np.asarray(Image.open(fill_dir / "clean.png").convert("RGB").resize((w, h), Image.LANCZOS))
    # The eraser returns the hole a little brighter and flatter than the wall around it. Measure the colour step
    # across the rim (original just outside against erased just inside), spread it smoothly over the hole and
    # take it out, so the fill meets its surroundings without a visible outline. Low frequencies only.
    original = np.asarray(Image.open(info["image"]).convert("RGB").resize((w, h), Image.LANCZOS)).astype(np.float32)
    cl = clean.astype(np.float32)
    wrap = "wrap" if pano else "nearest"
    blur = lambda x, s: ndimage.gaussian_filter(x, (s, s), mode=("nearest", wrap))
    rim = max(4, round(0.006 * w))
    ring_out = (ndimage.binary_dilation(mask, iterations=rim) & ~mask).astype(np.float32)
    ring_in = (mask & ~ndimage.binary_erosion(mask, iterations=rim)).astype(np.float32)
    w_out, w_in = blur(ring_out, rim), blur(ring_in, rim)
    w_rim = np.minimum(w_out, w_in)
    spread = max(12, round(0.03 * w))
    den = np.maximum(blur(w_rim, spread), 1e-6)
    for ch in range(3):
        step = blur(original[..., ch] * ring_out, rim) / np.maximum(w_out, 1e-6) - blur(cl[..., ch] * ring_in, rim) / np.maximum(w_in, 1e-6)
        cl[..., ch] += np.where(mask, blur(step * w_rim, spread) / den, 0.0)
    clean = np.clip(cl, 0, 255).astype(np.uint8)
    Image.fromarray(clean).save(fill_dir / "clean_matched.png")

    pc = manifest["set"]["photoCamera"]
    cam_pos, R = still_camera(pc)

    props, bg = read_ply(scene / doc["background"]["splatUrl"])
    col = {p: k for k, p in enumerate(props)}
    xyz = [col["x"], col["y"], col["z"]]
    pos = bg[:, xyz].astype(np.float64)

    # ---- how far the background is under every pixel (half resolution: the splat is sparser than the image) ----
    gw, gh = w // 2, h // 2
    px, py, t, ok = project(pos, cam_pos, R, pano, gw, gh, pc)
    order = np.nonzero(ok)[0]
    order = order[np.argsort(-t[order], kind="stable")]           # far first: the nearest surface is written last
    tmap = np.full((gh, gw), np.nan, dtype=np.float64)
    tmap[py[order], px[order]] = t[order]
    gmask = np.asarray(Image.fromarray(mask).resize((gw, gh), Image.NEAREST))
    known = ~np.isnan(tmap) & ~ndimage.binary_dilation(gmask, iterations=2)  # keep clear of the hole's rim
    _, (iy, ix) = ndimage.distance_transform_edt(~known, return_indices=True)
    tmap = tmap[iy, ix]                                             # gaps outside the hole: nearest known surface

    # ---- inside the hole: continue the surfaces on either side, row by row ----
    d = rays(pano, gw, gh, R, pc)
    lat_cos = np.linalg.norm(d[..., [0, 2]], axis=-1) if pano else None
    q = 1.0 / (tmap * lat_cos if pano else tmap)                    # panorama: 1 / horizontal distance
    filled = q.copy()
    for y in range(gh):
        row = gmask[y]
        if not row.any():
            continue
        if pano and row.all():
            continue
        shift = int(np.argmin(row)) if pano else 0                  # panorama rows wrap: start on a background pixel
        r, qr = np.roll(row, -shift), np.roll(q[y], -shift)
        edges = np.diff(np.concatenate([[0], r.astype(np.int8), [0]]))
        for s, e in zip(np.nonzero(edges == 1)[0], np.nonzero(edges == -1)[0]):   # the hole is r[s:e]
            left = qr[s - 1] if s > 0 else None
            right = qr[e] if e < gw else None
            left, right = (left if left is not None else right), (right if right is not None else left)
            if left is None:
                continue
            qr[s:e] = np.linspace(left, right, e - s + 2)[1:-1]
        filled[y] = np.roll(qr, shift)
    # Rows are filled independently: smooth across rows inside the hole only.
    wgt = ndimage.gaussian_filter(gmask.astype(np.float64), 2.0)
    smooth = ndimage.gaussian_filter(np.where(gmask, filled, 0.0), 2.0) / np.maximum(wgt, 1e-6)
    filled = np.where(gmask, smooth, filled)
    tfill = 1.0 / filled / (lat_cos if pano else 1.0)
    # Never below the floor (y = 0 in every scene).
    down = d[..., 1] < -1e-6
    t_floor = np.where(down, cam_pos[1] / np.where(down, -d[..., 1], 1), np.inf)
    on_floor_g = gmask & (t_floor <= tfill * 1.02)
    tfill = np.minimum(tfill, t_floor)

    # ---- one Gaussian per erased pixel, at full resolution ----
    up = lambda m: np.asarray(Image.fromarray(m.astype(np.float32), mode="F").resize((w, h), Image.BILINEAR))
    t_full = up(tfill)
    on_floor = np.asarray(Image.fromarray(on_floor_g).resize((w, h), Image.NEAREST))
    dirs = rays(pano, w, h, R, pc)
    ys, xs = np.nonzero(mask)
    dd, tt = dirs[ys, xs], t_full[ys, xs].astype(np.float64)
    fl = on_floor[ys, xs]
    tt = np.where(fl, cam_pos[1] / np.maximum(-dd[:, 1], 1e-6), tt)   # floor pixels sit exactly on the floor
    p = cam_pos + dd * tt[:, None]
    dist = np.linalg.norm(p - cam_pos, axis=1)
    unit = dd / np.linalg.norm(dd, axis=1, keepdims=True)
    # Size of one pixel at that distance.
    fyn = 0.5 / math.tan(math.radians(pc["fovY"]) / 2)
    spacing = dist * (2 * math.pi / w) if pano else tt / ((fyn / pc["aspect"]) * w)
    # Orientation: facing the camera, or lying on the floor.
    upv = np.array([0.0, 1.0, 0.0])
    right = np.cross(unit, upv)
    right /= np.maximum(np.linalg.norm(right, axis=1, keepdims=True), 1e-9)
    t1 = right
    t2 = np.where(fl[:, None], np.cross(upv, right), np.cross(right, unit))   # floor: forward along the floor; wall: up
    nrm = np.cross(t1, t2)
    quat = Rotation.from_matrix(np.stack([t1, t2, nrm], axis=2)).as_quat()   # x, y, z, w
    sin_el = np.clip(-unit[:, 1], 0.12, 1.0)
    s1 = 0.7 * spacing
    s2 = np.where(fl, 0.7 * spacing / sin_el, 0.7 * spacing)                 # a floor pixel seen at a low angle is long

    g = np.zeros((len(p), len(props)), dtype=np.float32)
    g[:, xyz] = p
    g[:, [col["f_dc_0"], col["f_dc_1"], col["f_dc_2"]]] = (clean[ys, xs].astype(np.float32) / 255 - 0.5) / SH0
    g[:, col["opacity"]] = float(np.median(bg[:, col["opacity"]]))
    g[:, [col["scale_0"], col["scale_1"], col["scale_2"]]] = np.log(np.stack([s1, s2, 0.15 * np.minimum(s1, s2)], axis=1))
    g[:, [col["rot_0"], col["rot_1"], col["rot_2"], col["rot_3"]]] = quat[:, [3, 0, 1, 2]]

    # ---- the background under the mask is replaced (it holds the contact shadows and stray edge pixels) ----
    bx, by, _, bok = project(pos, cam_pos, R, pano, w, h, pc)
    under = bok & mask[by, bx]
    merged = np.concatenate([bg[~under], g])
    write_ply(obj_dir / "background.filled.ply", props, merged)
    doc["background"]["filled"] = {"splatUrl": "objects/background.filled.ply", "gaussians": int(len(merged)), "added": int(len(g)), "replaced": int(under.sum()),
                                   "source": {"model": "fal-ai/bria/eraser", "cleanImage": "objects/fill/clean.png"}}
    json.dump(doc, open(scene / "objects.json", "w"), indent=2)

    # ---- preview: the background before and after, and the clean image ----
    rgb = lambda x: (np.clip(0.5 + SH0 * x[:, [col["f_dc_0"], col["f_dc_1"], col["f_dc_2"]]], 0, 1) * 255).astype(np.uint8)
    if pano:
        pw, ph = w // 2, h // 2
        draw = lambda x: render_equirect(x[:, xyz].astype(np.float64), rgb(x), cam_pos, R, pw, ph, (107, 111, 118))
        Image.fromarray(np.concatenate([draw(bg), draw(merged)], axis=0)).save(obj_dir / "preview_fill.png")
    else:
        fxn = fyn / pc["aspect"]
        draw = lambda x: render(x[:, xyz].astype(np.float64), rgb(x), cam_pos, R, fxn, fyn, w, h, (107, 111, 118))
        Image.fromarray(np.concatenate([draw(bg), draw(merged)], axis=1)).save(obj_dir / "preview_fill.png")
    print(f"filled background: {len(g):,} Gaussians added ({int(fl.sum()):,} on the floor), {int(under.sum()):,} replaced; "
          f"fill depth {np.percentile(dist, 2):.2f}..{np.percentile(dist, 98):.2f} m -> objects/background.filled.ply, preview_fill.png")


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("step", choices=["prepare", "apply"])
    ap.add_argument("scene")
    ap.add_argument("--grow", type=int, default=0, help="pixels to grow the object mask by (default 1.2%% of the image width)")
    a = ap.parse_args()
    (prepare if a.step == "prepare" else apply)(a)


if __name__ == "__main__":
    main()
