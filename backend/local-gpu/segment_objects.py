"""Step 4a of the movable-objects plan, on the LOCAL GPU: find the objects of a scene and mask them in every
view the scene has. Two kinds of scene (scene.json -> generated.kind):

  sweep (server/sceneBuild.ts): one still + a capture video
      still --Grounding DINO--> named boxes --SAM 2 video predictor, propagated through the video--> an id map per view
  panorama (server/scenePano.ts): one 360 degree image, every direction seen from one point
      flat views cut from the panorama every 45 degrees --Grounding DINO + SAM 2 per view--> masks, projected
      back onto the panorama and merged (the same object is seen in neighbouring views) --> ONE id map over the sphere

Writes scenes/<name>/objects/:
  views/                   the images that were segmented
  masks/                   sweep: 00000.png ... one 8-bit id map per view.  panorama: equirect.png, one id map
  detections.json          objects (id, name, label, score, where it was seen) and the views
  preview_masks.png        the still or the panorama with the objects tinted

Usage (from backend/):
  <venv>/python local-gpu/segment_objects.py gen-living
  <venv>/python local-gpu/segment_objects.py pano-living --labels "sofa. sideboard. potted plant. floor lamp"
No fal call, no upload. Models download once from Hugging Face.
"""
import argparse
import json
import math
import shutil
import subprocess
import sys
from pathlib import Path

import numpy as np
import torch
from PIL import Image

# Small things that stand on furniture are listed too, so they become objects of their own and ride along with it.
DEFAULT_LABELS = "sofa. armchair. chair. coffee table. table. sideboard. cabinet. shelf. potted plant. floor lamp. lamp. rug. bed. stool. vase. bowl. book"
PALETTE = [(230, 57, 70), (42, 157, 143), (244, 162, 97), (69, 123, 157), (168, 85, 247), (132, 204, 22),
           (236, 72, 153), (14, 165, 233), (250, 204, 21), (120, 113, 108), (20, 184, 166), (249, 115, 22)]
IGNORE = "*.ply\nviews/\nmasks/\nids.u8\nsam3d/*.npy\nsam3d/**/*.ply\nsam3d/**/*.glb\n"  # generated and large


def ffmpeg_bin() -> str:
    for p in ("node_modules/ffmpeg-static/ffmpeg.exe", "node_modules/ffmpeg-static/ffmpeg"):
        if Path(p).exists():
            return str(Path(p).resolve())
    return "ffmpeg"


def iou(a, b) -> float:
    x0, y0, x1, y1 = max(a[0], b[0]), max(a[1], b[1]), min(a[2], b[2]), min(a[3], b[3])
    inter = max(0.0, x1 - x0) * max(0.0, y1 - y0)
    union = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter
    return inter / union if union > 0 else 0.0


class Detector:
    """Grounding DINO: text labels -> boxes."""

    def __init__(self, model_id: str, device: str):
        from transformers import AutoModelForZeroShotObjectDetection, AutoProcessor

        self.processor = AutoProcessor.from_pretrained(model_id)
        self.model = AutoModelForZeroShotObjectDetection.from_pretrained(model_id).to(device).eval()
        self.device = device

    def __call__(self, image: Image.Image, labels: str, threshold: float, fixed: str = ""):
        """`fixed` labels are things that are part of the room (a radiator). They are looked for too, and
        whatever they claim is not turned into a movable object."""
        size = [(image.height, image.width)]
        found = []
        fixed_set = {l.strip().lower() for l in fixed.split(".") if l.strip()}
        labels = labels + ". " + fixed
        # One prompt per label: asked for everything at once, the detector finds the sofa and drops the plants
        # and the lamp (measured on gen-living: "potted plant" 0.54 alone, absent in the combined prompt).
        for label in [l.strip().lower() for l in labels.split(".") if l.strip()]:
            inputs = self.processor(images=image, text=label + ".", return_tensors="pt").to(self.device)
            with torch.inference_mode():
                outputs = self.model(**inputs)
            try:  # the keyword was renamed between transformers releases
                res = self.processor.post_process_grounded_object_detection(outputs, inputs.input_ids, threshold=threshold, text_threshold=0.25, target_sizes=size)[0]
            except TypeError:
                res = self.processor.post_process_grounded_object_detection(outputs, inputs.input_ids, box_threshold=threshold, text_threshold=0.25, target_sizes=size)[0]
            found += [{"label": label, "score": float(s), "box": [float(v) for v in b], "fixed": label in fixed_set} for s, b in zip(res["scores"].tolist(), res["boxes"].tolist())]
        return found

    def close(self):
        del self.model
        torch.cuda.empty_cache()


def rank(found, described: str):
    """Several labels can claim the same thing (sideboard / coffee table). If the scene was generated from a
    prompt, the name that prompt uses is the right one, so it wins ties."""
    return sorted(found, key=lambda f: -(f["score"] + (0.25 if f["label"] in described and not f.get("fixed") else 0.0)))


def drop_parts(found):
    """A detection that lies inside a much larger one and reaches down to its bottom edge is a PART of it: the
    pot of a potted plant (found as "vase"), the legs of a table. Things standing ON furniture touch its top
    edge instead (books on a sideboard) and stay objects of their own."""
    area = lambda b: max(0.0, b[2] - b[0]) * max(0.0, b[3] - b[1])
    out = []
    for c in found:
        cb = c["box"]
        part = False
        for a in found:
            ab = a["box"]
            if a is c or a.get("fixed") or area(ab) < 3 * area(cb):
                continue
            inter = area([max(cb[0], ab[0]), max(cb[1], ab[1]), min(cb[2], ab[2]), min(cb[3], ab[3])])
            if inter >= 0.85 * area(cb) and cb[3] >= ab[1] + 0.75 * (ab[3] - ab[1]):
                part = True
                break
        if not part:
            out.append(c)
    return out


def name_objects(kept):
    counts: dict = {}
    for k, f in enumerate(kept):
        slug = f["label"].replace(" ", "-") or "object"
        counts[slug] = counts.get(slug, 0) + 1
        f["id"], f["name"], f["color"] = k + 1, f"{slug}-{counts[slug]}", PALETTE[k % len(PALETTE)]


def tint(img: np.ndarray, ids: np.ndarray, kept) -> np.ndarray:
    out = img.astype(np.float32)
    for f in kept:
        m = ids == f["id"]
        out[m] = out[m] * 0.45 + np.array(f["color"], dtype=np.float32) * 0.55
    return out.clip(0, 255).astype(np.uint8)


# ---------------------------------------------------------------------------------------------------------
# sweep scenes: a still and a capture video
# ---------------------------------------------------------------------------------------------------------
def segment_sweep(a, scene: Path, out: Path, described: str, device: str) -> None:
    still_path, video_path = scene / "capture" / "still.png", scene / "capture" / "capture.mp4"
    if not still_path.exists() or not video_path.exists():
        sys.exit(f"{scene}/capture needs still.png and capture.mp4 (run the sceneBuild stage first)")
    views = out / "views"
    subprocess.run([ffmpeg_bin(), "-hide_banner", "-loglevel", "error", "-y", "-i", str(video_path), "-vf", f"select='not(mod(n,{a.step}))'",
                    "-fps_mode", "passthrough", "-start_number", "1", "-q:v", "2", str(views / "%05d.jpg")], check=True)
    frames = sorted(views.glob("*.jpg"))
    vw, vh = Image.open(frames[0]).size
    still = Image.open(still_path).convert("RGB")
    still.resize((vw, vh), Image.LANCZOS).save(views / "00000.jpg", quality=95)
    n_views = len(frames) + 1
    print(f"views: 1 still + {len(frames)} video frames at {vw}x{vh}")

    det = Detector(a.dino, device)
    found = det(still, a.labels, a.threshold, a.fixed)
    det.close()
    area = still.width * still.height
    found = rank(drop_parts([f for f in found if (f["box"][2] - f["box"][0]) * (f["box"][3] - f["box"][1]) < a.max_box * area]), described)
    kept = []
    for f in found:  # one box per thing: drop a box that mostly repeats a better one
        if all(iou(f["box"], k["box"]) < 0.6 for k in kept):
            kept.append(f)
    for f in kept:
        if f["fixed"]:
            print(f"  fixed, not an object: {f['label']} score {f['score']:.2f}  box {[round(v) for v in f['box']]}")
    kept = [f for f in kept if not f["fixed"]]
    if not kept:
        sys.exit("no objects found: lower --threshold or change --labels")
    if len(kept) > 250:
        sys.exit("more than 250 objects: raise --threshold")
    name_objects(kept)
    for f in kept:
        print(f"  {f['id']:2d} {f['name']:<18} score {f['score']:.2f}  box {[round(v) for v in f['box']]}")

    # SAM 2: a box per object on the still, propagated through the views
    from sam2.sam2_video_predictor import SAM2VideoPredictor

    predictor = SAM2VideoPredictor.from_pretrained(a.sam, device=device)
    sx, sy = vw / still.width, vh / still.height
    masks_dir = out / "masks"
    with torch.inference_mode(), torch.autocast("cuda", dtype=torch.bfloat16):
        state = predictor.init_state(video_path=str(views), offload_video_to_cpu=True)
        for f in kept:
            b = f["box"]
            predictor.add_new_points_or_box(inference_state=state, frame_idx=0, obj_id=f["id"],
                                            box=np.array([b[0] * sx, b[1] * sy, b[2] * sx, b[3] * sy], dtype=np.float32))
        pixels = np.zeros((n_views, len(kept)), dtype=np.int64)
        for frame_idx, obj_ids, logits in predictor.propagate_in_video(state):
            lg = logits[:, 0].float().cpu().numpy()            # objects x H x W
            best = lg.argmax(axis=0)
            ids = np.where(lg.max(axis=0) > 0, np.asarray(obj_ids)[best], 0).astype(np.uint8)  # overlaps: strongest wins
            Image.fromarray(ids, mode="L").save(masks_dir / f"{frame_idx:05d}.png")
            for j, f in enumerate(kept):
                pixels[frame_idx, j] = int((ids == f["id"]).sum())
    for j, f in enumerate(kept):
        f["pixelsInStill"] = int(pixels[0, j])
        f["viewsSeen"] = int((pixels[:, j] > 0).sum())

    ids0 = np.asarray(Image.open(masks_dir / "00000.png"))
    Image.fromarray(tint(np.asarray(Image.open(views / "00000.jpg").convert("RGB")), ids0, kept)).save(out / "preview_masks.png")
    json.dump({
        "scene": a.scene, "kind": "sweep", "labels": a.labels, "threshold": a.threshold, "models": {"detector": a.dino, "segmenter": a.sam},
        "viewSize": [vw, vh], "stillSize": [still.width, still.height], "step": a.step,
        # view 0 is the still; view k is video frame (k-1)*step
        "views": [{"view": k, "videoFrame": None if k == 0 else (k - 1) * a.step, "image": f"views/{k:05d}.jpg", "mask": f"masks/{k:05d}.png"} for k in range(n_views)],
        "objects": [{"id": f["id"], "name": f["name"], "label": f["label"], "score": round(f["score"], 3), "boxInStill": [round(v, 1) for v in f["box"]],
                     "pixelsInStill": f["pixelsInStill"], "viewsSeen": f["viewsSeen"], "color": f["color"]} for f in kept],
    }, open(out / "detections.json", "w"), indent=2)
    print(f"wrote {out}/detections.json, {n_views} masks, preview_masks.png")


# ---------------------------------------------------------------------------------------------------------
# panorama scenes: one equirectangular image. Same conventions as server/scenePano.ts:
#   camera frame looks down -Z with Y up; a view's rotation R maps its camera frame to the panorama frame;
#   lon = atan2(x, -z), lat = asin(y / |d|); equirect x = (lon / 2pi + 0.5) * W, y = (0.5 - lat / pi) * H.
# ---------------------------------------------------------------------------------------------------------
def view_rotation(yaw_deg: float, pitch_deg: float) -> np.ndarray:
    """Look yaw degrees to the right of the panorama's centre and pitch degrees up."""
    a, p = math.radians(-yaw_deg), math.radians(pitch_deg)
    ry = np.array([[math.cos(a), 0, math.sin(a)], [0, 1, 0], [-math.sin(a), 0, math.cos(a)]])
    rx = np.array([[1, 0, 0], [0, math.cos(p), -math.sin(p)], [0, math.sin(p), math.cos(p)]])
    return ry @ rx


def cut_view(pano: np.ndarray, R: np.ndarray, size: int, fov_deg: float) -> np.ndarray:
    """A flat view cut from the panorama (bilinear, wraps around the seam)."""
    ph, pw = pano.shape[:2]
    t = math.tan(math.radians(fov_deg) / 2)
    g = ((np.arange(size) + 0.5) / size - 0.5) * 2 * t
    d = np.stack(np.broadcast_arrays(g[None, :], -g[:, None], -1.0), axis=-1) @ R.T
    lon, lat = np.arctan2(d[..., 0], -d[..., 2]), np.arcsin(d[..., 1] / np.linalg.norm(d, axis=-1))
    fx, fy = (lon / (2 * math.pi) + 0.5) * pw - 0.5, (0.5 - lat / math.pi) * ph - 0.5
    x0, y0 = np.floor(fx).astype(np.int64), np.clip(np.floor(fy).astype(np.int64), 0, ph - 1)
    y1 = np.minimum(y0 + 1, ph - 1)
    ax, ay = (fx - x0)[..., None], np.clip(fy - y0, 0, 1)[..., None]
    xa, xb = x0 % pw, (x0 + 1) % pw
    p = pano.astype(np.float32)
    return ((p[y0, xa] * (1 - ax) + p[y0, xb] * ax) * (1 - ay) + (p[y1, xa] * (1 - ax) + p[y1, xb] * ax) * ay).round().clip(0, 255).astype(np.uint8)


def view_to_equirect(mask: np.ndarray, R: np.ndarray, fov_deg: float, pw: int, ph: int) -> np.ndarray:
    """A mask on a flat view -> the same mask on the panorama."""
    size = mask.shape[0]
    lon = ((np.arange(pw) + 0.5) / pw - 0.5) * 2 * math.pi
    lat = (0.5 - (np.arange(ph) + 0.5) / ph) * math.pi
    d = np.stack([np.sin(lon)[None, :] * np.cos(lat)[:, None], np.broadcast_to(np.sin(lat)[:, None], (ph, pw)), -np.cos(lon)[None, :] * np.cos(lat)[:, None]], axis=-1)
    c = d @ R                                                    # panorama frame -> the view's camera frame
    t = math.tan(math.radians(fov_deg) / 2)
    front = -c[..., 2] > 1e-6
    ux = np.where(front, c[..., 0] / np.where(front, -c[..., 2], 1) / t, 2)
    uy = np.where(front, c[..., 1] / np.where(front, -c[..., 2], 1) / t, 2)
    inside = front & (np.abs(ux) < 1) & (np.abs(uy) < 1)
    px = np.clip(((ux / 2 + 0.5) * size).astype(np.int64), 0, size - 1)
    py = np.clip(((0.5 - uy / 2) * size).astype(np.int64), 0, size - 1)
    return inside & mask[py, px]


def segment_panorama(a, scene: Path, out: Path, described: str, device: str, pano_file: str) -> None:
    pano = np.asarray(Image.open(scene / pano_file).convert("RGB"))
    ph, pw = pano.shape[:2]
    views_dir = out / "views"
    yaws = list(range(0, 360, a.yaw_step))
    views = []
    for k, yaw in enumerate(yaws):
        R = view_rotation(yaw, a.pitch)
        img = cut_view(pano, R, a.view_size, a.fov)
        Image.fromarray(img).save(views_dir / f"{k:02d}.jpg", quality=95)
        views.append({"view": k, "yawDeg": yaw, "pitchDeg": a.pitch, "fovDeg": a.fov, "size": a.view_size, "image": f"views/{k:02d}.jpg", "R": R, "img": img})
    print(f"views: {len(views)} flat views of {a.fov} degrees cut from the {pw}x{ph} panorama, every {a.yaw_step} degrees")

    det = Detector(a.dino, device)
    cands = []
    for v in views:
        area = a.view_size * a.view_size
        found = drop_parts([f for f in det(Image.fromarray(v["img"]), a.labels, a.threshold, a.fixed) if (f["box"][2] - f["box"][0]) * (f["box"][3] - f["box"][1]) < a.max_box * area])
        for f in found:
            b = f["box"]
            if (b[2] - b[0]) * (b[3] - b[1]) < a.max_box * area:
                # A box that reaches the edge of the view is probably a cut-off object: a neighbouring view has it whole.
                f["cut"] = min(b[0], b[1]) < 3 or max(b[2], b[3]) > a.view_size - 3
                f["view"] = v["view"]
                cands.append(f)
    det.close()
    if not cands:
        sys.exit("no objects found: lower --threshold or change --labels")

    from sam2.sam2_image_predictor import SAM2ImagePredictor

    predictor = SAM2ImagePredictor.from_pretrained(a.sam, device=device)
    with torch.inference_mode(), torch.autocast("cuda", dtype=torch.bfloat16):
        for v in views:
            mine = [c for c in cands if c["view"] == v["view"]]
            if not mine:
                continue
            predictor.set_image(v["img"])
            masks, _, _ = predictor.predict(point_coords=None, point_labels=None, box=np.array([c["box"] for c in mine], dtype=np.float32), multimask_output=False)
            masks = np.asarray(masks).reshape(len(mine), -1, a.view_size, a.view_size)[:, 0] > 0
            for c, m in zip(mine, masks):
                c["mask"] = view_to_equirect(m, v["R"], a.fov, pw, ph)
                c["pixels"] = int(c["mask"].sum())
    cands = [c for c in cands if c.get("pixels", 0) > 50]

    # The same object shows up in neighbouring views and under several labels. Whole objects first, then by score;
    # a candidate that mostly overlaps an accepted object is the same thing.
    kept = []
    def mutual(x, y):
        inter = (x["mask"] & y["mask"]).sum()
        return inter > 0.5 * x["pixels"] and inter > 0.5 * y["pixels"]
    # A fixed label only counts where it is the best explanation: "radiator 0.31" on a sofa that scores 0.94 as a
    # sofa is dropped. What remains is settled first, so an object candidate on a radiator is seen as the radiator.
    cands = [c for c in cands if not (c["fixed"] and any(not o["fixed"] and o["score"] > c["score"] and mutual(c, o) for o in cands))]
    # And the other way round: an object candidate that lies mostly inside a better-scoring fixed thing of similar
    # size is that fixed thing (a radiator seen as a sideboard). The size limit protects a pot standing in front.
    fixed_c = [c for c in cands if c["fixed"]]
    cands = [c for c in cands if c["fixed"] or not any(
        f["score"] > c["score"] and f["pixels"] < 4 * c["pixels"] and (c["mask"] & f["mask"]).sum() > 0.5 * c["pixels"] for f in fixed_c)]
    if a.verbose:
        for c in cands:
            if c["fixed"]:
                print(f"  candidate {c['label']} {c['score']:.2f} view {c['view']}{' cut' if c['cut'] else ''} {c['pixels']:,} px")
    for c in sorted(rank(cands, described), key=lambda c: (not c["fixed"], c["cut"])):
        def is_same(k):
            inter = (c["mask"] & k["mask"]).sum()
            if c["fixed"] != k["fixed"]:  # a fixed thing and an object are the same thing only if each covers most of the other
                return inter > 0.5 * c["pixels"] and inter > 0.5 * k["pixels"]
            return inter > 0.5 * min(c["pixels"], k["pixels"])
        same = next((k for k in kept if is_same(k)), None)
        if same is None:
            kept.append(c)
        elif same["cut"] and c["cut"] and same["fixed"] == c["fixed"]:
            same["mask"] |= c["mask"]  # too wide for any single view: join the pieces
            same["pixels"] = int(same["mask"].sum())
    for f in kept:
        if f["fixed"]:
            print(f"  fixed, not an object: {f['label']} score {f['score']:.2f}  view {f['view']}  {f['pixels']:,} px")
    kept = [f for f in kept if not f["fixed"]]
    if not kept:
        sys.exit("no objects found: lower --threshold or change --labels")
    if len(kept) > 250:
        sys.exit("more than 250 objects: raise --threshold")
    name_objects(kept)
    ids = np.zeros((ph, pw), dtype=np.uint8)
    for f in sorted(kept, key=lambda f: -f["pixels"]):  # small objects on top of large ones
        ids[f["mask"]] = f["id"]
    for f in kept:
        f["pixels"] = int((ids == f["id"]).sum())
        ys, xs = np.nonzero(f["mask"])
        f["lonLatDeg"] = [round(float(np.degrees(np.angle(np.exp(1j * ((xs + 0.5) / pw - 0.5) * 2 * math.pi).mean()))), 1), round(float(((0.5 - (ys + 0.5) / ph) * 180).mean()), 1)]
        print(f"  {f['id']:2d} {f['name']:<18} score {f['score']:.2f}  view {f['view']} (yaw {views[f['view']]['yawDeg']}){' cut' if f['cut'] else ''}  {f['pixels']:,} px")

    Image.fromarray(ids, mode="L").save(out / "masks" / "equirect.png")
    Image.fromarray(tint(pano, ids, kept)).save(out / "preview_masks.png")
    json.dump({
        "scene": a.scene, "kind": "panorama", "labels": a.labels, "threshold": a.threshold, "models": {"detector": a.dino, "segmenter": a.sam},
        "panorama": pano_file, "panoramaSize": [pw, ph], "mask": "masks/equirect.png",
        "views": [{k: v[k] for k in ("view", "yawDeg", "pitchDeg", "fovDeg", "size", "image")} for v in views],
        # view / boxInView: the flat view where the object was seen best (used to complete it later)
        "objects": [{"id": f["id"], "name": f["name"], "label": f["label"], "score": round(f["score"], 3), "view": f["view"], "boxInView": [round(v, 1) for v in f["box"]],
                     "cutByViewEdge": bool(f["cut"]), "pixels": f["pixels"], "lonLatDeg": f["lonLatDeg"], "color": f["color"]} for f in kept],
    }, open(out / "detections.json", "w"), indent=2)
    print(f"wrote {out}/detections.json, masks/equirect.png, preview_masks.png")


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("scene")
    ap.add_argument("--labels", default=DEFAULT_LABELS, help="what to look for, separated by '.'")
    ap.add_argument("--fixed", default="radiator", help="things that are part of the room: looked for too, and never made movable")
    ap.add_argument("--threshold", type=float, default=0.3)
    ap.add_argument("--verbose", action="store_true")
    ap.add_argument("--max-box", type=float, default=0.55, help="drop boxes covering more than this share of the image")
    ap.add_argument("--dino", default="IDEA-Research/grounding-dino-base")
    ap.add_argument("--sam", default="facebook/sam2.1-hiera-base-plus")
    ap.add_argument("--step", type=int, default=6, help="sweep: video frame step (6 = the frames VGGT has cameras for)")
    ap.add_argument("--yaw-step", type=int, default=45, help="panorama: degrees between flat views")
    ap.add_argument("--pitch", type=float, default=-15, help="panorama: tilt of the flat views (negative looks down, where furniture stands)")
    ap.add_argument("--fov", type=float, default=100, help="panorama: field of view of the flat views")
    ap.add_argument("--view-size", type=int, default=896, help="panorama: flat view size in pixels")
    a = ap.parse_args()

    if not torch.cuda.is_available():
        sys.exit("CUDA is not available: this script is meant for the local GPU")
    scene = Path("scenes") / a.scene
    manifest = json.load(open(scene / "scene.json"))
    generated = manifest.get("generated", {})
    out = scene / "objects"
    for d in (out / "views", out / "masks"):
        shutil.rmtree(d, ignore_errors=True)
        d.mkdir(parents=True)
    (out / ".gitignore").write_text(IGNORE)
    described = generated.get("prompt", "").lower()
    if generated.get("kind") == "panorama":
        segment_panorama(a, scene, out, described, "cuda", generated.get("panorama", "pano/pano.png"))
    else:
        segment_sweep(a, scene, out, described, "cuda")


if __name__ == "__main__":
    main()
