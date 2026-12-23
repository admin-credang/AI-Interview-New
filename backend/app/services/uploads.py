"""Files the hiring team adds for a candidate (documents, assignment work)."""

from __future__ import annotations

import base64
import binascii

from fastapi import HTTPException

DOC_TYPES = {".pdf": "application/pdf", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
             ".doc": "application/msword",
             ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document"}
WORK_TYPES = {**DOC_TYPES, ".zip": "application/zip", ".txt": "text/plain", ".md": "text/markdown", ".py": "text/x-python",
              ".js": "text/javascript", ".ipynb": "application/json"}


def store_file(row, filename: str | None, content_base64: str, types: dict, max_mb: int, allowed: str) -> None:
    """Check the upload and put it on a row that has file_name / file_type / file_size / file_data."""
    name = filename or ""
    ext = "." + name.rsplit(".", 1)[-1].lower() if "." in name else ""
    if ext not in types:
        raise HTTPException(400, f"Upload a {allowed} file.")
    try:
        data = base64.b64decode(content_base64.split(",", 1)[-1], validate=True)
    except (binascii.Error, ValueError):
        raise HTTPException(400, "The file couldn't be read.") from None
    if not data or len(data) > max_mb * 1024 * 1024:
        raise HTTPException(400, f"Files can be up to {max_mb} MB.")
    row.file_name, row.file_type, row.file_size, row.file_data = name[:255], types[ext], len(data), data
