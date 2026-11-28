"""Refinement stage: put the objects completed by fal-ai/sam-3/3d-objects back into the scene, in place of the
noisy shells that were cut out of the scene splat. Works for sweep and panorama scenes (one fal call per image,
see prepare_sam3d.py).

Per object:
  1. pose it in its image's camera frame with the returned scale, rotation and translation
     (measured: X = (local * scale) @ R(quaternion as w,x,y,z) + translation, row vectors, PyTorch3D axes:
     x left, y up, z forward; it reproduces the endpoint's own combined splat to under 1 mm),
  2. map camera frame -> world (positions, rotations and sizes of the Gaussians),
  3. rest it on the same height as the captured shell,
  4. match its colours to what the camera saw (per-channel mean and spread inside the object's mask),
  5. write scenes/<name>/objects/<id>.completed.ply and record it in objects.json ("completed").

Usage (from backend/):  <venv>/python local-gpu/place_sam3d.py gen-living [--variant pointmap]
CPU only. No fal call.
"""
import argparse
import json
import math
from pathlib import Path

import numpy as np
from PIL import Image

from split_splat import SH0, read_ply, render, write_ply


def quat_mul(a, b):
    """Hamilton product, (w, x, y, z); a is one quaternion, b is N x 4."""
    w1, x1, y1, z1 = a
    w2, x2, y2, z2 = b[:, 0], b[:, 1], b[:, 2], b[:, 3]
    return np.stack([w1 * w2 - x1 * x2 - y1 * y2 - z1 * z2, w1 * x2 + x1 * w2 + y1 * z2 - z1 * y2,
                     w1 * y2 - x1 * z2 + y1 * w2 + z1 * x2, w1 * z2 + x1 * y2 - y1 * x2 + z1 * w2], axis=1)


def quat_to_mat(w, x, y, z):
    return np.array([[1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
                     [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
                     [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)]])


def mat_to_quat(m):
    t = m[0, 0] + m[1, 1] + m[2, 2]
    if t > 0:
        s = math.sqrt(t + 1) * 2
        return np.array([s / 4, (m[2, 1] - m[1, 2]) / s, (m[0, 2] - m[2, 0]) / s, (m[1, 0] - m[0, 1]) / s])
    if m[0, 0] > m[1, 1] and m[0, 0] > m[2, 2]:
        s = math.sqrt(1 + m[0, 0] - m[1, 1] - m[2, 2]) * 2
        return np.array([(m[2, 1] - m[1, 2]) / s, s / 4, (m[0, 1] + m[1, 0]) / s, (m[0, 2] + m[2, 0]) / s])
    if m[1, 1] > m[2, 2]:
        s = math.sqrt(1 + m[1, 1] - m[0, 0] - m[2, 2]) * 2
        return np.array([(m[0, 2] - m[2, 0]) / s, (m[0, 1] + m[1, 0]) / s, s / 4, (m[1, 2] + m[2, 1]) / s])
    s = math.sqrt(1 + m[2, 2] - m[0, 0] - m[1, 1]) * 2
    return np.array([(m[1, 0] - m[0, 1]) / s, (m[0, 2] + m[2, 0]) / s, (m[1, 2] + m[2, 1]) / s, s / 4])


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("scene")
    ap.add_argument("--variant", default="pointmap")
    ap.add_argument("--max-snap", type=float, default=0.3, help="largest vertical correction (m) when resting an object at its shell's height")
    ap.add_argument("--max-gaussians", type=int, default=200_000, help="thin a completed object down to this many Gaussians")
    ap.add_argument("--min-iou", type=float, default=0.3, help="a completed object whose silhouette matches its mask less than this is not used")
    a = ap.parse_args()

    scene = Path("scenes") / a.scene
    obj_dir = scene / "objects"
    prep = json.load(open(obj_dir / "sam3d" / "input.json"))
    doc = json.load(open(scene / "objects.json"))
    by_id = {o["id"]: o for o in doc["objects"]}
    r3 = lambda v: [round(float(x), 4) for x in v]
    placed = 0

    for call in prep["calls"]:
        src = obj_dir / "sam3d" / a.variant / call["key"]
        if not (src / "response.json").exists():
            print(f"  {call['key']}: no result yet (run the objectsComplete stage)")
            continue
        resp = json.load(open(src / "response.json"))
        w, h = call["size"]
        Rc, cam_pos = np.array(call["R"]), np.array(call["position"])
        fyn = 0.5 / math.tan(math.radians(call["fovY"]) / 2)
        fxn = fyn / call["aspect"]
        image = np.asarray(Image.open(call["image"]).convert("RGB").resize((w, h))).astype(np.float32)
        # PyTorch3D camera (x left, y up, z forward) -> our camera (x right, y up, looking -Z) -> world.
        M = Rc @ np.diag([-1.0, 1.0, -1.0])  # a proper rotation: a half turn about Y, then the camera's own rotation
        shown = []

        for k, oid in enumerate(resp["objects"]):
            o, meta = by_id.get(oid), resp["data"]["metadata"][k]
            f = src / f"{oid}.ply" if (src / f"{oid}.ply").exists() else src / "combined.ply"  # a one-object call returns one splat
            if o is None or not f.exists():
                continue
            props, g = read_ply(f)
            col = {p: i for i, p in enumerate(props)}
            xyz, dc = [col[c] for c in "xyz"], [col[f"f_dc_{c}"] for c in range(3)]
            rot, scl = [col[f"rot_{c}"] for c in range(4)], [col[f"scale_{c}"] for c in range(3)]
            g = g.copy()
            A = M  # rotation applied to the Gaussians themselves
            p = g[:, xyz].astype(np.float64)
            if np.abs(p).max() < 0.75:  # still in its own unit frame: pose it with the returned metadata
                s, t = float(meta["scale"][0][0]), np.array(meta["translation"][0])
                Rm = quat_to_mat(*meta["rotation"][0])
                p = (p * s) @ Rm + t
                g[:, scl] += math.log(s)
                A = M @ Rm.T
            g[:, xyz] = (p @ M.T + cam_pos).astype(np.float32)
            q = quat_mul(mat_to_quat(A), g[:, rot].astype(np.float64))
            g[:, rot] = (q / np.linalg.norm(q, axis=1, keepdims=True)).astype(np.float32)

            # Rest it where the captured shell rests: the generated object can float or sink a few centimetres.
            snap = o["bbox"]["min"][1] - float(np.percentile(g[:, col["y"]], 1))
            snapped = abs(snap) <= a.max_snap
            if snapped:
                g[:, col["y"]] += snap

            # Colour: match what the camera saw. Compare the generated object as seen from its image's camera
            # with the image's pixels inside the object's mask.
            mask = np.asarray(Image.open(call["masks"][k]["file"])) > 0
            rgb = np.clip(0.5 + SH0 * g[:, dc], 0, 1) * 255
            seen = render(g[:, xyz].astype(np.float64), rgb.astype(np.uint8), cam_pos, Rc, fxn, fyn, w, h, bg=(255, 0, 255))
            hit = (seen != np.array([255, 0, 255])).any(axis=2)
            both = hit & mask
            overlap = float(both.sum() / max(1, (hit | mask).sum()))
            gain, offset = np.ones(3), np.zeros(3)
            if both.sum() > 200:
                sv, tv = seen[both].astype(np.float32), image[both]
                # One gain for all three channels (a gain per channel shifted hues: a grey pot under green leaves
                # came out purple), then a per-channel offset so the average colour matches.
                gain = np.full(3, float(np.clip(tv.std() / max(float(sv.std()), 1e-3), 0.6, 1.6)))
                offset = tv.mean(axis=0) - gain * sv.mean(axis=0)
                g[:, dc] = ((np.clip(rgb * gain + offset, 0, 255) / 255 - 0.5) / SH0).astype(np.float32)

            # A small pot can come back with close to a million Gaussians. Keep a random subset and enlarge the
            # kept ones so the surface stays closed (area per Gaussian grows by n / kept).
            if len(g) > a.max_gaussians:
                keep = np.random.default_rng(0).choice(len(g), a.max_gaussians, replace=False)
                grow = 0.5 * math.log(len(g) / a.max_gaussians)
                g = g[np.sort(keep)]
                g[:, scl] += grow
            lo, hi = g[:, xyz].min(axis=0), g[:, xyz].max(axis=0)
            note = f"  {oid:<18} {len(g):>7,} Gaussians, {hi[0]-lo[0]:.2f} x {hi[1]-lo[1]:.2f} x {hi[2]-lo[2]:.2f} m, silhouette IoU {overlap:.2f}, " \
                   f"floor {'%+.3f m' % snap if snapped else 'not snapped (%+.2f m)' % snap}"
            if overlap < a.min_iou:
                o.pop("completed", None)
                print(note + "  -> REJECTED, the shell stays")
                continue
            write_ply(obj_dir / f"{oid}.completed.ply", props, g)
            o["completed"] = {
                "splatUrl": f"objects/{oid}.completed.ply", "gaussians": int(len(g)), "bbox": {"min": r3(lo), "max": r3(hi)},
                "source": {"model": "fal-ai/sam-3/3d-objects", "requestId": resp["requestId"], "variant": a.variant, "image": call["key"]},
                "silhouetteIoU": round(overlap, 3), "floorSnapM": round(float(snap), 3) if snapped else None,
                "colorGain": r3(gain), "colorOffset": r3(offset),
            }
            shown.append((g[:, xyz].astype(np.float64), (np.clip(0.5 + SH0 * g[:, dc], 0, 1) * 255).astype(np.uint8)))
            placed += 1
            print(note)

        # Preview from this image's camera: the background with the completed objects, next to the image itself.
        _, bg = read_ply(scene / doc["background"]["splatUrl"])
        bcol = {p: i for i, p in enumerate(read_ply(scene / doc["background"]["splatUrl"])[0])}
        pts = [bg[:, [bcol["x"], bcol["y"], bcol["z"]]].astype(np.float64)] + [s[0] for s in shown]
        cols = [(np.clip(0.5 + SH0 * bg[:, [bcol["f_dc_0"], bcol["f_dc_1"], bcol["f_dc_2"]]], 0, 1) * 255).astype(np.uint8)] + [s[1] for s in shown]
        img = render(np.concatenate(pts), np.concatenate(cols), cam_pos, Rc, fxn, fyn, w, h, bg=(107, 111, 118))
        name = "preview_completed.png" if call["key"] == "still" else f"preview_completed_{call['key']}.png"
        Image.fromarray(np.concatenate([img, image.astype(np.uint8)], axis=1)).save(obj_dir / name)

    json.dump(doc, open(scene / "objects.json", "w"), indent=2)
    print(f"placed {placed} completed objects; objects.json and preview_completed*.png written")


if __name__ == "__main__":
    main()
