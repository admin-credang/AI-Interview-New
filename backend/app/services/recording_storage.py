"""
v107: where interview video chunks are stored.

* Supabase Storage (PRIVATE bucket) when SUPABASE_URL and
  SUPABASE_SERVICE_ROLE_KEY are set in backend/.env:
      SUPABASE_URL=https://<project>.supabase.co
      SUPABASE_SERVICE_ROLE_KEY=<service_role key>   (Project settings -> API)
      SUPABASE_RECORDINGS_BUCKET=interview-recordings   (optional)
  The bucket is created automatically (private) on the first upload.
  The service_role key stays on the server only.

* Otherwise a local folder: RECORDINGS_DIR (default backend/recordings).
  Fine on your own PC / a normal server. NOT on Vercel (its disk is
  temporary) - set the Supabase values there.

Chunks: <session_id>/<segment>/<seq 6 digits>.webm
"""

from __future__ import annotations

import os
import re
import threading
from pathlib import Path
from typing import Iterator

_SAFE = re.compile(r"[^A-Za-z0-9_-]")


def _safe(part: str) -> str:
    cleaned = _SAFE.sub("", str(part))[:60]
    if not cleaned:
        raise ValueError("bad path part")
    return cleaned


def chunk_path(session_id, segment: str, seq: int) -> str:
    return f"{_safe(session_id)}/{_safe(segment)}/{int(seq):06d}.webm"


class LocalStorage:
    name = "local"

    def __init__(self, root: str | os.PathLike | None = None):
        default = Path(__file__).resolve().parents[2] / "recordings"
        self.root = Path(root or os.getenv("RECORDINGS_DIR") or default)

    def _file(self, path: str) -> Path:
        target = (self.root / path).resolve()
        if self.root.resolve() not in target.parents:
            raise ValueError("path outside the recordings folder")
        return target

    def put(self, path: str, data: bytes) -> None:
        target = self._file(path)
        target.parent.mkdir(parents=True, exist_ok=True)
        tmp = target.with_suffix(".part")
        tmp.write_bytes(data)
        tmp.replace(target)

    def get(self, path: str) -> bytes | None:
        target = self._file(path)
        return target.read_bytes() if target.is_file() else None

    def delete_prefix(self, prefix: str) -> None:
        import shutil

        target = self._file(prefix)
        if target.is_dir():
            shutil.rmtree(target, ignore_errors=True)


class SupabaseStorage:
    name = "supabase"

    def __init__(self, url: str, key: str, bucket: str):
        self.url = url.rstrip("/")
        self.key = key
        self.bucket = bucket
        self._bucket_ready = False
        self._lock = threading.Lock()

    def _headers(self, extra: dict | None = None) -> dict:
        headers = {"Authorization": f"Bearer {self.key}", "apikey": self.key}
        headers.update(extra or {})
        return headers

    def _ensure_bucket(self, client) -> None:
        if self._bucket_ready:
            return
        with self._lock:
            if self._bucket_ready:
                return
            r = client.post(
                f"{self.url}/storage/v1/bucket",
                headers=self._headers({"Content-Type": "application/json"}),
                json={"id": self.bucket, "name": self.bucket, "public": False},
            )
            # 200 = created, 400/409 = already exists
            if r.status_code not in (200, 201, 400, 409):
                r.raise_for_status()
            self._bucket_ready = True

    def put(self, path: str, data: bytes) -> None:
        import httpx

        with httpx.Client(timeout=30) as client:
            self._ensure_bucket(client)
            r = client.post(
                f"{self.url}/storage/v1/object/{self.bucket}/{path}",
                headers=self._headers({"Content-Type": "video/webm", "x-upsert": "true"}),
                content=data,
            )
            r.raise_for_status()

    def get(self, path: str) -> bytes | None:
        import httpx

        with httpx.Client(timeout=30) as client:
            r = client.get(
                f"{self.url}/storage/v1/object/authenticated/{self.bucket}/{path}",
                headers=self._headers(),
            )
            if r.status_code in (400, 404):
                return None
            r.raise_for_status()
            return r.content

    def delete_prefix(self, prefix: str) -> None:  # not needed yet
        return None


_storage = None


def get_storage():
    global _storage
    if _storage is None:
        url = (os.getenv("SUPABASE_URL") or "").strip()
        key = (os.getenv("SUPABASE_SERVICE_ROLE_KEY") or os.getenv("SUPABASE_SERVICE_KEY") or "").strip()
        if url and key:
            _storage = SupabaseStorage(
                url, key, os.getenv("SUPABASE_RECORDINGS_BUCKET", "interview-recordings")
            )
        else:
            _storage = LocalStorage()
    return _storage


def set_storage(storage) -> None:
    """Tests: use another storage."""
    global _storage
    _storage = storage


def stream_chunks(storage, session_id, segment: str, seqs: list[int]) -> Iterator[bytes]:
    """The chunks of one MediaRecorder run, in order, form one playable WebM."""
    for seq in sorted(set(int(s) for s in seqs)):
        data = storage.get(chunk_path(session_id, segment, seq))
        if data:
            yield data
