"""Fill the holes that objects leave in the background splat when they are moved.

The scene was lifted from one image (the still of a sweep scene, the panorama of a 360 scene), so behind every
object there is nothing. Two steps around the paid erase:

  prepare   mask = every movable object in that image, grown a little (takes the contact shadows with it).
            Sweep: one image to erase. Panorama: the eraser does not know that straight lines are curved in a
            panorama (a skirting line it painted came out bent), so each hole is erased in a FLAT view cut from
            the panorama, the one that shows it most centrally.
            -> objects/fill/mask.png (+ view<k>.png, view<k>_mask.png, assign.png) + input.json
  (stage)   npm run stage -- objectsErase '{"scene":"<name>"}'    fal-ai/bria/eraser, $0.04 per image
            -> objects/fill/clean.png, or clean_view<k>.png per view
  apply     colours: the erased image, matched to the surroundings at the rim of each hole and blended into
            the original across the grown band, so no outline remains.
            depth for the erased pixels, continued from the surfaces around the hole: along each image row,
            between the background on the left and on the right of the hole (1/depth is linear along an image
            line on a plane; for a panorama the horizontal distance is used), and never below the floor.
            One Gaussian per erased pixel. Background Gaussians under the mask are replaced.
            -> objects/background.filled.ply, recorded in objects.json (background.filled)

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

VIEW_YAWS, VIEW_PITCH, VIEW_FOV, VIEW_SIZE = range(0, 360, 45), -15.0, 100.0, 768


def load(scene: Path):
    det = json.load(open(scene / "objects" / "detections.json"))
    doc = json.load(open(scene / "objects.json"))
    manifest = json.load(open(scene / "scene.json"))
    return det, doc, manifest, det.get("kind") == "panorama"


def object_mask(scene: Path, det, doc, pano: bool):
    """Every movable object on the scene's image. Fixtures (a radiator) stay part of the room."""
    kept = {o["id"] for o in doc["objects"] if not o.get("fixed")}
    want = [o["id"] for o in det["objects"] if o["name"] in kept]
    if pano:
        ids = np.asarray(Image.open(scene / "objects" / det["mask"]))
    else:
        w, h = det["stillSize"]
        ids = np.asarray(Image.open(scene / "objects" / "masks" / "00000.png").resize((w, h), Image.NEAREST))
    return np.isin(ids, want)


def distance(mask: np.ndarray, wrap: bool, pad: int) -> np.ndarray:
    """Distance of every pixel of `mask` to the nearest pixel outside it (0 outside). A panorama wraps around."""
    if not wrap:
        return ndimage.distance_transform_edt(mask)
    m = np.concatenate([mask[:, -pad:], mask, mask[:, :pad]], axis=1)
    return ndimage.distance_transform_edt(m)[:, pad:-pad]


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


def in_view(pw: int, ph: int, Rv: np.ndarray):
    """For every panorama pixel: where it lands in a flat view (ux, uy in -1..1) and whether it is in front."""
    lon = ((np.arange(pw) + 0.5) / pw - 0.5) * 2 * math.pi
    lat = (0.5 - (np.arange(ph) + 0.5) / ph) * math.pi
    d = np.stack([np.sin(lon)[None, :] * np.cos(lat)[:, None], np.broadcast_to(np.sin(lat)[:, None], (ph, pw)), -np.cos(lon)[None, :] * np.cos(lat)[:, None]], axis=-1)
    c = d @ Rv
    t = math.tan(math.radians(VIEW_FOV) / 2)
    front = -c[..., 2] > 1e-6
    z = np.where(front, -c[..., 2], 1)
    return np.where(front, c[..., 0] / z / t, 9.0), np.where(front, c[..., 1] / z / t, 9.0)


def prepare(a) -> None:
    scene = Path("scenes") / a.scene
    det, doc, manifest, pano = load(scene)
    out = scene / "objects" / "fill"
    out.mkdir(parents=True, exist_ok=True)
    mask = object_mask(scene, det, doc, pano)
    h, w = mask.shape
    px = a.grow or max(6, round(0.012 * w))
    big = distance(~mask, pano, px + 2) <= px                       # a round brush, not a diamond
    Image.fromarray((big * 255).astype(np.uint8), mode="L").save(out / "mask.png")
    gen = manifest.get("generated", {})
    info = {"scene": a.scene, "kind": "panorama" if pano else "sweep", "size": [w, h], "mask": (out / "mask.png").as_posix(), "grownByPx": px,
            "image": (scene / (det["panorama"] if pano else "capture/still.png")).as_posix(), "image_url": None if pano else gen.get("stillUrl")}
    if pano:
        from segment_objects import cut_view, view_rotation

        panorama = np.asarray(Image.open(info["image"]).convert("RGB"))
        # Holes, as connected regions (start the labelling at an empty column so a hole across the seam stays one).
        empty = np.nonzero(~big.any(axis=0))[0]
        shift = int(empty[0]) if len(empty) else 0
        lab, n = ndimage.label(np.roll(big, -shift, axis=1))
        lab = np.roll(lab, shift, axis=1)
        Rs = [view_rotation(y, VIEW_PITCH) for y in VIEW_YAWS]
        off = np.stack([np.maximum(np.abs(ux), np.abs(uy)) for ux, uy in (in_view(w, h, Rv) for Rv in Rs)])  # 0 = centre of the view, 1 = its edge
        assign = np.zeros((h, w), dtype=np.uint8)
        for c in range(1, n + 1):
            sel = lab == c
            o = off[:, sel]
            # The view that holds the whole hole and shows it most centrally.
            k = min(range(len(Rs)), key=lambda j: (-(o[j] < 0.9).mean(), o[j].max()))
            best = np.where(o[k] < 0.97, k, o.argmin(axis=0))       # a hole wider than one view: its far part goes to the nearest view
            assign[sel] = best + 1
        views = []
        for k, Rv in enumerate(Rs):
            if not (assign == k + 1).any():
                continue
            key = f"view{k}"
            Image.fromarray(cut_view(panorama, Rv, VIEW_SIZE, VIEW_FOV)).save(out / f"{key}.png")
            m = cut_view(np.repeat((big * 255).astype(np.uint8)[..., None], 3, axis=2), Rv, VIEW_SIZE, VIEW_FOV)[..., 0] > 127
            m = ndimage.binary_dilation(m, iterations=2)            # everything in the view is erased, so nothing is painted around a leftover
            Image.fromarray((m * 255).astype(np.uint8), mode="L").save(out / f"{key}_mask.png")
            views.append({"key": key, "index": k, "yawDeg": VIEW_YAWS[k], "pitchDeg": VIEW_PITCH, "fovDeg": VIEW_FOV, "size": VIEW_SIZE,
                          "image": (out / f"{key}.png").as_posix(), "mask": (out / f"{key}_mask.png").as_posix(), "holes": int(len(np.unique(lab[assign == k + 1])))})
        Image.fromarray(assign, mode="L").save(out / "assign.png")
        info["views"] = views
        print(f"panorama: {n} holes erased in {len(views)} flat views ({', '.join(v['key'] for v in views)})")
    json.dump(info, open(out / "input.json", "w"), indent=2)
    print(f"mask: {mask.mean() * 100:.1f}% of the image is objects, {big.mean() * 100:.1f}% after growing by {px} px -> {out}/mask.png")


def apply(a) -> None:
    scene = Path("scenes") / a.scene
    det, doc, manifest, pano = load(scene)
    obj_dir = scene / "objects"
    fill_dir = obj_dir / "fill"
    info = json.load(open(fill_dir / "input.json"))
    w, h = info["size"]
    px = info["grownByPx"]
    mask = np.asarray(Image.open(fill_dir / "mask.png")) > 127
    original = np.asarray(Image.open(info["image"]).convert("RGB").resize((w, h), Image.LANCZOS)).astype(np.float32)

    if info.get("views"):
        # Put each flat view's erased pixels back onto the panorama, in the holes that view was given.
        from segment_objects import view_rotation

        assign = np.asarray(Image.open(fill_dir / "assign.png"))
        cl = original.copy()
        for v in info["views"]:
            f = fill_dir / f"clean_{v['key']}.png"
            if not f.exists():
                sys.exit(f"{f} is missing: run the objectsErase stage first")
            img = np.asarray(Image.open(f).convert("RGB").resize((v["size"], v["size"]), Image.LANCZOS)).astype(np.float32)
            ux, uy = in_view(w, h, view_rotation(v["yawDeg"], v["pitchDeg"]))
            sel = (assign == v["index"] + 1) & (np.abs(ux) < 1) & (np.abs(uy) < 1)
            fx, fy = (ux[sel] / 2 + 0.5) * v["size"] - 0.5, (0.5 - uy[sel] / 2) * v["size"] - 0.5
            x0, y0 = np.clip(np.floor(fx).astype(np.int64), 0, v["size"] - 2), np.clip(np.floor(fy).astype(np.int64), 0, v["size"] - 2)
            ax, ay = np.clip(fx - x0, 0, 1)[:, None], np.clip(fy - y0, 0, 1)[:, None]
            cl[sel] = (img[y0, x0] * (1 - ax) + img[y0, x0 + 1] * ax) * (1 - ay) + (img[y0 + 1, x0] * (1 - ax) + img[y0 + 1, x0 + 1] * ax) * ay
        Image.fromarray(np.clip(cl, 0, 255).astype(np.uint8)).save(fill_dir / "clean.png")
    else:
        if not (fill_dir / "clean.png").exists():
            sys.exit(f"{fill_dir}/clean.png is missing: run the objectsErase stage first")
        cl = np.asarray(Image.open(fill_dir / "clean.png").convert("RGB").resize((w, h), Image.LANCZOS)).astype(np.float32)

    # The eraser returns the hole a little brighter and flatter than the wall around it. Measure the colour step
    # across the rim (original just outside against erased just inside), spread it smoothly over the hole and
    # take it out. Low frequencies only.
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
    # Blend into the original across the grown band: all original at the mask's outer edge, all erased from
    # where the objects themselves stood. The band has real background in it, so nothing is invented there.
    ramp = np.clip(distance(mask, pano, px + 2) / max(px, 1), 0, 1)
    ramp = (ramp * ramp * (3 - 2 * ramp))[..., None]
    clean = np.clip(original * (1 - ramp) + cl * ramp, 0, 255).astype(np.uint8)
    Image.fromarray(clean).save(fill_dir / "clean_matched.png")

    pc = manifest["set"]["photoCamera"]
    cam_pos, R = still_camera(pc)
    props, bg = read_ply(scene / doc["background"]["splatUrl"])
    col = {p: k for k, p in enumerate(props)}
    xyz = [col["x"], col["y"], col["z"]]
    pos = bg[:, xyz].astype(np.float64)

    # ---- how far the background is under every pixel (half resolution: the splat is sparser than the image) ----
    gw, gh = w // 2, h // 2
    bx, by, t, ok = project(pos, cam_pos, R, pano, gw, gh, pc)
    order = np.nonzero(ok)[0]
    order = order[np.argsort(-t[order], kind="stable")]           # far first: the nearest surface is written last
    tmap = np.full((gh, gw), np.nan, dtype=np.float64)
    tmap[by[order], bx[order]] = t[order]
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
        if not row.any() or (pano and row.all()):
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
    fyn = 0.5 / math.tan(math.radians(pc["fovY"]) / 2)
    spacing = dist * (2 * math.pi / w) if pano else tt / ((fyn / pc["aspect"]) * w)   # size of one pixel at that distance
    # Orientation: facing the camera, or lying on the floor.
    upv = np.array([0.0, 1.0, 0.0])
    right = np.cross(unit, upv)
    right /= np.maximum(np.linalg.norm(right, axis=1, keepdims=True), 1e-9)
    t2 = np.where(fl[:, None], np.cross(upv, right), np.cross(right, unit))   # floor: forward along the floor; wall: up
    quat = Rotation.from_matrix(np.stack([right, t2, np.cross(right, t2)], axis=2)).as_quat()   # x, y, z, w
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
    fx, fy, _, bok = project(pos, cam_pos, R, pano, w, h, pc)
    under = bok & mask[fy, fx]
    merged = np.concatenate([bg[~under], g])
    write_ply(obj_dir / "background.filled.ply", props, merged)
    doc["background"]["filled"] = {"splatUrl": "objects/background.filled.ply", "gaussians": int(len(merged)), "added": int(len(g)), "replaced": int(under.sum()),
                                   "source": {"model": "fal-ai/bria/eraser", "cleanImage": "objects/fill/clean_matched.png", "images": len(info.get("views") or [1])}}
    json.dump(doc, open(scene / "objects.json", "w"), indent=2)

    # ---- preview: the background before and after ----
    rgb = lambda x: (np.clip(0.5 + SH0 * x[:, [col["f_dc_0"], col["f_dc_1"], col["f_dc_2"]]], 0, 1) * 255).astype(np.uint8)
    if pano:
        draw = lambda x: render_equirect(x[:, xyz].astype(np.float64), rgb(x), cam_pos, R, w // 2, h // 2, (107, 111, 118))
        Image.fromarray(np.concatenate([draw(bg), draw(merged)], axis=0)).save(obj_dir / "preview_fill.png")
    else:
        draw = lambda x: render(x[:, xyz].astype(np.float64), rgb(x), cam_pos, R, fyn / pc["aspect"], fyn, w, h, (107, 111, 118))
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
