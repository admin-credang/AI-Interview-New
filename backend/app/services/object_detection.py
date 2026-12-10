"""
OBJECT & PERSON CHECK (YOLOv8)
==============================

Port of the AI_CHEATING_DETECTION project (person_phone_detector.py + alert.py)
for the AI Interview and the Live Interview Guard.

What it does with one camera picture (a JPEG from the browser, every ~2 s):
  * finds PERSONS, a CELL PHONE and other objects (book, laptop, TV / monitor,
    bottle, backpack, handbag, suitcase) with YOLOv8n (COCO classes)
  * applies the project's alert rules:
        phone overlapping / inside the person  + head not forward -> HIGH "Phone + Looking Down"
        phone overlapping / inside the person                   -> HIGH "Phone Detected"
        2+ persons                                               -> HIGH "Extra person"
        book / laptop / second screen                            -> MEDIUM "Object"
  * temporal smoothing like the project (an alert needs MIN_FRAMES pictures
    in a row) and a cooldown per alert (COOLDOWN_S)
  * draws the boxes on the picture -> proof photo for the report

The model runs with ONNX Runtime (no torch / ultralytics needed on the server):
    app/ml/yolov8n.onnx   (exported from the project's yolov8n.pt)
    pip install -r requirements-object-detection.txt   (onnxruntime, numpy, pillow)

If a package or the model is missing, every call answers {"enabled": False}
and the interview simply goes on.
"""

from __future__ import annotations

import base64
import io
import threading
import time
from pathlib import Path
from typing import Any

MODEL_PATH = Path(__file__).resolve().parent.parent / "ml" / "yolov8n.onnx"
IMG_SIZE = 640

# ---- thresholds (from the project's config.py / person_phone_detector.py) ----
PERSON_CONF = 0.40          # Config.YOLO.CONF_THRESHOLD
PHONE_CONF = 0.35           # a bit lower than the project's 0.40: a phone in a webcam picture is small
OBJECT_CONF = 0.25          # project: 0.12 (too noisy for a report); book / laptop / screen
INFERENCE_CONF = 0.10       # boxes below this are dropped before NMS
NMS_IOU = 0.45
IOU_THRESHOLD = 0.30        # phone <-> person overlap (AlertConfig.IOU_THRESHOLD)
MIN_BOX_PX = 30             # AlertConfig.MIN_BOX_SIZE (at 640 px)
MIN_PERSON_AREA = 0.03      # a person smaller than 3 % of the picture (poster / photo far away) is ignored
MIN_FRAMES = 2              # project: 5 frames at 30 fps; here 2 pictures in a row (~4 s)
COOLDOWN_S = 15             # one alert of a kind every 15 s per interview

COCO = [
    "person", "bicycle", "car", "motorcycle", "airplane", "bus", "train", "truck", "boat", "traffic light",
    "fire hydrant", "stop sign", "parking meter", "bench", "bird", "cat", "dog", "horse", "sheep", "cow",
    "elephant", "bear", "zebra", "giraffe", "backpack", "umbrella", "handbag", "tie", "suitcase", "frisbee",
    "skis", "snowboard", "sports ball", "kite", "baseball bat", "baseball glove", "skateboard", "surfboard",
    "tennis racket", "bottle", "wine glass", "cup", "fork", "knife", "spoon", "bowl", "banana", "apple",
    "sandwich", "orange", "broccoli", "carrot", "hot dog", "pizza", "donut", "cake", "chair", "couch",
    "potted plant", "bed", "dining table", "toilet", "tv", "laptop", "mouse", "remote", "keyboard", "cell phone",
    "microwave", "oven", "toaster", "sink", "refrigerator", "book", "clock", "vase", "scissors", "teddy bear",
    "hair drier", "toothbrush",
]
PERSON_ID = 0
PHONE_ID = 67
# objects that can help cheating -> alert (the project's target_objects, plus a second screen)
ALERT_OBJECTS = {"book": "Book / notes", "laptop": "Second laptop", "tv": "Second screen / monitor"}
# v82: own minimum per object (a TV / monitor at 0.26-0.35 was the meeting picture / a background screen)
OBJECT_MIN = {"book": 0.30, "laptop": 0.40, "tv": 0.45}
# objects that are only listed (no alert)
INFO_OBJECTS = {"bottle", "backpack", "handbag", "suitcase", "keyboard", "remote", "mouse"}

_lock = threading.Lock()
_session = None
_load_error = ""


def _load():
    """Load the ONNX model once (thread safe). Returns the session or None."""
    global _session, _load_error
    if _session is not None or _load_error:
        return _session
    with _lock:
        if _session is not None or _load_error:
            return _session
        try:
            import numpy  # noqa: F401
            import onnxruntime as ort
            from PIL import Image  # noqa: F401
        except Exception as exc:  # pragma: no cover - depends on the server
            _load_error = f"missing package ({exc}); run: pip install -r requirements-object-detection.txt"
            return None
        if not MODEL_PATH.exists():
            _load_error = f"model file not found: {MODEL_PATH}"
            return None
        try:
            opts = ort.SessionOptions()
            opts.intra_op_num_threads = 2
            _session = ort.InferenceSession(str(MODEL_PATH), sess_options=opts, providers=["CPUExecutionProvider"])
        except Exception as exc:  # pragma: no cover
            _load_error = f"model could not be loaded ({exc})"
    return _session


def status() -> dict:
    ok = _load() is not None
    return {"enabled": ok, "reason": "" if ok else _load_error}


# ---------------------------------------------------------------- picture helpers

def decode(data_url: str):
    from PIL import Image
    raw = data_url.split(",", 1)[1] if data_url.startswith("data:") else data_url
    img = Image.open(io.BytesIO(base64.b64decode(raw)))
    return img.convert("RGB")


def _letterbox(img):
    import numpy as np
    from PIL import Image
    w, h = img.size
    r = min(IMG_SIZE / w, IMG_SIZE / h)
    nw, nh = int(round(w * r)), int(round(h * r))
    canvas = Image.new("RGB", (IMG_SIZE, IMG_SIZE), (114, 114, 114))
    px, py = (IMG_SIZE - nw) // 2, (IMG_SIZE - nh) // 2
    canvas.paste(img.resize((nw, nh), Image.BILINEAR), (px, py))
    arr = np.asarray(canvas, dtype=np.float32) / 255.0
    return arr.transpose(2, 0, 1)[None], r, px, py


def _nms(boxes, scores, iou):
    import numpy as np
    order = scores.argsort()[::-1]
    keep = []
    while order.size:
        i = order[0]
        keep.append(i)
        if order.size == 1:
            break
        xx1 = np.maximum(boxes[i, 0], boxes[order[1:], 0])
        yy1 = np.maximum(boxes[i, 1], boxes[order[1:], 1])
        xx2 = np.minimum(boxes[i, 2], boxes[order[1:], 2])
        yy2 = np.minimum(boxes[i, 3], boxes[order[1:], 3])
        inter = np.clip(xx2 - xx1, 0, None) * np.clip(yy2 - yy1, 0, None)
        a = (boxes[i, 2] - boxes[i, 0]) * (boxes[i, 3] - boxes[i, 1])
        b = (boxes[order[1:], 2] - boxes[order[1:], 0]) * (boxes[order[1:], 3] - boxes[order[1:], 1])
        order = order[1:][inter / (a + b - inter + 1e-9) <= iou]
    return keep


def detect(img) -> dict:
    """YOLOv8 on one PIL picture -> persons / phones / objects (boxes in picture pixels)."""
    import numpy as np
    sess = _load()
    if sess is None:
        return {"persons": [], "phones": [], "objects": []}
    x, r, px, py = _letterbox(img)
    out = sess.run(None, {sess.get_inputs()[0].name: x})[0][0]  # (84, 8400)
    out = out.T
    cls_scores = out[:, 4:]
    cls = cls_scores.argmax(1)
    conf = cls_scores[np.arange(len(cls)), cls]
    m = conf >= INFERENCE_CONF
    out, cls, conf = out[m], cls[m], conf[m]
    if not len(out):
        return {"persons": [], "phones": [], "objects": []}
    cx, cy, bw, bh = out[:, 0], out[:, 1], out[:, 2], out[:, 3]
    boxes = np.stack([cx - bw / 2, cy - bh / 2, cx + bw / 2, cy + bh / 2], 1)
    boxes[:, [0, 2]] = (boxes[:, [0, 2]] - px) / r
    boxes[:, [1, 3]] = (boxes[:, [1, 3]] - py) / r
    W, H = img.size
    boxes[:, [0, 2]] = boxes[:, [0, 2]].clip(0, W - 1)
    boxes[:, [1, 3]] = boxes[:, [1, 3]].clip(0, H - 1)
    persons, phones, objects = [], [], []
    for c in np.unique(cls):
        idx = np.where(cls == c)[0]
        for k in _nms(boxes[idx], conf[idx], NMS_IOU):
            i = idx[k]
            name = COCO[int(c)]
            d = {"bbox": [int(v) for v in boxes[i]], "confidence": round(float(conf[i]), 3), "class_name": name}
            if d["bbox"][2] <= d["bbox"][0] or d["bbox"][3] <= d["bbox"][1]:
                continue
            if c == PERSON_ID and conf[i] >= PERSON_CONF:
                persons.append(d)
            elif c == PHONE_ID and conf[i] >= PHONE_CONF:
                phones.append(d)
                objects.append(d)
            elif (name in ALERT_OBJECTS or name in INFO_OBJECTS) and conf[i] >= OBJECT_MIN.get(name, OBJECT_CONF):
                objects.append(d)
    return {"persons": persons, "phones": phones, "objects": objects}


def _iou(a, b) -> float:
    x1, y1, x2, y2 = max(a[0], b[0]), max(a[1], b[1]), min(a[2], b[2]), min(a[3], b[3])
    inter = max(0, x2 - x1) * max(0, y2 - y1)
    if inter <= 0:
        return 0.0
    ua = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter
    return inter / (ua + 1e-9)


def _inside(inner, outer) -> bool:
    return inner[0] >= outer[0] and inner[1] >= outer[1] and inner[2] <= outer[2] and inner[3] <= outer[3]


def annotate(img, det: dict, title: str = "") -> str:
    """Boxes like the project's drawing.py -> small JPEG data URL (proof photo)."""
    from PIL import ImageDraw
    im = img.copy()
    if im.width > 640:
        s = 640 / im.width
        im = im.resize((640, int(im.height * s)))
    else:
        s = 1.0
    d = ImageDraw.Draw(im)
    colours = {"person": (34, 197, 94), "cell phone": (220, 38, 38)}
    for item in det["persons"] + det["objects"]:
        x1, y1, x2, y2 = [int(v * s) for v in item["bbox"]]
        col = colours.get(item["class_name"], (245, 158, 11))
        d.rectangle([x1, y1, x2, y2], outline=col, width=3)
        label = f"{item['class_name']} {item['confidence']:.2f}"
        d.rectangle([x1, max(0, y1 - 14), x1 + 7 * len(label), y1], fill=col)
        d.text((x1 + 2, max(0, y1 - 13)), label, fill=(255, 255, 255))
    if title:
        d.rectangle([0, 0, im.width, 18], fill=(128, 0, 0))
        d.text((6, 3), title[:90], fill=(255, 255, 255))
    buf = io.BytesIO()
    im.save(buf, "JPEG", quality=62)
    return "data:image/jpeg;base64," + base64.b64encode(buf.getvalue()).decode()


# ---------------------------------------------------------------- alert rules (alert.py)

class AlertState:
    """Per interview: frames in a row per alert + cooldown (like AlertSystem)."""

    def __init__(self):
        self.frames: dict[str, int] = {}
        self.last: dict[str, float] = {}
        self.seen_at = time.time()
        self.counts: dict[str, int] = {}

    def check(self, det: dict, size, look: str = "forward", count_persons: bool = True) -> list[dict]:
        W, H = size
        look = (look or "forward").strip().lower()
        found: dict[str, dict] = {}
        big = [p for p in det["persons"]
               if (p["bbox"][2] - p["bbox"][0]) >= MIN_BOX_PX and (p["bbox"][3] - p["bbox"][1]) >= MIN_BOX_PX
               and (p["bbox"][2] - p["bbox"][0]) * (p["bbox"][3] - p["bbox"][1]) >= MIN_PERSON_AREA * W * H]
        # phone: overlapping / inside a person, or a clear phone when no person box was found (close-up camera)
        phone = None
        for ph in det["phones"]:
            near = any(_iou(p["bbox"], ph["bbox"]) > IOU_THRESHOLD or _inside(ph["bbox"], p["bbox"]) for p in big)
            if near or not big or ph["confidence"] >= 0.5:
                phone = ph
                break
        if phone:
            if look not in ("forward", "center", ""):
                found["phone_detected"] = {"level": "HIGH", "message": f"Phone + Looking {look.title()}", "conf": phone["confidence"]}
            else:
                found["phone_detected"] = {"level": "HIGH", "message": "Phone Detected", "conf": phone["confidence"]}
        if count_persons and len(big) >= 2:
            found["multiple_faces"] = {"level": "HIGH", "message": f"Extra person ({len(big)} persons in view)", "conf": max(p["confidence"] for p in big)}
        # v83: without the zoom the picture is the whole meeting window: the candidate's SHARED SCREEN / other tiles
        # look like a "tv" / "laptop" there -> only a book counts then
        objs = [o for o in det["objects"] if o["class_name"] in ALERT_OBJECTS
                and (count_persons or o["class_name"] == "book")]
        if objs:
            best = max(objs, key=lambda o: o["confidence"])
            names = sorted({ALERT_OBJECTS[o["class_name"]] for o in objs})
            found["object_detected"] = {"level": "MEDIUM", "message": " + ".join(names), "conf": best["confidence"]}
        # temporal smoothing + cooldown
        now = time.time()
        out = []
        for key in list(self.frames):
            if key not in found:
                self.frames.pop(key, None)
        for key, a in found.items():
            self.frames[key] = self.frames.get(key, 0) + 1
            if self.frames[key] < MIN_FRAMES:
                continue
            if now - self.last.get(key, 0) < COOLDOWN_S:
                continue
            self.last[key] = now
            self.counts[key] = self.counts.get(key, 0) + 1
            out.append({"type": key, **a})
        self.seen_at = now
        return out


_states: dict[str, AlertState] = {}
_states_lock = threading.Lock()


def state_for(key: str) -> AlertState:
    with _states_lock:
        now = time.time()
        for k in [k for k, s in _states.items() if now - s.seen_at > 3 * 3600]:
            _states.pop(k, None)
        if key not in _states:
            _states[key] = AlertState()
        return _states[key]


def check_picture(key: str, data_url: str, look: str = "forward", count_persons: bool = True) -> dict:
    """One picture from a browser -> detections, new alerts (with a proof photo)."""
    st = status()
    if not st["enabled"]:
        return {"enabled": False, "reason": st["reason"], "alerts": []}
    img = decode(data_url)
    det = detect(img)
    state = state_for(key)
    alerts = state.check(det, img.size, look, count_persons)
    for a in alerts:
        a["image"] = annotate(img, det, f"{a['message']} ({a['conf']:.2f})")
    return {
        "enabled": True,
        "persons": len(det["persons"]),
        "phones": len(det["phones"]),
        "objects": [{"name": o["class_name"], "confidence": o["confidence"]} for o in det["objects"]],
        "alerts": alerts,
        "counts": dict(state.counts),
    }


def reset(key: str) -> None:
    with _states_lock:
        _states.pop(key, None)


__all__ = ["check_picture", "status", "detect", "decode", "annotate", "AlertState", "reset"]


def _selftest() -> Any:  # pragma: no cover - manual check
    print(status())
