"""Step 4b of the movable-objects plan: give every Gaussian of scene.ply an object id and split the splat.

Each Gaussian is projected into every segmented view (the still and the tracked video frames). Where it is
visible it takes one vote for the object id under it; the id it lands in most often wins. The still is exact
for the splat (it is the view the base layer was lifted from), so its vote outweighs the video frames.

Reads   scenes/<name>/scene.ply, scene.json, build.report.json, capture/report.json, objects/ (segment_objects.py)
        cache-shared/ or .cache/: the VGGT response with the camera of every sampled frame
Writes  scenes/<name>/objects.json           the scene document: objects, splat chunks, pivots, transforms
        scenes/<name>/objects/background.ply  everything that is not an object (has holes where objects stood)
        scenes/<name>/objects/<object>.ply    one splat per object, same world frame as scene.ply
        scenes/<name>/objects/preview_*.png   point renders from the still's camera, to check the split

Usage (from backend/):  <venv>/python local-gpu/split_splat.py gen-living
CPU only (numpy). No fal call.
"""
import argparse
import json
import math
import sys
from pathlib import Path

import numpy as np
from PIL import Image
from scipy import ndimage
from scipy.spatial import ConvexHull

SH0 = 0.28209479177387814
S = 518  # VGGT works on frames padded to a 518 px square


def read_ply(path: Path):
    with open(path, "rb") as f:
        header = b""
        while not header.endswith(b"end_header\n"):
            line = f.readline()
            if not line:
                sys.exit(f"{path}: no end_header")
            header += line
        lines = header.decode("ascii").split("\n")
        n = int(next(l for l in lines if l.startswith("element vertex")).split()[-1])
        props = [l.split()[-1] for l in lines if l.startswith("property")]
        if any(not l.startswith("property float ") for l in lines if l.startswith("property")):
            sys.exit(f"{path}: only all-float32 splat .ply files are supported")
        data = np.fromfile(f, dtype="<f4", count=n * len(props)).reshape(n, len(props))
    return props, data


def write_ply(path: Path, props, data: np.ndarray) -> None:
    header = "ply\nformat binary_little_endian 1.0\n" + f"element vertex {len(data)}\n" + "".join(f"property float {p}\n" for p in props) + "end_header\n"
    with open(path, "wb") as f:
        f.write(header.encode("ascii"))
        f.write(np.ascontiguousarray(data, dtype="<f4").tobytes())


def still_camera(pc):
    """scene.json photoCamera -> (position, R camera-to-world). three.js: lookAt(target), then rotateZ(-roll)."""
    pos, tgt = np.array(pc["position"], dtype=np.float64), np.array(pc["target"], dtype=np.float64)
    z = pos - tgt
    z /= np.linalg.norm(z)
    x = np.cross([0.0, 1.0, 0.0], z)
    x /= np.linalg.norm(x)
    y = np.cross(z, x)
    R = np.stack([x, y, z], axis=1)
    r = math.radians(-pc.get("rollDeg", 0.0))
    return pos, R @ np.array([[math.cos(r), -math.sin(r), 0], [math.sin(r), math.cos(r), 0], [0, 0, 1]])


def rows(aspect: float):
    """Where the picture sits inside VGGT's padded square (same rounding as server/sceneBuild.ts)."""
    ch = math.floor(S / aspect + 0.5)
    return math.floor((S - ch) / 2 + 0.5), ch


def find_vggt(video_url: str):
    for d in (Path("cache-shared"), Path(".cache")):
        for f in d.glob("*.json"):
            try:
                c = json.load(open(f, encoding="utf8"))
            except Exception:
                continue
            if isinstance(c, dict) and c.get("endpoint") == "fal-ai/vggt-1b" and c.get("input", {}).get("video_url") == video_url:
                return c["data"]
    sys.exit("no cached fal-ai/vggt-1b response for this scene's capture video (run the sceneBuild stage first)")


def zbuffer(u, v, depth, ok, gw, gh):
    """Nearest depth per cell of a gw x gh grid, slightly dilated so thin gaps between points do not leak."""
    cx, cy = np.clip((u * gw).astype(np.int64), 0, gw - 1), np.clip((v * gh).astype(np.int64), 0, gh - 1)
    z = np.full(gw * gh, np.inf, dtype=np.float32)
    np.minimum.at(z, (cy * gw + cx)[ok], depth[ok].astype(np.float32))
    z = ndimage.minimum_filter(z.reshape(gh, gw), size=3)
    return z, cx, cy


def render(pos, rgb, cam_pos, R, fxn, fyn, w, h, bg=(0, 0, 0)):
    """Point render from a pinhole camera (looks down -Z, Y up): far points first, near points overwrite."""
    c = (pos - cam_pos) @ R
    d = -c[:, 2]
    ok = d > 0.05
    u = 0.5 + fxn * c[:, 0] / np.where(ok, d, 1)
    v = 0.5 - fyn * c[:, 1] / np.where(ok, d, 1)
    ok &= (u >= 0) & (u < 1) & (v >= 0) & (v < 1)
    idx = np.nonzero(ok)[0]
    idx = idx[np.argsort(-d[idx], kind="stable")]
    px, py = (u[idx] * w).astype(np.int64), (v[idx] * h).astype(np.int64)
    img = np.empty((h, w, 3), dtype=np.uint8)
    img[:] = bg
    for dx, dy in ((1, 1), (0, 1), (1, 0), (0, 0)):  # 2x2 dabs close the gaps between points
        img[np.clip(py + dy, 0, h - 1), np.clip(px + dx, 0, w - 1)] = rgb[idx]
    return img


def render_equirect(pos, rgb, cam_pos, R, w, h, bg=(0, 0, 0)):
    """Point render of everything around a point, as an equirectangular image (same axes as the panorama)."""
    c = (pos - cam_pos) @ R
    d = np.linalg.norm(c, axis=1)
    ok = d > 0.05
    lon, lat = np.arctan2(c[:, 0], -c[:, 2]), np.arcsin(np.clip(c[:, 1] / np.where(ok, d, 1), -1, 1))
    idx = np.nonzero(ok)[0]
    idx = idx[np.argsort(-d[idx], kind="stable")]
    px = np.clip(((lon[idx] / (2 * math.pi) + 0.5) * w).astype(np.int64), 0, w - 1)
    py = np.clip(((0.5 - lat[idx] / math.pi) * h).astype(np.int64), 0, h - 1)
    img = np.empty((h, w, 3), dtype=np.uint8)
    img[:] = bg
    for dx, dy in ((1, 1), (0, 1), (1, 0), (0, 0)):
        img[np.clip(py + dy, 0, h - 1), (px + dx) % w] = rgb[idx]
    return img


def vote_sweep(scene: Path, det, build, pos, c_still, fxn, fyn):
    """Sweep scenes: one vote per view where the Gaussian is visible; the still outweighs the video frames."""
    capture = json.load(open(scene / "capture" / "report.json"))
    obj_dir, n = scene / "objects", len(pos)
    vg = find_vggt(capture["video"]["url"])
    E = np.array(vg["extrinsics"], dtype=np.float64)   # camera-from-world [R|t], OpenCV axes, VGGT units
    K = np.array(vg["intrinsics"], dtype=np.float64)
    metres, (ax, ay) = build["fill"]["metresPerVggtUnit"], build["fill"]["lensRatio"]
    # still frame -> VGGT camera 0 -> VGGT world (the exact inverse of how sceneBuild.ts placed the fill layer)
    c0 = np.stack([c_still[:, 0] / (metres * ax), -c_still[:, 1] / (metres * ay), -c_still[:, 2] / metres], axis=1)
    Xv = (c0 - E[0][:, 3]) @ E[0][:, :3]

    views = det["views"][: len(E)]
    vw, vh = det["viewSize"]
    top, ch = rows(vw / vh)
    n_obj = max(o["id"] for o in det["objects"])
    votes = np.zeros((n, n_obj + 1), dtype=np.float32)
    seen = np.zeros(n, dtype=np.int32)
    gw, gh = vw // 2, vh // 2
    for view in views:
        k = view["view"]
        mask = np.asarray(Image.open(obj_dir / view["mask"]))
        mh, mw = mask.shape
        if k == 0:  # the still: its own exact camera
            depth = -c_still[:, 2]
            ok = depth > 0.05
            u = 0.5 + fxn * c_still[:, 0] / np.where(ok, depth, 1)
            v = 0.5 - fyn * c_still[:, 1] / np.where(ok, depth, 1)
            weight = float(len(views))
        else:
            cj = Xv @ E[k][:, :3].T + E[k][:, 3]
            depth = cj[:, 2]
            ok = depth > 0.01
            u = (K[k][0, 2] + K[k][0, 0] * cj[:, 0] / np.where(ok, depth, 1)) / S
            v = (K[k][1, 2] + K[k][1, 1] * cj[:, 1] / np.where(ok, depth, 1) - top) / ch
            weight = 1.0
        ok &= (u >= 0) & (u < 1) & (v >= 0) & (v < 1)
        z, cx, cy = zbuffer(u, v, depth, ok, gw, gh)
        vis = ok & (depth <= z[cy, cx] * 1.04 + (0.02 if k == 0 else 0.02 / metres))
        idx = np.nonzero(vis)[0]
        ids = mask[np.clip((v[idx] * mh).astype(np.int64), 0, mh - 1), np.clip((u[idx] * mw).astype(np.int64), 0, mw - 1)]
        np.add.at(votes, (idx, ids), weight)
        seen[idx] += 1
    ids = votes.argmax(axis=1).astype(np.uint8)
    ids[votes.sum(axis=1) == 0] = 0
    print(f"views used: {len(views)}; Gaussians never visible in any view: {(seen == 0).sum():,}")
    return ids


def lookup_panorama(scene: Path, det, c_pano):
    """Panorama scenes: every Gaussian was lifted from one pixel of the panorama, so its id is the id under
    its direction from the panorama's centre. No voting and no visibility test are needed."""
    eq = np.asarray(Image.open(scene / "objects" / det["mask"]))
    ph, pw = eq.shape
    d = np.linalg.norm(c_pano, axis=1)
    lon, lat = np.arctan2(c_pano[:, 0], -c_pano[:, 2]), np.arcsin(np.clip(c_pano[:, 1] / np.maximum(d, 1e-9), -1, 1))
    px = np.clip(((lon / (2 * math.pi) + 0.5) * pw).astype(np.int64), 0, pw - 1)
    py = np.clip(((0.5 - lat / math.pi) * ph).astype(np.int64), 0, ph - 1)
    return eq[py, px].astype(np.uint8)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("scene")
    ap.add_argument("--min-gaussians", type=int, default=250, help="objects smaller than this stay in the background")
    ap.add_argument("--move", type=float, default=0.6, help="metres the largest object is shifted in preview_moved.png")
    a = ap.parse_args()

    scene = Path("scenes") / a.scene
    obj_dir = scene / "objects"
    det = json.load(open(obj_dir / "detections.json"))
    manifest = json.load(open(scene / "scene.json"))
    build = json.load(open(scene / "build.report.json"))
    pano = det.get("kind") == "panorama"
    props, data = read_ply(scene / manifest["set"].get("splatUrl", "scene.ply"))
    col = {p: k for k, p in enumerate(props)}
    pos = data[:, [col["x"], col["y"], col["z"]]].astype(np.float64)
    rgb = (np.clip(0.5 + SH0 * data[:, [col["f_dc_0"], col["f_dc_1"], col["f_dc_2"]]], 0, 1) * 255).astype(np.uint8)
    n = len(data)
    print(f"{n:,} Gaussians")

    # ---- cameras ----
    pc = manifest["set"]["photoCamera"]
    cam_pos, R = still_camera(pc)
    fyn = 0.5 / math.tan(math.radians(pc["fovY"]) / 2)
    fxn = fyn / pc["aspect"]
    # world -> the frame of the scene's camera (Y up, looking -Z, metres). For a panorama scene that camera is
    # its front view, whose frame is the panorama's own frame.
    c_still = (pos - cam_pos) @ R
    ids = lookup_panorama(scene, det, c_still) if pano else vote_sweep(scene, det, build, pos, c_still, fxn, fyn)

    # ---- per object: keep the main body, hand stray bits back to the background ----
    VOX = 0.05
    objects = []
    for o in det["objects"]:
        sel = np.nonzero(ids == o["id"])[0]
        if len(sel) < a.min_gaussians:
            ids[sel] = 0
            print(f"  {o['name']:<18} {len(sel):>8,} Gaussians: too few, left in the background")
            continue
        p = pos[sel]
        g = np.floor((p - p.min(axis=0)) / VOX).astype(np.int64)
        occ = np.zeros(g.max(axis=0) + 1, dtype=bool)
        occ[g[:, 0], g[:, 1], g[:, 2]] = True
        lab, _ = ndimage.label(occ, structure=np.ones((3, 3, 3)))
        comp = lab[g[:, 0], g[:, 1], g[:, 2]]
        sizes = np.bincount(comp)
        keep = np.isin(comp, np.nonzero(sizes >= min(max(0.03 * len(sel), 200), sizes.max()))[0])  # always keeps the largest piece
        ids[sel[~keep]] = 0
        sel = sel[keep]
        p = pos[sel]
        lo, hi = p.min(axis=0), p.max(axis=0)
        hull = ConvexHull(p[:: max(1, len(p) // 20000), [0, 2]])
        footprint = hull.points[hull.vertices]
        pivot = [float((lo[0] + hi[0]) / 2), float(lo[1]), float((lo[2] + hi[2]) / 2)]
        objects.append({"o": o, "sel": sel, "lo": lo, "hi": hi, "footprint": footprint, "pivot": pivot, "dropped": int((~keep).sum())})
        print(f"  {o['name']:<18} {len(sel):>8,} Gaussians, {hi[0]-lo[0]:.2f} x {hi[1]-lo[1]:.2f} x {hi[2]-lo[2]:.2f} m, {int((~keep).sum()):,} stray returned")

    # ---- write the chunks and the scene document ----
    r3 = lambda v: [round(float(x), 4) for x in v]
    doc = {
        "version": 1, "scene": a.scene, "source": manifest["set"].get("splatUrl", "scene.ply"), "units": "metres, Y up, floor y = 0",
        "background": {"splatUrl": "objects/background.ply", "gaussians": int((ids == 0).sum())},
        # An object is moved by its transform, applied about its pivot (centre of its footprint, at its lowest point):
        # p' = pivot + position + rotY(rotationY) * scale * (p - pivot)
        "objects": [],
    }
    write_ply(obj_dir / "background.ply", props, data[ids == 0])
    for ob in objects:
        o = ob["o"]
        write_ply(obj_dir / f"{o['name']}.ply", props, data[ob["sel"]])
        doc["objects"].append({
            "id": o["name"], "label": o["label"], "splatUrl": f"objects/{o['name']}.ply", "gaussians": int(len(ob["sel"])),
            "bbox": {"min": r3(ob["lo"]), "max": r3(ob["hi"])}, "pivot": r3(ob["pivot"]),
            "footprint": [[round(float(x), 4), round(float(z), 4)] for x, z in ob["footprint"]],  # convex hull in the floor plane (x, z)
            "detection": {"score": o["score"], **({"viewsSeen": o["viewsSeen"]} if "viewsSeen" in o else {})}, "color": o["color"],
            "transform": {"position": [0, 0, 0], "rotationY": 0, "scale": 1},
        })
    json.dump(doc, open(scene / "objects.json", "w"), indent=2)
    ids.tofile(obj_dir / "ids.u8")

    # ---- previews: from the still's camera, or all around for a panorama ----
    tint = rgb.astype(np.float32)
    for ob in objects:
        tint[ob["sel"]] = tint[ob["sel"]] * 0.4 + np.array(ob["o"]["color"], dtype=np.float32) * 0.6
    tint = tint.astype(np.uint8)
    if pano:
        src = np.asarray(Image.open(scene / det["panorama"]).convert("RGB"))
        h, w = src.shape[0] // 2, src.shape[1] // 2
        src = np.asarray(Image.fromarray(src).resize((w, h)))
        draw = lambda p, c, bg=(0, 0, 0): render_equirect(p, c, cam_pos, R, w, h, bg)
        what = "the panorama"
    else:
        w, h = det["stillSize"]
        src = np.asarray(Image.open(scene / "capture" / "still.png").convert("RGB").resize((w, h)))
        draw = lambda p, c, bg=(0, 0, 0): render(p, c, cam_pos, R, fxn, fyn, w, h, bg)
        what = "still.png"
    err = float(np.abs(draw(pos, rgb).astype(np.float32) - src.astype(np.float32)).mean())
    print(f"camera check: the splat rendered from the scene's camera differs from {what} by {err:.1f}/255 on average")
    stack = 0 if pano else 1  # panoramas are wide: put the two previews one above the other
    Image.fromarray(np.concatenate([draw(pos, tint), draw(pos[ids == 0], rgb[ids == 0], (255, 0, 255))], axis=stack)).save(obj_dir / "preview_split.png")
    if objects:
        big = max(objects, key=lambda ob: len(ob["sel"]))
        moved = pos.copy()
        to_centre = -np.array([big["pivot"][0], 0.0, big["pivot"][2]])  # toward the product spot (the origin), along the floor
        moved[big["sel"]] += to_centre / max(np.linalg.norm(to_centre), 1e-6) * a.move
        Image.fromarray(draw(moved, rgb, (255, 0, 255))).save(obj_dir / "preview_moved.png")
        print(f"preview_moved.png: {big['o']['name']} shifted {a.move} m toward the room centre")
    print(f"wrote {scene}/objects.json: background {doc['background']['gaussians']:,} + {len(objects)} objects")


if __name__ == "__main__":
    main()
