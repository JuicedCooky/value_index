"""
Write public/runtime-config.json: settings the browser needs at runtime.

  python pipeline/runtime_config.py

Currently just the TomTom API key for the live traffic-speed overlay. The
browser calls TomTom directly on every visit; nothing is stored or proxied.

The key is read from the TOMTOM_API_KEY environment variable (a GitHub
Actions secret at deploy time) or from the gitignored local `.env`. The output
file is gitignored too, so the key never enters the repository. NOTE: once
deployed, the key IS visible to anyone who opens the site - that is
unavoidable for a key used directly by browsers. Keep it on TomTom's free
plan (requests are blocked, not billed, when the allowance runs out).

Uses only the standard library, so CI can run it without installing anything.
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import config  # noqa: E402

TOMTOM_KEY_ENV = "TOMTOM_API_KEY"


def main() -> int:
    key = config.read_secret(TOMTOM_KEY_ENV)
    out = config.GOLD_DIR.parent / "runtime-config.json"  # public/runtime-config.json
    out.write_text(json.dumps({"tomtomKey": key or None}), encoding="utf-8")
    # Never print the key itself.
    print(f"wrote {out.relative_to(config.ROOT)} (TomTom key {'set' if key else 'NOT set - overlay disabled'})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
