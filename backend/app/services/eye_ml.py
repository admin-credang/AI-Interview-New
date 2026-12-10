"""
ML EYE MOVEMENT DETECTION - RANDOM FOREST  (port of ML_Eye_Movement_RF)
=======================================================================

What the original project does, and what this file keeps:
  * 22 eye features per camera frame (iris position inside each eye, eye
    openness, head angles, face position / size). The browser computes them
    with the SAME formulas (src/services/eyeFeatures.js / live-guard
    eyeFeatures.js) from the MediaPipe face landmarks.
  * A Random Forest CLASSIFIER (9 directions) and a Random Forest REGRESSOR
    (X, Y in cm on the screen, centre = 0,0, up = negative Y) trained on the
    person's OWN calibration (dots at known positions). The project's saved
    models were trained on its author's eyes only (3 sessions, accuracy 0.54)
    and cannot be used for other people, so every candidate gets a small model
    of their own from a short dot calibration.
  * Live prediction exactly like predictor.py: class probabilities averaged
    over 7 frames, X / Y smoothed with a One Euro filter, clipped to the
    screen; blinks hold the last prediction (status "Held").
  * The RepeatedReadingTracker (repeated_reading_tracker.py) unchanged:
    CENTER -> ZONE -> CENTER occurrences, compared with the previous occurrence
    of the same zone 5-300 s later; MATCH = |dX| <= 2 and |dY| <= 2 and
    |dDistance| <= 2 cm -> flag RAISED.
  * Everything the project's PDF shows (summary, direction counts, model
    validation, training info, comparisons, evidence, occurrences, live
    prediction records) is returned by summary() for the reports.

Needs scikit-learn + numpy (app/ml/requirements-eye-ml.txt). Without them every
call answers {"enabled": False} and the interview goes on.
"""

from __future__ import annotations

import math
import threading
import time
from collections import deque
from datetime import datetime, timezone
from math import hypot

FEATURE_COLUMNS = (
    [f"left_{n}" for n in ("iris_h", "iris_v", "iris_lid_v", "ear", "open_mid", "iris_r")]
    + [f"right_{n}" for n in ("iris_h", "iris_v", "iris_lid_v", "ear", "open_mid", "iris_r")]
    + ["mean_iris_h", "mean_iris_v", "mean_iris_lid_v", "mean_ear",
       "head_yaw", "head_pitch", "head_roll", "face_x", "face_y", "face_scale"]
)
N_FEATURES = len(FEATURE_COLUMNS)  # 22
DIRECTIONS = ["TOP_LEFT", "TOP", "TOP_RIGHT", "LEFT", "CENTER", "RIGHT", "BOTTOM_LEFT", "BOTTOM", "BOTTOM_RIGHT"]
_GRID = [["TOP_LEFT", "TOP", "TOP_RIGHT"], ["LEFT", "CENTER", "RIGHT"], ["BOTTOM_LEFT", "BOTTOM", "BOTTOM_RIGHT"]]

SCREEN_W_CM = 30.0
SCREEN_H_CM = 19.0
PROB_SMOOTHING_FRAMES = 7
ONE_EURO_MIN_CUTOFF, ONE_EURO_BETA, ONE_EURO_D_CUTOFF = 0.8, 0.3, 1.0
LOST_RESET_S = 0.5
BLINK_HOLD_S = 0.6
RF_TREES = 100            # project: 200 (fewer for a fast per-candidate fit)
MIN_TRAIN_SAMPLES = 40
MIN_TRAIN_TARGETS = 5
MAX_RECORDS = 1200        # live prediction records kept for the report (the project keeps every frame)


def _zone_index(v, size):
    third = size / 6.0
    return 0 if v < -third else 2 if v > third else 1


def direction_from_cm(x, y, w=SCREEN_W_CM, h=SCREEN_H_CM) -> str:
    return _GRID[_zone_index(y, h)][_zone_index(x, w)]


def status() -> dict:
    try:
        import numpy  # noqa: F401
        import sklearn  # noqa: F401
        return {"enabled": True, "reason": "", "sklearn": sklearn.__version__}
    except Exception as exc:  # pragma: no cover - depends on the server
        return {"enabled": False, "reason": f"missing package ({exc}); run: pip install -r app/ml/requirements-eye-ml.txt"}


class OneEuroFilter:
    """Casiez et al. 2012 (same as the project's predictor.py)."""

    def __init__(self):
        self.reset()

    def reset(self):
        self._x = self._dx = self._t = None

    @staticmethod
    def _alpha(cutoff, dt):
        tau = 1.0 / (2 * math.pi * cutoff)
        return 1.0 / (1.0 + tau / dt)

    def __call__(self, x, t):
        if self._t is None:
            self._x, self._dx, self._t = x, 0.0, t
            return x
        dt = max(t - self._t, 1e-3)
        dx = (x - self._x) / dt
        a_d = self._alpha(ONE_EURO_D_CUTOFF, dt)
        self._dx = a_d * dx + (1 - a_d) * self._dx
        a = self._alpha(ONE_EURO_MIN_CUTOFF + ONE_EURO_BETA * abs(self._dx), dt)
        self._x = a * x + (1 - a) * self._x
        self._t = t
        return self._x


class RepeatedReadingTracker:
    """repeated_reading_tracker.py of the project, unchanged rules."""

    def __init__(self, x_tol=2.0, y_tol=2.0, d_tol=2.0, min_gap=5.0, max_gap=300.0):
        self.x_tolerance, self.y_tolerance, self.distance_tolerance = x_tol, y_tol, d_tol
        self.min_gap, self.max_gap = min_gap, max_gap
        self.current = None
        self.occurrences: list[dict] = []
        self.comparisons: list[dict] = []
        self.previous_by_zone: dict = {}
        self.occurrence_counts: dict = {}
        self.next_id = 1
        self.waiting_for_zone = False

    def _finish(self, ts):
        item, self.current = self.current, None
        if not item or not item["xs"]:
            return None
        n = len(item["xs"])
        x, y = sum(item["xs"]) / n, sum(item["ys"]) / n
        zone = item["zone"]
        num = self.occurrence_counts.get(zone, 0) + 1
        self.occurrence_counts[zone] = num
        occ = {"id": self.next_id, "zone": zone, "number": num, "x_cm": round(x, 2), "y_cm": round(y, 2),
               "distance_cm": round(hypot(x, y), 2), "start_time": item["start"], "end_time": ts,
               "duration_s": round(ts - item["start"], 2), "samples": n, "status": "RECORDED", "tag": item.get("tag")}
        self.next_id += 1
        self.occurrences.append(occ)
        prev = self.previous_by_zone.get(zone)
        cmp = None
        if prev is not None:
            gap = occ["start_time"] - prev["end_time"]
            if self.min_gap <= gap <= self.max_gap:
                dx, dy = abs(occ["x_cm"] - prev["x_cm"]), abs(occ["y_cm"] - prev["y_cm"])
                dd = abs(occ["distance_cm"] - prev["distance_cm"])
                matched = dx <= self.x_tolerance and dy <= self.y_tolerance and dd <= self.distance_tolerance
                cmp = {"id": occ["id"], "zone": zone, "first": dict(prev), "second": dict(occ), "dx_cm": round(dx, 2),
                       "dy_cm": round(dy, 2), "distance_difference_cm": round(dd, 2), "gap_s": round(gap, 2),
                       "result": "MATCH" if matched else "NO MATCH", "flag": "RAISED" if matched else "NOT RAISED"}
                self.comparisons.append(cmp)
        self.previous_by_zone[zone] = occ
        return cmp

    def update(self, x, y, direction, ts, tag=None):
        """Returns a new comparison (dict) when one was made, else None."""
        if x is None or y is None or direction is None:
            return None
        if direction == "CENTER":
            done = self._finish(ts) if self.current is not None else None
            self.waiting_for_zone = True
            return done
        if self.current is None:
            if not self.waiting_for_zone:
                return None
            self.current = {"zone": direction, "start": ts, "xs": [], "ys": [], "tag": tag}
            self.waiting_for_zone = False
        elif self.current["zone"] != direction:
            self.current = None
            self.waiting_for_zone = False
            return None
        self.current["xs"].append(float(x))
        self.current["ys"].append(float(y))
        return None

    def summary(self):
        total = len(self.comparisons)
        m = sum(c["result"] == "MATCH" for c in self.comparisons)
        return {"total_comparisons": total, "match": m, "no_match": total - m, "x_tolerance_cm": self.x_tolerance,
                "y_tolerance_cm": self.y_tolerance, "distance_tolerance_cm": self.distance_tolerance,
                "min_gap_s": self.min_gap, "max_gap_s": self.max_gap}


class EyeMLSession:
    def __init__(self, screen_w=SCREEN_W_CM, screen_h=SCREEN_H_CM):
        self.w, self.h = float(screen_w or SCREEN_W_CM), float(screen_h or SCREEN_H_CM)
        self.clf = self.reg = None
        self.classes: list[str] = []
        self.metrics: dict = {}
        self.training: dict = {}
        self.lock = threading.Lock()
        self.reset_live()
        self.seen_at = time.time()

    def reset_live(self):
        self._probs = deque(maxlen=PROB_SMOOTHING_FRAMES)
        self._fx, self._fy = OneEuroFilter(), OneEuroFilter()
        self.tracker = RepeatedReadingTracker()
        self.frames = self.valid = self.failures = 0
        self.fail_by: dict = {}
        self.dir_counts = {d: 0 for d in DIRECTIONS}
        self.records: deque = deque(maxlen=MAX_RECORDS)
        self.first_t = self.last_t = None
        self._last_pred = None
        self._last_ok_t = None
        self._lost_since = None
        self._last_rec_t = -1e9
        self.live = None  # latest prediction (live screen map)

    # ------------------------------------------------------------ training (calibration dots)
    def train(self, samples: list[dict]) -> dict:
        import numpy as np
        import sklearn
        from sklearn.ensemble import RandomForestClassifier, RandomForestRegressor
        from sklearn.metrics import accuracy_score, f1_score, precision_score, recall_score
        from sklearn.model_selection import GroupKFold, LeaveOneGroupOut

        rows = [s for s in samples if isinstance(s.get("f"), list) and len(s["f"]) == N_FEATURES
                and all(isinstance(v, (int, float)) and math.isfinite(v) for v in s["f"])]
        if len(rows) < MIN_TRAIN_SAMPLES:
            raise ValueError(f"only {len(rows)} usable calibration frames (need {MIN_TRAIN_SAMPLES})")
        X = np.array([r["f"] for r in rows], float)
        xy = np.array([[float(r["x"]), float(r["y"])] for r in rows], float)
        groups = np.array([int(r.get("target", 0)) for r in rows])
        if len(set(groups.tolist())) < MIN_TRAIN_TARGETS:
            raise ValueError("too few calibration dots were seen")
        labels = np.array([direction_from_cm(x, y, self.w, self.h) for x, y in xy])

        clf_p = dict(n_estimators=RF_TREES, min_samples_leaf=3, max_features="sqrt", class_weight="balanced",
                     n_jobs=1, random_state=42)
        reg_p = dict(n_estimators=RF_TREES, min_samples_leaf=3, max_features=0.6, n_jobs=1, random_state=42)

        # validation like the project: leave the calibration dot (group) out
        n_groups = len(set(groups.tolist()))
        split = LeaveOneGroupOut() if n_groups <= 10 else GroupKFold(n_splits=5)
        yt, yp, xt, xp = [], [], [], []
        for tr, te in split.split(X, labels, groups):
            if len(set(labels[tr].tolist())) < 2:
                continue
            c = RandomForestClassifier(**{**clf_p, "n_estimators": 40}).fit(X[tr], labels[tr])
            r = RandomForestRegressor(**{**reg_p, "n_estimators": 40}).fit(X[tr], xy[tr])
            yt += labels[te].tolist(); yp += c.predict(X[te]).tolist()
            xt += xy[te].tolist(); xp += r.predict(X[te]).tolist()
        m = {"validation": f"Leave-one-calibration-dot-out ({n_groups} dots)" if n_groups <= 10
             else f"GroupKFold by calibration dot (5 folds, {n_groups} dots)"}
        if yt:
            m.update({"accuracy": float(accuracy_score(yt, yp)),
                      "precision_macro": float(precision_score(yt, yp, average="macro", zero_division=0)),
                      "recall_macro": float(recall_score(yt, yp, average="macro", zero_division=0)),
                      "f1_macro": float(f1_score(yt, yp, average="macro", zero_division=0)),
                      "clf_samples": len(yt)})
            t, p = np.array(xt), np.array(xp)
            err = np.linalg.norm(p - t, axis=1)
            dir_t = [direction_from_cm(a, b, self.w, self.h) for a, b in t]
            dir_p = [direction_from_cm(a, b, self.w, self.h) for a, b in p]
            m.update({"mae_x_cm": float(np.mean(np.abs(p[:, 0] - t[:, 0]))),
                      "mae_y_cm": float(np.mean(np.abs(p[:, 1] - t[:, 1]))),
                      "rmse_x_cm": float(np.sqrt(np.mean((p[:, 0] - t[:, 0]) ** 2))),
                      "rmse_y_cm": float(np.sqrt(np.mean((p[:, 1] - t[:, 1]) ** 2))),
                      "mean_distance_error_cm": float(err.mean()),
                      "median_distance_error_cm": float(np.median(err)),
                      "p90_distance_error_cm": float(np.percentile(err, 90)),
                      "direction_accuracy_from_xy": float(np.mean(np.array(dir_t) == np.array(dir_p))),
                      "reg_samples": len(t)})
        clf = RandomForestClassifier(**clf_p).fit(X, labels)
        reg = RandomForestRegressor(**reg_p).fit(X, xy)
        with self.lock:
            self.clf, self.reg, self.classes = clf, reg, [str(c) for c in clf.classes_]
            self.metrics = m
            self.training = {"samples": len(rows), "targets": n_groups, "screen": f"{self.w:.1f} x {self.h:.1f} cm",
                             "sklearn": sklearn.__version__,
                             "created": datetime.now(timezone.utc).isoformat(timespec="seconds")}
            self.reset_live()
        return {"ok": True, "metrics": m, "training": self.training}

    # ------------------------------------------------------------ live frames
    def frames_in(self, batch: list[dict]) -> list[dict]:
        """batch: [{t: ms, status: "OK"|"BLINK"|..., f: [22] | None, tag}] -> new comparisons."""
        import numpy as np
        if self.clf is None:
            return []
        out = []
        with self.lock:
            for fr in batch:
                t = float(fr.get("t") or 0) / 1000.0
                st = str(fr.get("status") or "OK").upper()
                f = fr.get("f")
                self.frames += 1
                self.first_t = t if self.first_t is None else self.first_t
                self.last_t = t
                pred, held = None, False
                ok = st == "OK" and isinstance(f, list) and len(f) == N_FEATURES and all(
                    isinstance(v, (int, float)) and math.isfinite(v) for v in f)
                if ok:
                    x = np.asarray(f, float).reshape(1, -1)
                    self._probs.append(self.clf.predict_proba(x)[0])
                    mp_ = np.mean(self._probs, axis=0)
                    k = int(np.argmax(mp_))
                    rx, ry = (float(v) for v in self.reg.predict(x)[0])
                    sx, sy = self._fx(rx, t), self._fy(ry, t)
                    sx = max(-self.w / 2, min(self.w / 2, sx))
                    sy = max(-self.h / 2, min(self.h / 2, sy))
                    pred = {"x": sx, "y": sy, "dir": self.classes[k], "conf": float(mp_[k]), "raw": (rx, ry)}
                    self._last_pred, self._last_ok_t, self._lost_since = pred, t, None
                    self.valid += 1
                    self.dir_counts[pred["dir"]] = self.dir_counts.get(pred["dir"], 0) + 1
                else:
                    self._lost_since = self._lost_since or t
                    if st == "BLINK" and self._last_pred and self._last_ok_t is not None and t - self._last_ok_t < BLINK_HOLD_S:
                        pred, held = self._last_pred, True
                    else:
                        self.failures += 1
                        self.fail_by[st] = self.fail_by.get(st, 0) + 1
                    if t - self._lost_since > LOST_RESET_S:
                        self._probs.clear(); self._fx.reset(); self._fy.reset(); self._last_pred = None
                if ok and pred is not None:
                    cmp = self.tracker.update(pred["x"], pred["y"], pred["dir"], t, fr.get("tag"))
                    if cmp:
                        out.append(cmp)
                # live prediction records (the project keeps every frame; here at most ~4 per second)
                if t - self._last_rec_t >= 0.25 or held or not ok:
                    self._last_rec_t = t
                    self.records.append({"t": round(t * 1000), "status": "Held" if held else ("Detected" if ok else st),
                                         "dir": pred["dir"] if pred else None,
                                         "x": round(pred["x"], 2) if pred else None,
                                         "y": round(pred["y"], 2) if pred else None,
                                         "conf": round(pred["conf"], 2) if pred else None,
                                         "tag": fr.get("tag")})
            self.live = ({"dir": pred["dir"], "x": round(pred["x"], 2), "y": round(pred["y"], 2),
                          "conf": round(pred["conf"], 2), "raw_x": round(pred["raw"][0], 2), "raw_y": round(pred["raw"][1], 2),
                          "held": held} if pred else None) if batch else self.live
        self.seen_at = time.time()
        return out

    # ------------------------------------------------------------ report data
    def summary(self, records: int = 400) -> dict:
        with self.lock:
            tot = sum(self.dir_counts.values())
            recs = list(self.records)
            if len(recs) > records:  # spread over the whole interview
                step = len(recs) / records
                recs = [recs[int(i * step)] for i in range(records)]
            return {
                "trained": self.clf is not None,
                "screen_cm": [self.w, self.h],
                "frames": self.frames, "valid": self.valid, "failures": self.failures, "fail_by": dict(self.fail_by),
                "duration_s": round((self.last_t - self.first_t), 1) if self.first_t is not None else 0,
                "started_ms": round(self.first_t * 1000) if self.first_t else None,
                "ended_ms": round(self.last_t * 1000) if self.last_t else None,
                "directions": [{"dir": d, "n": self.dir_counts.get(d, 0),
                                "pct": round(100 * self.dir_counts.get(d, 0) / tot, 2) if tot else 0} for d in DIRECTIONS],
                "detected": sum(1 for d in DIRECTIONS if self.dir_counts.get(d)),
                "tracker": self.tracker.summary(),
                "comparisons": self.tracker.comparisons[-60:],
                "occurrences": self.tracker.occurrences[-150:],
                "metrics": dict(self.metrics), "training": dict(self.training),
                "records": recs, "records_total": len(self.records),
            }


_sessions: dict[str, EyeMLSession] = {}
_slock = threading.Lock()


def session(key: str, create=False, screen_w=None, screen_h=None) -> EyeMLSession | None:
    with _slock:
        now = time.time()
        for k in [k for k, s in _sessions.items() if now - s.seen_at > 4 * 3600]:
            _sessions.pop(k, None)
        s = _sessions.get(key)
        if s is None and create:
            s = _sessions[key] = EyeMLSession(screen_w, screen_h)
        elif s is not None and create and (screen_w or screen_h):
            s.w, s.h = float(screen_w or s.w), float(screen_h or s.h)
        return s


def train(key: str, samples: list[dict], screen_w=None, screen_h=None) -> dict:
    st = status()
    if not st["enabled"]:
        return {"enabled": False, "reason": st["reason"]}
    s = session(key, create=True, screen_w=screen_w, screen_h=screen_h)
    try:
        return {"enabled": True, **s.train(samples)}
    except ValueError as exc:
        return {"enabled": True, "ok": False, "reason": str(exc)}


def frames(key: str, batch: list[dict], want_summary=False) -> dict:
    s = session(key)
    if s is None or s.clf is None:
        return {"enabled": status()["enabled"], "trained": False, "matches": []}
    new = s.frames_in(batch or [])
    out = {"enabled": True, "trained": True,
           "matches": [c for c in new if c["result"] == "MATCH"], "compared": len(new), "live": s.live}
    if want_summary:
        out["summary"] = s.summary()
    return out


def summary(key: str) -> dict | None:
    s = session(key)
    return s.summary() if s else None
