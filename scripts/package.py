"""Build the Thunderbird XPI from the reviewed extension files."""
import json
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

root = Path(__file__).resolve().parents[1]
src = root / "extension"
files = (
    "manifest.json", "background.js", "chats.html", "chats.css",
    "chats.mjs", "display.mjs", "mail.mjs", "icons/chats.svg",
)
version = json.loads((src / "manifest.json").read_text(encoding="utf-8"))["version"]
out = root / "dist" / f"Thunderbird-Chats-{version}.xpi"
out.parent.mkdir(exist_ok=True)
with ZipFile(out, "w") as archive:
    for name in files:
        archive.writestr(ZipInfo(name), (src / name).read_bytes(), compress_type=ZIP_DEFLATED)
print(out.relative_to(root))
