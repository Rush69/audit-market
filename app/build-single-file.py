#!/usr/bin/env python3
"""Build the single-file test copy of the Audit Market app.

The app is a Vite/React SPA. For phone testing without hosting, it is
bundled into ONE self-contained HTML file (all JS + CSS inlined) that can
be downloaded and opened in a mobile browser. Devnet RPC allows all
origins (Access-Control-Allow-Origin: *), so the app works from a
file:// page for reads. Wallet connect (Mobile Wallet Adapter deep
links) does NOT reliably return to a file:// page — for that the app
needs real HTTPS hosting (GitHub Pages, base '/audit-market/').

Usage: python3 build-single-file.py   (run from the app/ directory)
Output: audit-market-single.html
"""
import pathlib
import re
import subprocess
import sys

APP = pathlib.Path(__file__).resolve().parent
CONFIG = APP / "vite.config.ts"
BACKUP = APP / "vite.config.ts.bak"
OUT = APP / "audit-market-single.html"


def patch_config_for_single_chunk() -> None:
    s = CONFIG.read_text()
    CONFIG.write_text(s)  # placeholder to keep mypy-style tools quiet
    BACKUP.write_text(s)
    start = s.index("manualChunks:")
    i = s.index("{", start)
    depth = 0
    j = i
    while True:
        if s[j] == "{":
            depth += 1
        elif s[j] == "}":
            depth -= 1
            if depth == 0:
                break
        j += 1
    end = j + 1
    if s[end] == ",":
        end += 1
    s = s[:start] + "inlineDynamicImports: true," + s[end:]
    CONFIG.write_text(s)


def run(cmd: list[str]) -> None:
    r = subprocess.run(cmd, cwd=APP, capture_output=True, text=True)
    if r.returncode != 0:
        print(r.stdout)
        print(r.stderr, file=sys.stderr)
        raise SystemExit(f"command failed: {' '.join(cmd)}")


def main() -> None:
    patch_config_for_single_chunk()
    try:
        run(["npm", "run", "build", "--", "--base=./"])
    finally:
        CONFIG.write_text(BACKUP.read_text())
        BACKUP.unlink()
    dist = APP / "dist"
    html = (dist / "index.html").read_text()
    for m in re.finditer(r'<link[^>]+href="([^"]+\.css)"[^>]*>', html):
        css = (dist / m.group(1).lstrip("./")).read_text()
        html = html.replace(m.group(0), f"<style>{css}</style>")
    for m in re.finditer(
        r'<script type="module"[^>]+src="([^"]+\.js)"[^>]*></script>', html
    ):
        js = (dist / m.group(1).lstrip("./")).read_text()
        html = html.replace(m.group(0), f"<script type=\"module\">{js}</script>")
    OUT.write_text(html)
    print(f"single file: {OUT} ({OUT.stat().st_size} bytes)")


if __name__ == "__main__":
    main()
