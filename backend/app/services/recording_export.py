"""
v109: turn a recorded interview (WebM chunks) into ONE downloadable file.

* MP4 (H.264 + AAC) when ffmpeg is available - opens in Windows Media
  Player / Photos, phones and every player, with a working seek bar.
  ffmpeg is found on the PATH, or comes from the pip package
  `imageio-ffmpeg` (pip install imageio-ffmpeg - no separate install).
* Otherwise the original WebM (plays in Chrome / Edge / VLC).
"""

from __future__ import annotations

import os
import shutil
import subprocess
import tempfile

from app.services import recording_storage


def ffmpeg_path() -> str | None:
    custom = (os.getenv("FFMPEG_PATH") or "").strip()
    if custom and os.path.isfile(custom):
        return custom
    found = shutil.which("ffmpeg")
    if found:
        return found
    try:
        import imageio_ffmpeg

        return imageio_ffmpeg.get_ffmpeg_exe()
    except Exception:
        return None


def write_webm(storage, session_id, segment: str, seqs: list[int], folder: str) -> str:
    path = os.path.join(folder, "interview.webm")
    with open(path, "wb") as out:
        for data in recording_storage.stream_chunks(storage, session_id, segment, seqs):
            out.write(data)
    return path


def to_mp4(webm_path: str, folder: str, timeout: int = 1800) -> str | None:
    exe = ffmpeg_path()
    if not exe:
        return None
    out = os.path.join(folder, "interview.mp4")
    cmd = [
        exe, "-v", "error", "-y", "-fflags", "+genpts", "-i", webm_path,
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "28", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-b:a", "64k", "-movflags", "+faststart", out,
    ]
    try:
        subprocess.run(cmd, check=True, timeout=timeout, capture_output=True)
    except Exception as exc:  # broken chunk / no codec: fall back to WebM
        print(f"Interview video MP4 conversion failed, sending WebM: {exc}")
        return None
    return out if os.path.isfile(out) and os.path.getsize(out) > 0 else None


def export(storage, rec, want: str = "mp4") -> tuple[str, str, str]:
    """-> (file path, media type, extension). Caller deletes the folder."""
    folder = tempfile.mkdtemp(prefix="interview-video-")
    webm = write_webm(storage, rec.session_id, rec.segment, rec.chunks or [], folder)
    if want == "mp4":
        mp4 = to_mp4(webm, folder)
        if mp4:
            return mp4, "video/mp4", "mp4"
    return webm, rec.mime or "video/webm", "webm"
