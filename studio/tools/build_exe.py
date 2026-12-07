"""Build standalone Panoptes Windows .exe using PyInstaller."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
STUDIO_DIR = REPO_ROOT / "studio"
DIST_DIR = STUDIO_DIR / "dist"
ICON_PATH = STUDIO_DIR / "public" / "favicon.ico"
NOTICE_PATH = STUDIO_DIR / "NOTICE"
PACKAGE_JSON_PATH = STUDIO_DIR / "package.json"
FANCY_CANVAS_LICENSE = STUDIO_DIR / "tools" / "licenses" / "fancy-canvas.txt"
DEPENDENCY_LICENSES = ("lightweight-charts", "lucide-react", "react", "react-dom", "scheduler")


def _load_app_version() -> str:
    data = json.loads(PACKAGE_JSON_PATH.read_text(encoding="utf-8"))
    version = data.get("version")
    if not isinstance(version, str) or not version:
        raise SystemExit(f"Invalid version in {PACKAGE_JSON_PATH}")
    return version


APP_VERSION = _load_app_version()
EXE_NAME = f"Panoptes-{APP_VERSION}-win64"

STUDIO_MODULES = [
    "__init__",
    "alert_service",
    "backtest",
    "bist_tradebook",
    "desktop",
    "equity_live",
    "flow",
    "identity",
    "live",
    "market",
    "overnight",
    "server",
    "stock_delta",
    "stock_stream",
    "stocks",
    "strategy_data",
]

EXTRA_HIDDEN_IMPORTS = [
    "clr",
    "webview.platforms.winforms",
    "webview.platforms.edgechromium",
    "crocodile.core.tape",
    "crocodile.equity.universal.live.tape",
    "crocodile.equity.universal.live.sources.cboe_books",
]


def verify_build_inputs(
    studio_dir: Path = STUDIO_DIR,
    dist_dir: Path = DIST_DIR,
    icon_path: Path = ICON_PATH,
    notice_path: Path = NOTICE_PATH,
    fancy_canvas_license: Path = FANCY_CANVAS_LICENSE,
    studio_modules: list[str] = STUDIO_MODULES,
) -> None:
    if not dist_dir.exists() or not (dist_dir / "index.html").exists():
        raise SystemExit(
            f"Frontend dist missing at {dist_dir}. Run npm run build in studio/ first."
        )
    if not icon_path.exists():
        raise SystemExit(f"Icon missing at {icon_path}.")
    if not notice_path.is_file():
        raise SystemExit(f"NOTICE missing at {notice_path}.")
    if not fancy_canvas_license.is_file():
        raise SystemExit(f"fancy-canvas license missing at {fancy_canvas_license}.")
    actual_modules = sorted(path.stem for path in studio_dir.glob("*.py"))
    expected_modules = sorted(studio_modules)
    if actual_modules != expected_modules:
        raise SystemExit(
            f"STUDIO_MODULES mismatch: expected {expected_modules}, found {actual_modules}"
        )


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    default_out = (
        Path(os.environ["STUDIO_OUTPUT_DIR"])
        if os.environ.get("STUDIO_OUTPUT_DIR")
        else (REPO_ROOT / "dist" / "studio")
    )
    parser.add_argument(
        "--output-dir",
        type=Path,
        default=default_out,
        help="Directory where the standalone .exe and SHA256SUMS.txt are written.",
    )
    args = parser.parse_args()
    output_dir = args.output_dir.expanduser().resolve()

    verify_build_inputs()

    output_dir.mkdir(parents=True, exist_ok=True)
    temp_root = (
        Path(os.environ.get("TEMP") or (REPO_ROOT / "build")) / "crocodile-studio-pyinstaller"
    )
    work_dir = temp_root / "work"
    spec_dir = temp_root / "spec"
    if work_dir.exists():
        shutil.rmtree(work_dir, ignore_errors=True)
    work_dir.mkdir(parents=True, exist_ok=True)
    spec_dir.mkdir(parents=True, exist_ok=True)

    version_file = spec_dir / "windows-version.txt"
    version_parts = (*map(int, APP_VERSION.split(".")), 0)
    version_file.write_text(
        f"""VSVersionInfo(
    ffi=FixedFileInfo(filevers={version_parts}, prodvers={version_parts},
                      mask=0x3F, flags=0, OS=0x40004, fileType=1, subtype=0, date=(0, 0)),
    kids=[StringFileInfo([StringTable("040904B0", [
        StringStruct("FileDescription", "Panoptes"),
        StringStruct("FileVersion", "{APP_VERSION}"),
        StringStruct("OriginalFilename", "{EXE_NAME}.exe"),
        StringStruct("ProductName", "Panoptes"),
        StringStruct("ProductVersion", "{APP_VERSION}")])]),
        VarFileInfo([VarStruct("Translation", [1033, 1200])])])
""",
        encoding="utf-8",
    )

    cmd = [
        sys.executable,
        "-m",
        "PyInstaller",
        "--onefile",
        "--windowed",
        "--noconfirm",
        "--clean",
        "--name",
        EXE_NAME,
        "--version-file",
        str(version_file),
        "--icon",
        str(ICON_PATH),
        "--distpath",
        str(output_dir),
        "--workpath",
        str(work_dir),
        "--specpath",
        str(spec_dir),
        "--paths",
        str(STUDIO_DIR),
        "--paths",
        str(REPO_ROOT / "src"),
        "--add-data",
        f"{DIST_DIR}{os.pathsep}studio/dist",
        "--add-data",
        f"{ICON_PATH}{os.pathsep}studio/public",
        "--add-data",
        f"{PACKAGE_JSON_PATH}{os.pathsep}studio",
        "--collect-all",
        "webview",
        "--collect-all",
        "clr_loader",
        "--collect-all",
        "pythonnet",
        "--collect-data",
        "crocodile",
        "--collect-data",
        "tzdata",
        "--collect-data",
        "exchange_calendars",
        "--collect-data",
        "certifi",
        "--add-data",
        f"{NOTICE_PATH}{os.pathsep}studio",
        "--add-data",
        f"{FANCY_CANVAS_LICENSE}{os.pathsep}studio/licenses",
    ]
    for dep in DEPENDENCY_LICENSES:
        license_file = STUDIO_DIR / "node_modules" / dep / "LICENSE"
        if not license_file.is_file():
            raise SystemExit(f"Dependency license missing: {license_file}")
        cmd.extend(["--add-data", f"{license_file}{os.pathsep}studio/licenses/{dep}"])
    for mod in [*STUDIO_MODULES, *EXTRA_HIDDEN_IMPORTS]:
        cmd.extend(["--hidden-import", mod])
    cmd.append(str(STUDIO_DIR / "desktop.py"))

    print("Running PyInstaller:", " ".join(cmd), flush=True)
    subprocess.run(cmd, cwd=REPO_ROOT, check=True)

    exe_path = output_dir / f"{EXE_NAME}.exe"
    if not exe_path.exists():
        raise SystemExit(f"Expected output missing: {exe_path}")

    digest = hashlib.sha256(exe_path.read_bytes()).hexdigest()
    checksums_path = output_dir / "SHA256SUMS.txt"
    checksums_path.write_text(f"{digest}  {exe_path.name}\n", encoding="utf-8")
    print(f"Built {exe_path} ({exe_path.stat().st_size} bytes)")
    print(f"SHA256: {digest}")


if __name__ == "__main__":
    main()
