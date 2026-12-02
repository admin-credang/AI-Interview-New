"""Live Interview Guard - deep audio analysis on the server (Python).

The browser tool uploads the CANDIDATE's audio once, when the interviewer presses
"End & generate report", together with the time window of every answer. This module:

  * transcribes it with faster-whisper (bigger model than the browser can run, word timestamps,
    keeps "um / uh" so hesitations are visible),
  * measures HOW each answer was spoken with librosa: pitch variation, pauses, speaking-rate
    steadiness, rhythm of the voiced phrases,
  * combines that with the wording (fillers, repeats, written-style linking words) into a
    "read-out score" per answer: READ_LIKE / MIXED / NATURAL.

The audio file is deleted as soon as the analysis is done; nothing is stored.
Everything here is an indicator for the interviewer, never proof.

Install (once, in the backend environment):
    pip install -r requirements-live-guard.txt
Settings (backend/.env, optional):
    LIVE_GUARD_WHISPER_MODEL=small        # tiny / base / small / medium / large-v3 (bigger = better, slower)
    LIVE_GUARD_WHISPER_DEVICE=cpu         # cpu or cuda
    LIVE_GUARD_WHISPER_COMPUTE=int8       # int8 for CPU, float16 for a GPU
"""

from __future__ import annotations

import json
import os
import re
import statistics
import tempfile
import threading
import time
from typing import Any

FILLERS = {"um", "umm", "uh", "uhh", "uhm", "hmm", "hm", "er", "erm", "ah", "eh", "mm"}
SELF_FIX = re.compile(r"\b(sorry|i mean|no wait|let me think|what i mean|basically)\b", re.I)
FORMAL = re.compile(
    r"\b(which|whereby|such as|including|in order to|due to|therefore|however|whereas|furthermore|moreover|"
    r"additionally|in addition|as a result|consequently|is (?:used|called|known|defined|considered) (?:to|as)|"
    r"(?:enables|allows|helps|ensures|provides) (?:computers|users|developers|the model|systems|businesses))\b",
    re.I,
)
# keep hesitations in the transcript (Whisper drops them unless the prompt contains some)
FILLER_PROMPT = "Umm, let me think like, hmm... Okay, so, uh, I think it is, um, like this."

_model = None
_model_name = None
_lock = threading.Lock()


class AnalysisUnavailable(Exception):
    """The Python audio packages are not installed / the model cannot be loaded."""


def install_hint(exc: Exception | None = None) -> str:
    """What exactly is missing, and the command for THIS Python (the backend may run in a venv)."""
    import sys
    why = f" ({type(exc).__name__}: {str(exc)[:160]})" if exc else ""
    dll = " On Windows also install the 'Microsoft Visual C++ Redistributable (x64)'." if exc and "dll" in str(exc).lower() else ""
    return f"Server audio analysis is not installed in the backend's Python{why}. Run: \"{sys.executable}\" -m pip install -r requirements-live-guard.txt and restart the backend.{dll}"


def check_install() -> dict:
    """Imports exactly what the analysis uses. -> {available, missing[], python, detail}"""
    import importlib
    import sys
    missing, detail = [], ""
    for mod, pkg in (("faster_whisper", "faster-whisper"), ("ctranslate2", "faster-whisper"), ("av", "av"), ("librosa", "librosa"), ("soundfile", "soundfile")):
        try:
            importlib.import_module(mod)
        except Exception as exc:
            if pkg not in missing:
                missing.append(pkg)
            detail = detail or f"{mod}: {type(exc).__name__}: {str(exc)[:160]}"
    out = {"available": not missing, "missing": missing, "python": sys.executable, "model": os.getenv("LIVE_GUARD_WHISPER_MODEL", "small")}
    if missing:
        out["detail"] = install_hint(Exception(detail))
    return out


def _load_model():
    global _model, _model_name
    with _lock:
        if _model is not None:
            return _model
        try:
            from faster_whisper import WhisperModel
        except Exception as exc:  # pragma: no cover - depends on the server install (ImportError, or a DLL error on Windows)
            raise AnalysisUnavailable(install_hint(exc)) from exc
        name = os.getenv("LIVE_GUARD_WHISPER_MODEL", "small")
        device = os.getenv("LIVE_GUARD_WHISPER_DEVICE", "cpu")
        compute = os.getenv("LIVE_GUARD_WHISPER_COMPUTE", "int8" if device == "cpu" else "float16")
        try:
            _model = WhisperModel(name, device=device, compute_type=compute)
        except Exception as exc:  # pragma: no cover
            raise AnalysisUnavailable(f"Could not load the Whisper model '{name}' (the first run downloads it from huggingface.co - check the internet / proxy of the backend): {str(exc)[:200]}") from exc
        _model_name = name
        return _model


def decode(path: str, sr: int = 16000):
    """Any browser recording (webm / ogg / mp4 / wav) -> mono float32 numpy array at 16 kHz (PyAV, no system ffmpeg needed)."""
    import numpy as np
    try:
        import av
    except Exception as exc:  # pragma: no cover
        raise AnalysisUnavailable(install_hint(exc)) from exc
    # own PyAV loop (works with every PyAV version; faster-whisper's helper breaks on PyAV 14+)
    chunks = []
    with av.open(path) as container:
        stream = next((st for st in container.streams if st.type == "audio"), None)
        if stream is None:
            raise ValueError("no audio stream")
        resampler = av.audio.resampler.AudioResampler(format="s16", layout="mono", rate=sr)
        for frame in container.decode(stream):
            for out in resampler.resample(frame) or []:
                chunks.append(out.to_ndarray().reshape(-1))
        for out in resampler.resample(None) or []:
            chunks.append(out.to_ndarray().reshape(-1))
    if not chunks:
        return np.zeros(0, dtype=np.float32)
    return (np.concatenate(chunks).astype(np.float32) / 32768.0)


def transcribe(audio, language: str | None):
    """-> list of {word, start, end} for the whole recording."""
    model = _load_model()
    segments, _info = model.transcribe(
        audio,
        language=language or None,
        word_timestamps=True,
        vad_filter=False,
        condition_on_previous_text=False,
        initial_prompt=FILLER_PROMPT,
        beam_size=5,
    )
    words = []
    for seg in segments:
        for w in seg.words or []:
            words.append({"word": w.word.strip(), "start": float(w.start), "end": float(w.end)})
    return words


# ---------------------------------------------------------------- prosody (librosa)

def prosody(y, sr: int = 16000) -> dict[str, Any]:
    """Pauses, rhythm and pitch of one answer."""
    import librosa
    import numpy as np

    out: dict[str, Any] = {"duration": round(len(y) / sr, 1)}
    if len(y) < sr * 2:
        return out
    intervals = librosa.effects.split(y, top_db=30, frame_length=1024, hop_length=256)
    voiced = [(s / sr, e / sr) for s, e in intervals if (e - s) / sr >= 0.12]
    if not voiced:
        return out
    lens = [e - s for s, e in voiced]
    gaps = [voiced[i + 1][0] - voiced[i][1] for i in range(len(voiced) - 1)]
    speech = sum(lens)
    span = voiced[-1][1] - voiced[0][0]
    out["phrases"] = len(voiced)
    out["pause_ratio"] = round(max(0.0, 1 - speech / span), 2) if span > 0 else 0.0
    out["long_pauses"] = sum(1 for g in gaps if g >= 1.0)
    out["max_pause"] = round(max(gaps), 1) if gaps else 0.0
    if len(lens) >= 4:
        m = statistics.mean(lens)
        out["rhythm_cv"] = round(statistics.pstdev(lens) / m, 2) if m else None
    # pitch: spread of the voiced pitch in semitones (a read-out voice is flatter)
    try:
        f0, vflag, _ = librosa.pyin(y, fmin=70, fmax=400, sr=sr, frame_length=1024, hop_length=320)
        f = f0[vflag & ~np.isnan(f0)]
        if len(f) >= 20:
            st = 12 * np.log2(f / np.median(f))
            out["pitch_sd_st"] = round(float(np.std(st)), 2)
    except Exception:  # pitch is optional
        pass
    return out


def rate_steadiness(words: list[dict], start: float, end: float) -> float | None:
    """Coefficient of variation of words per 2 s window: reading aloud keeps a steady speed."""
    if end - start < 8 or len(words) < 12:
        return None
    bins = []
    t = start
    while t + 2 <= end:
        bins.append(sum(1 for w in words if t <= w["start"] < t + 2))
        t += 2
    bins = [b for b in bins if b > 0]
    if len(bins) < 4:
        return None
    m = statistics.mean(bins)
    return round(statistics.pstdev(bins) / m, 2) if m else None


# ---------------------------------------------------------------- one answer

def judge(text: str, words: list[dict], pro: dict, start: float, end: float) -> dict[str, Any]:
    toks = [re.sub(r"[^a-z']", "", w["word"].lower()) for w in words]
    toks = [t for t in toks if t]
    n = len(toks)
    fillers = sum(1 for t in toks if t in FILLERS) + len(SELF_FIX.findall(text))
    repeats = sum(1 for i in range(1, n) if toks[i] == toks[i - 1] and len(toks[i]) > 1 and toks[i] not in FILLERS)
    # restarted phrases: "the model the model", "we can we can"
    repeats += sum(1 for k in (2, 3) for i in range(0, n - 2 * k + 1) if toks[i:i + k] == toks[i + k:i + 2 * k] and any(len(t) > 2 for t in toks[i:i + k]))
    formal = len(FORMAL.findall(text))
    speech_s = max(1.0, pro.get("duration", end - start) * (1 - pro.get("pause_ratio", 0.3)))
    rate = round(n / speech_s, 2) if n else 0.0
    steady = rate_steadiness(words, start, end)
    per100 = (lambda x: x / n * 100) if n else (lambda x: 0)

    score, why_read, why_own = 0, [], []
    psd = pro.get("pitch_sd_st")
    if psd is not None:
        if psd < 2.0:
            score += 20; why_read.append(f"flat pitch ({psd} semitones)")
        elif psd < 2.6:
            score += 10; why_read.append(f"fairly flat pitch ({psd} semitones)")
        elif psd > 4.0:
            score -= 5; why_own.append(f"lively pitch ({psd} semitones)")
    cv = pro.get("rhythm_cv")
    if cv is not None:
        if cv < 0.5:
            score += 15; why_read.append(f"even phrase rhythm (CV {cv})")
        elif cv > 0.9:
            score -= 5; why_own.append(f"bursty rhythm (CV {cv})")
    if steady is not None:
        if steady < 0.35:
            score += 15; why_read.append(f"steady speaking speed (CV {steady})")
        elif steady > 0.7:
            score -= 5; why_own.append(f"uneven speaking speed (CV {steady})")
    if n >= 20:
        fr = per100(fillers)
        if fillers == 0:
            score += 15; why_read.append("no 'um / uh' or self-corrections")
        elif fr <= 1.5:
            score += 8
        elif fr >= 3:
            score -= 15; why_own.append(f"{fillers} 'um / uh / sorry' hesitation(s)")
    lp = pro.get("long_pauses", 0)
    if lp >= 2:
        score -= 10; why_own.append(f"{lp} long pause(s) of 1 s+ (searching memory)")
    elif lp == 0 and pro.get("pause_ratio", 1) < 0.2 and n >= 20:
        score += 10; why_read.append("only short, regular pauses")
    if repeats >= 2:
        score -= 10; why_own.append(f"{repeats} word(s) repeated")
    if formal >= 2 and repeats == 0:
        score += 15; why_read.append(f"{formal} written-style linking word(s)")

    score = max(0, min(100, score))
    level = "UNKNOWN" if n < 12 else "READ_LIKE" if score >= 55 else "NATURAL" if score <= 25 else "MIXED"
    return {
        "transcript": text, "words": n, "rate_wps": rate, "rate_cv": steady,
        "pause_ratio": pro.get("pause_ratio"), "long_pauses": lp, "max_pause": pro.get("max_pause"),
        "pitch_sd_st": psd, "rhythm_cv": cv, "fillers": fillers, "repeats": repeats, "formal": formal,
        "read_score": score, "level": level,
        "reasons": (why_read if level == "READ_LIKE" else why_own if level == "NATURAL" else why_read[:2] + why_own[:2])[:4],
    }


def analyse_file(path: str, segments: list[dict], language: str | None = None) -> dict[str, Any]:
    """segments = [{label, start, end}] in seconds from the start of the recording."""
    t_start = time.time()
    audio = decode(path)
    sr = 16000
    words = transcribe(audio, language)
    out = []
    for sg in segments:
        s, e = max(0.0, float(sg.get("start", 0))), float(sg.get("end", 0))
        if e - s < 1.5:
            continue
        w = [x for x in words if s - 0.2 <= x["start"] < e + 0.2]
        text = re.sub(r"\s+", " ", " ".join(x["word"] for x in w)).strip()
        y = audio[int(s * sr): int(e * sr)]
        res = judge(text, w, prosody(y, sr), s, e)
        res.update({"label": str(sg.get("label", "")), "start": round(s, 1), "end": round(e, 1)})
        out.append(res)
    return {"model": f"faster-whisper {_model_name or ''}".strip(), "segments": out, "seconds": round(time.time() - t_start, 1)}


def parse_segments(raw: str) -> list[dict]:
    try:
        data = json.loads(raw or "[]")
    except ValueError:
        return []
    if not isinstance(data, list):
        return []
    clean = []
    for x in data[:60]:
        if isinstance(x, dict) and isinstance(x.get("start"), (int, float)) and isinstance(x.get("end"), (int, float)):
            clean.append({"label": str(x.get("label", ""))[:20], "start": float(x["start"]), "end": float(x["end"])})
    return clean


def save_upload(data: bytes, suffix: str = ".webm") -> str:
    fd, path = tempfile.mkstemp(prefix="lg_audio_", suffix=suffix)
    with os.fdopen(fd, "wb") as fh:
        fh.write(data)
    return path
