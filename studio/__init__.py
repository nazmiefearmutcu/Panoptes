"""Panoptes desktop and web terminal package."""

from __future__ import annotations

import json
import sys
from pathlib import Path


def _load_studio_version() -> str:
    roots = [Path(__file__).resolve().parent]
    meipass = getattr(sys, "_MEIPASS", None)
    if meipass:
        roots.append(Path(meipass) / "studio")
    for root in roots:
        manifest = root / "package.json"
        if manifest.is_file():
            try:
                data = json.loads(manifest.read_text(encoding="utf-8"))
                if isinstance(data, dict):
                    version = data.get("version")
                    if isinstance(version, str) and version:
                        return version
            except (OSError, ValueError):
                pass
    return "0.17.2"


STUDIO_VERSION: str = _load_studio_version()
__all__ = ["STUDIO_VERSION"]
