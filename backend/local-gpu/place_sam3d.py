"""Refinement stage: put the objects completed by fal-ai/sam-3/3d-objects back into the scene, in place of the
noisy shells that were cut out of the scene splat. Works for sweep and panorama scenes (see prepare_sam3d.py).

Per object:
  1. pose it in its image's camera frame with the returned scale, rotation and translation
     (measured: X = (local * scale) @ R(quaternion as w,x,y,z) + translation, row vectors, PyTorch3D axes:
     x left, y up, z forward; it reproduces the endpoint's own combined splat to under 1 mm),
  2. map camera frame -> world (positions, rotations and sizes of the Gaussians),
  3. fit it to its silhouette: one scale and a shift in the image so its outline covers its mask
     (the model's own size is often off: a 2.9 m sofa came back 2.2 m long). Kept only if the overlap improves,
     and skipped when another object's mask touches it (a partly hidden object has a mask smaller than itself),
  4. rest it on the same height as the captured shell,
  5. match its colours to what the camera saw, thin it, and lay a soft contact shadow under it,
  6. write scenes/<name>/objects/<id>.completed.ply and record it in objects.json ("completed").
Afterwards, for the whole scene:
  - an object with no usable completed version is `locked`: it stays where it was captured (its shell is
    shredded as soon as it turns), and cannot be picked;
  - an object standing on another one gets `parent`, so the lamp moves with the sideboard.

Usage (from backend/):  <venv>/python local-gpu/place_sam3d.py gen-living [--variant pointmap]
CPU only. No fal call.
"""
import argparse
import json
import math
from pathlib import Path

import numpy as np
from PIL import Image
from scipy import ndimage

from split_splat import SH0, read_ply, render, write_ply

MAGENTA = np.array([255, 0, 255])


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


def shadow(props, col, lo, hi, opacity_of):
    """A soft dark patch on the surface the object stands on: flat, see-through Gaussians under its footprint.
    It is part of the object's splat, so it moves with it and sorts with everything else."""
    n = 12
    cx, cz, rx, rz = (lo[0] + hi[0]) / 2, (lo[2] + hi[2]) / 2, 0.6 * (hi[0] - lo[0]), 0.6 * (hi[2] - lo[2])
    gx, gz = np.meshgrid((np.arange(n) + 0.5) / n * 2 - 1, (np.arange(n) + 0.5) / n * 2 - 1)
    r2 = (gx ** 2 + gz ** 2).ravel()
    keep = r2 < 1
    k = int(keep.sum())
    g = np.zeros((k, len(props)), dtype=np.float32)
    g[:, col["x"]], g[:, col["y"]], g[:, col["z"]] = cx + gx.ravel()[keep] * rx, lo[1] + 0.006, cz + gz.ravel()[keep] * rz
    g[:, [col["f_dc_0"], col["f_dc_1"], col["f_dc_2"]]] = (15 / 255 - 0.5) / SH0
    alpha = np.clip(0.14 * (1 - r2[keep]), 0.004, 0.25)             # darkest in the middle, fading to the rim
    g[:, col["opacity"]] = opacity_of(alpha)
    g[:, [col["scale_0"], col["scale_1"], col["scale_2"]]] = np.log([0.9 * 2 * rx / n, 0.9 * 2 * rz / n, 0.002])
    g[:, [col["rot_0"], col["rot_1"], col["rot_2"], col["rot_3"]]] = mat_to_quat(np.array([[1.0, 0, 0], [0, 0, 1], [0, -1, 0]]))  # thin axis up
    return g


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
    for o in doc["objects"]:
        o.pop("completed", None)
    previews: dict = {}
    bprops, bg = read_ply(scene / doc["background"]["splatUrl"])
    bcol = {p: i for i, p in enumerate(bprops)}
    bpos = bg[:, [bcol["x"], bcol["y"], bcol["z"]]].astype(np.float64)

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
        masks = [np.asarray(Image.open(m["file"])) > 0 for m in call["masks"]]
        # PyTorch3D camera (x left, y up, z forward) -> our camera (x right, y up, looking -Z) -> world.
        M = Rc @ np.diag([-1.0, 1.0, -1.0])  # a proper rotation: a half turn about Y, then the camera's own rotation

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
            p = p @ M.T + cam_pos
            q = quat_mul(mat_to_quat(A), g[:, rot].astype(np.float64))
            g[:, rot] = (q / np.linalg.norm(q, axis=1, keepdims=True)).astype(np.float32)
            rgb = (np.clip(0.5 + SH0 * g[:, dc], 0, 1) * 255).astype(np.uint8)
            mask = masks[k]

            def seen_from_camera(pts):
                img = render(pts, rgb, cam_pos, Rc, fxn, fyn, w, h, bg=tuple(MAGENTA))
                hit = (img != MAGENTA).any(axis=2)
                return img, hit, float((hit & mask).sum() / max(1, (hit | mask).sum()))

            _, _, iou0 = seen_from_camera(p)
            # ---- fit to the silhouette: one scale, and a shift in the image plane ----
            hidden = any((ndimage.binary_dilation(mask, iterations=4) & other).any() for j, other in enumerate(masks) if j != k)
            best, fit = (p, 0.0, iou0), None
            if not hidden and mask.any():
                ys, xs = np.nonzero(mask)
                mw, mh, mcx, mcy = xs.max() - xs.min() + 1, ys.max() - ys.min() + 1, (xs.max() + xs.min()) / 2, (ys.max() + ys.min()) / 2
                cur, total = p.copy(), 0.0
                for _ in range(3):
                    c = (cur - cam_pos) @ Rc
                    d = -c[:, 2]
                    ok = d > 0.05
                    if not ok.any():
                        break
                    u, v = (0.5 + fxn * c[ok, 0] / d[ok]) * w, (0.5 - fyn * c[ok, 1] / d[ok]) * h
                    u0, u1, v0, v1 = np.percentile(u, 0.5), np.percentile(u, 99.5), np.percentile(v, 0.5), np.percentile(v, 99.5)
                    s = float(np.clip(math.sqrt((mw * mh) / max((u1 - u0) * (v1 - v0), 1.0)), 0.75, 1.4))
                    centre = np.median(cur, axis=0)
                    cur = centre + (cur - centre) * s
                    total += math.log(s)
                    depth = float(-((centre - cam_pos) @ Rc)[2])
                    # Scaling about the centre leaves the outline's middle where it was: move it onto the mask's middle.
                    cur = cur + Rc[:, 0] * ((mcx - (u0 + u1) / 2) * depth / (fxn * w)) - Rc[:, 1] * ((mcy - (v0 + v1) / 2) * depth / (fyn * h))
                    _, _, iou = seen_from_camera(cur)
                    if iou > best[2]:
                        best = (cur.copy(), total, iou)
                if best[2] > iou0 + 0.02:
                    fit = {"scale": round(math.exp(best[1]), 3), "iouBefore": round(iou0, 3)}
                else:
                    best = (p, 0.0, iou0)
            p = best[0]
            g[:, scl] += best[1]

            # ---- rest it where the captured shell rests: the generated object can float or sink a little ----
            # An object on the floor rests on the floor as the splat has it AROUND the object: the shell's own
            # lowest point is noisy, and far from the camera the lifted floor is not exactly y = 0 (resting the
            # sideboard on 0 pushed it 8 cm down and cost 0.15 of its overlap). Anything else rests at its shell's height.
            base = o["bbox"]["min"][1]
            if base < 0.12:
                b = o["bbox"]
                near = (bpos[:, 0] > b["min"][0] - 0.3) & (bpos[:, 0] < b["max"][0] + 0.3) & (bpos[:, 2] > b["min"][2] - 0.3) & (bpos[:, 2] < b["max"][2] + 0.3) & (np.abs(bpos[:, 1]) < 0.2)
                base = float(np.median(bpos[near, 1])) if near.sum() > 50 else float("nan")
            snap = base - float(np.percentile(p[:, 1], 1)) if base == base else 0.0
            snapped = abs(snap) <= a.max_snap
            if snapped:
                p[:, 1] += snap
            g[:, xyz] = p.astype(np.float32)

            # ---- colour: match what the camera saw of this object, inside its mask ----
            seen, hit, overlap = seen_from_camera(p)
            both = hit & mask
            gain, offset = np.ones(3), np.zeros(3)
            if both.sum() > 200:
                sv, tv = seen[both].astype(np.float32), image[both]
                # One gain for all three channels (a gain per channel shifted hues: a grey pot under green leaves
                # came out purple), then a per-channel offset so the average colour matches.
                gain = np.full(3, float(np.clip(tv.std() / max(float(sv.std()), 1e-3), 0.6, 1.6)))
                offset = tv.mean(axis=0) - gain * sv.mean(axis=0)
                g[:, dc] = ((np.clip(rgb.astype(np.float32) * gain + offset, 0, 255) / 255 - 0.5) / SH0).astype(np.float32)
            # A small pot can come back with close to a million Gaussians. Keep a random subset and enlarge the
            # kept ones so the surface stays closed (area per Gaussian grows by n / kept).
            # The budget follows the object's size: the full count for anything a metre or more across, less for a pot.
            budget = int(np.clip(a.max_gaussians * float((p.max(axis=0) - p.min(axis=0)).max()), 20_000, a.max_gaussians))
            if len(g) > budget:
                keep = np.random.default_rng(0).choice(len(g), budget, replace=False)
                grow = 0.5 * math.log(len(g) / budget)
                g = g[np.sort(keep)]
                g[:, scl] += grow
            lo, hi = g[:, xyz].min(axis=0), g[:, xyz].max(axis=0)
            note = f"  {oid:<18} {len(g):>7,} Gaussians, {hi[0]-lo[0]:.2f} x {hi[1]-lo[1]:.2f} x {hi[2]-lo[2]:.2f} m, silhouette IoU {overlap:.2f}" \
                   f"{' (fitted x%.2f from %.2f)' % (fit['scale'], fit['iouBefore']) if fit else ''}, floor {'%+.3f m' % snap if snapped else 'not snapped (%+.2f m)' % snap}"
            if overlap < a.min_iou:
                print(note + f"  -> REJECTED ({call['key']})")
                continue
            logit = lambda al: np.log(al / (1 - al))
            write_ply(obj_dir / f"{oid}.completed.ply", props, np.concatenate([g, shadow(props, col, lo, hi, logit)]))
            o["completed"] = {
                "splatUrl": f"objects/{oid}.completed.ply", "gaussians": int(len(g)), "bbox": {"min": r3(lo), "max": r3(hi)},
                "source": {"model": "fal-ai/sam-3/3d-objects", "requestId": resp["requestId"], "variant": a.variant, "image": call["key"]},
                "silhouetteIoU": round(overlap, 3), "fit": fit, "floorSnapM": round(float(snap), 3) if snapped else None,
                "colorGain": r3(gain), "colorOffset": r3(offset),
            }
            pkey = call["key"] if not call["key"].startswith("retry-") else next((c["key"] for c in prep["calls"] if c["image"] == call["image"] and not c["key"].startswith("retry-")), call["key"])
            previews.setdefault(pkey, {"call": call, "parts": {}})["parts"][oid] = (g[:, xyz].astype(np.float64), (np.clip(0.5 + SH0 * g[:, dc], 0, 1) * 255).astype(np.uint8))
            print(note)

    # ---- the scene as a whole ----
    box = lambda o: (o.get("completed") or o)["bbox"]
    vol = lambda b: float(np.prod(np.array(b["max"]) - np.array(b["min"])))
    locked, linked = [], []
    for o in doc["objects"]:
        o.pop("locked", None)
        o.pop("parent", None)
        if not o.get("fixed") and "completed" not in o:
            o["locked"] = "no usable completed version: it stays where it was captured"
            locked.append(o["id"])
    for c in doc["objects"]:
        if c.get("fixed"):
            continue
        bc, base = box(c), box(c)["min"][1]
        if base < 0.2:  # standing on the floor
            continue
        cx, cz = (bc["min"][0] + bc["max"][0]) / 2, (bc["min"][2] + bc["max"][2]) / 2
        under = [p for p in doc["objects"] if p is not c and not p.get("fixed") and vol(box(p)) > vol(bc)
                 and abs(base - box(p)["max"][1]) < 0.12
                 and box(p)["min"][0] - 0.05 < cx < box(p)["max"][0] + 0.05 and box(p)["min"][2] - 0.05 < cz < box(p)["max"][2] + 0.05]
        if under:
            parent = min(under, key=lambda p: abs(base - box(p)["max"][1]))
            c["parent"] = parent["id"]
            # Seat it on the parent's top: the completed parent is not exactly as tall as the captured one.
            lift = box(parent)["max"][1] - base
            if "completed" in c and abs(lift) > 0.003:
                cprops, cg = read_ply(scene / c["completed"]["splatUrl"])
                cg = cg.copy()
                cg[:, cprops.index("y")] += lift
                write_ply(scene / c["completed"]["splatUrl"], cprops, cg)
                c["completed"]["bbox"]["min"][1] = round(c["completed"]["bbox"]["min"][1] + lift, 4)
                c["completed"]["bbox"]["max"][1] = round(c["completed"]["bbox"]["max"][1] + lift, 4)
            linked.append(f"{c['id']} on {c['parent']} ({lift * 100:+.0f} cm)")
    json.dump(doc, open(scene / "objects.json", "w"), indent=2)

    # ---- previews from each image's camera: the background with the completed objects, next to the image ----
    brgb = (np.clip(0.5 + SH0 * bg[:, [bcol["f_dc_0"], bcol["f_dc_1"], bcol["f_dc_2"]]], 0, 1) * 255).astype(np.uint8)
    for key, pv in previews.items():
        call = pv["call"]
        w, h = call["size"]
        fyn = 0.5 / math.tan(math.radians(call["fovY"]) / 2)
        parts = [v for oid, v in pv["parts"].items() if "completed" in by_id[oid]]
        img = render(np.concatenate([bpos] + [x[0] for x in parts]), np.concatenate([brgb] + [x[1] for x in parts]), np.array(call["position"]), np.array(call["R"]),
                     fyn / call["aspect"], fyn, w, h, bg=(107, 111, 118))
        still = np.asarray(Image.open(call["image"]).convert("RGB").resize((w, h)))
        Image.fromarray(np.concatenate([img, still], axis=1)).save(obj_dir / ("preview_completed.png" if key == "still" else f"preview_completed_{key}.png"))

    done = [o["id"] for o in doc["objects"] if "completed" in o]
    print(f"completed: {len(done)} of {sum(1 for o in doc['objects'] if not o.get('fixed'))} objects")
    if locked:
        print(f"locked (no usable completed version): {', '.join(locked)}")
    if linked:
        print(f"standing on another object: {', '.join(linked)}")


if __name__ == "__main__":
    main()
