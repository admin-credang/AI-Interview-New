"""
READ-OUT VOICE CHECK for AI interview answers
=============================================

The same analysis the Live Interview Guard uses (live_guard/audio_analysis):
for each FINAL answer recording it measures HOW the answer was spoken -
pitch variation, pauses, phrase rhythm - and combines that with the
wording (um / uh, self-corrections, repeats, written-style linking words)
into a read-out score:

    READ_LIKE  - sounds read out (e.g. an AI-written answer read aloud)
    MIXED
    NATURAL    - sounds like the candidate thinking and speaking

The result goes into the Human / AI flag (answers check) and the
per-question Human / AI column.

It runs in a background thread after the transcript is returned, so the
candidate never waits for it. It needs the optional audio packages of the
Live Interview Guard (pip install -r requirements-live-guard.txt); when
they are missing it silently does nothing. Audio is never stored.
"""

from __future__ import annotations

import logging
import os
import re
import threading

logger = logging.getLogger(__name__)

MIN_SECONDS = 4.0


def available() -> bool:
    try:
        import av  # noqa: F401
        import librosa  # noqa: F401
        import numpy  # noqa: F401
    except Exception:
        return False
    return True


def analyse(audio_bytes: bytes, suffix: str, transcript: str) -> dict | None:
    """-> live-guard style judgement for ONE answer, or None."""

    from app.live_guard import audio_analysis as aa

    path = aa.save_upload(audio_bytes, suffix=suffix or ".webm")
    try:
        y = aa.decode(path)
    finally:
        try:
            os.remove(path)
        except OSError:
            pass

    sr = 16000
    duration = len(y) / sr
    if duration < MIN_SECONDS:
        return None

    pro = aa.prosody(y, sr)
    # the transcript has no word timings: speaking-speed steadiness is
    # skipped, everything else (pitch, rhythm, pauses, wording) is used
    words = [
        {"word": w, "start": 0.0, "end": 0.0}
        for w in re.findall(r"[A-Za-z']+", transcript or "")
    ]
    result = aa.judge(transcript or "", words, pro, 0.0, 0.0)
    result.pop("transcript", None)
    result["duration"] = round(duration, 1)

    # two different voices in this answer?
    try:
        result.update(speaker_check(y, sr))
    except Exception:
        logger.exception("Speaker check skipped")

    return result


def store(session_id, question: int, result: dict) -> None:
    from app.database import SessionLocal
    from app.models.session_review import SessionReview

    db = SessionLocal()
    try:
        review = (
            db.query(SessionReview)
            .filter(SessionReview.session_id == session_id)
            .first()
        )
        if review is None:
            review = SessionReview(session_id=session_id)
            db.add(review)

        data = dict(review.voice_answers or {})
        key = str(question)
        old = data.get(key) or {}
        # a follow-up shares the main question number: keep the longest
        if (result.get("duration") or 0) >= (old.get("duration") or 0):
            data[key] = result
            review.voice_answers = data
            db.commit()
    except Exception:
        db.rollback()
        logger.exception("Read-out voice result not saved")
    finally:
        db.close()


def analyse_in_background(
    audio_bytes: bytes,
    suffix: str,
    transcript: str,
    session_id,
    question: int,
) -> bool:
    """Starts the analysis; returns False when it cannot run here."""

    if not available():
        return False

    def run():
        try:
            result = analyse(audio_bytes, suffix, transcript)
            if result:
                store(session_id, question, result)
        except Exception:
            logger.exception("Read-out voice analysis failed")

    threading.Thread(target=run, daemon=True).start()
    return True


# ---------------------------------------------------------
# TWO VOICES IN ONE ANSWER  (speaker check)
# ---------------------------------------------------------
# Every stretch of speech (between pauses) gets its median pitch. One
# person stays in one pitch range; a second voice with a clearly
# different range (a woman + a man, a helper, or an AI voice played next
# to the candidate) forms a second group.
#
# Honest limit: two voices with nearly the same pitch range (e.g. two
# men with similar voices) are NOT told apart by this check - the
# lip-sync check covers part of that.

MIN_SEGMENT_S = 0.4
TWO_VOICE_GAP_ST = 8.0        # semitones between the two pitch groups
TWO_VOICE_MIN_SHARE = 0.06    # second voice >= 6% of the speech ...
TWO_VOICE_MIN_SECONDS = 1.0   # ... and at least 1 s
TWO_VOICE_SEPARATION = 3.0    # gap must be >= 3x the spread inside groups


def two_groups(values, weights) -> dict | None:
    """Weighted 1-D 2-means. -> {gap, share, spread, minority_weight}"""

    import numpy as np

    v = np.asarray(values, dtype=float)
    w = np.asarray(weights, dtype=float)
    if len(v) < 2 or w.sum() <= 0:
        return None

    lo, hi = float(v.min()), float(v.max())
    if hi - lo < 1e-6:
        return {"gap": 0.0, "share": 0.0, "spread": 0.0, "minority_weight": 0.0}

    c = np.array([lo, hi])
    for _ in range(30):
        lab = (np.abs(v - c[1]) < np.abs(v - c[0])).astype(int)
        new = np.array([
            np.average(v[lab == k], weights=w[lab == k]) if (lab == k).any() else c[k]
            for k in (0, 1)
        ])
        if np.allclose(new, c):
            break
        c = new

    lab = (np.abs(v - c[1]) < np.abs(v - c[0])).astype(int)
    spread = float(np.sqrt(sum(
        (w[lab == k] * (v[lab == k] - c[k]) ** 2).sum() for k in (0, 1)
    ) / w.sum()))
    minority = min(w[lab == 0].sum(), w[lab == 1].sum())

    return {
        "gap": float(abs(c[1] - c[0])),
        "share": float(minority / w.sum()),
        "spread": spread,
        "minority_weight": float(minority),
    }


def is_two_voices(groups: dict | None, minority_seconds: float) -> bool:
    if not groups:
        return False
    return (
        groups["gap"] >= TWO_VOICE_GAP_ST
        and groups["share"] >= TWO_VOICE_MIN_SHARE
        and minority_seconds >= TWO_VOICE_MIN_SECONDS
        and groups["gap"] >= TWO_VOICE_SEPARATION * max(groups["spread"], 0.5)
    )


def speaker_check(y, sr: int = 16000) -> dict:
    """-> {speakers: 1|2|None, second_voice_share, pitch_gap_st}"""

    import librosa
    import numpy as np

    out = {"speakers": None, "second_voice_share": 0.0, "pitch_gap_st": None}

    hop = 320
    f0, voiced, _ = librosa.pyin(y, fmin=70, fmax=400, sr=sr,
                                 frame_length=1024, hop_length=hop)
    st = np.where(voiced & ~np.isnan(f0),
                  12 * np.log2(np.nan_to_num(f0, nan=100.0) / 100.0), np.nan)

    values, weights = [], []
    for start, end in librosa.effects.split(y, top_db=30, frame_length=1024, hop_length=256):
        if (end - start) / sr < MIN_SEGMENT_S:
            continue
        seg = st[start // hop: end // hop + 1]
        seg = seg[np.isfinite(seg)]
        if len(seg) >= 5:
            values.append(float(np.median(seg)))
            weights.append((end - start) / sr)

    if len(values) < 4:
        return out

    groups = two_groups(values, weights)
    two = is_two_voices(groups, groups["minority_weight"] if groups else 0.0)
    out.update({
        "speakers": 2 if two else 1,
        "second_voice_share": round(groups["share"], 2) if two else 0.0,
        "pitch_gap_st": round(groups["gap"], 1),
    })
    return out
