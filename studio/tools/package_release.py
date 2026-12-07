"""Build and check a deterministic Panoptes release using local build inputs."""

from __future__ import annotations

import argparse
import hashlib
import json
import shutil
import stat
import subprocess
import tempfile
from pathlib import Path
from typing import Any, cast
from zipfile import ZIP_DEFLATED, BadZipFile, ZipFile, ZipInfo

ROOT = Path(__file__).resolve().parents[2]
PREFIX = "Panoptes/"
MANIFEST = "RELEASE-MANIFEST.json"
PROJECT_FILES = (
    ".python-version",
    "LICENSE",
    "README.md",
    "assets/logo.svg",
    "pyproject.toml",
    "uv.lock",
)
STUDIO_FILES = (
    "BASLAT.cmd",
    "NOTICE",
    "README.md",
    "index.html",
    "package.json",
    "package-lock.json",
    "tsconfig.json",
    "tsconfig.test.json",
    "vite.config.js",
)
DEPENDENCY_LICENSES = ("lightweight-charts", "lucide-react", "react", "react-dom", "scheduler")
REQUIRED = {
    "src/crocodile/__init__.py",
    "studio/BASLAT.cmd",
    "studio/NOTICE",
    "studio/dist/index.html",
    "studio/dist/favicon.svg",
    "studio/package.json",
    "studio/server.py",
}
BLOCKED_DIRS = {
    ".git",
    ".venv",
    "__pycache__",
    "node_modules",
    "studio-data",
    "test-results",
}
BLOCKED_SUFFIXES = {
    ".p12",
    ".pem",
    ".key",
    ".sqlite",
    ".sqlite3",
    ".db",
    ".parquet",
    ".log",
    ".zip",
}


def checked_name(name: str) -> str:
    parts = name.split("/")
    for part in parts:
        lower = part.casefold()
        if (
            not part
            or part in {".", ".."}
            or part != part.rstrip(". ")
            or "\\" in part
            or ":" in part
            or lower in BLOCKED_DIRS
            or lower.startswith(".env")
            or lower.split(".")[0] in {"secret", "secrets", "credentials", "id_rsa", "id_ed25519"}
            or Path(part).suffix.casefold() in BLOCKED_SUFFIXES
        ):
            raise ValueError(f"Unexpected release path: {name}")
    return name


def local_file(root: Path, path: Path) -> Path:
    if not path.is_file() or path.is_symlink() or not path.resolve().is_relative_to(root):
        raise ValueError(f"Missing, non-regular or external release input: {path}")
    return path


def input_files(root: Path) -> dict[str, Path]:
    tracked = subprocess.check_output(["git", "ls-files", "-z", "--", "src"], cwd=root)
    engine = [name for name in tracked.decode("utf-8").split("\0") if name]
    studio = root / "studio"
    paths = [*PROJECT_FILES, *engine, *(f"studio/{name}" for name in STUDIO_FILES)]
    paths.extend(path.relative_to(root).as_posix() for path in studio.glob("*.py"))
    paths.append("studio/tools/package_release.py")
    for folder in ("src", "public", "dist"):
        source = studio / folder
        if not source.is_dir() or source.is_symlink():
            raise ValueError(f"Missing release directory: {source}")
        for path in source.rglob("*"):
            if path.is_symlink():
                raise ValueError(f"Unexpected symbolic link: {path}")
            if path.is_file():
                paths.append(path.relative_to(root).as_posix())

    members = {checked_name(name): local_file(root, root / name) for name in paths}
    for dependency in DEPENDENCY_LICENSES:
        path = studio / "node_modules" / dependency / "LICENSE"
        members[f"studio/licenses/{dependency}.txt"] = local_file(root, path)
    members["studio/licenses/fancy-canvas.txt"] = local_file(
        root, studio / "tools" / "licenses" / "fancy-canvas.txt"
    )
    missing = REQUIRED - members.keys()
    if missing:
        raise ValueError(f"Missing required release files: {', '.join(sorted(missing))}")
    return members


def zip_member(archive: ZipFile, name: str, body: bytes) -> None:
    info = ZipInfo(PREFIX + name, (1980, 1, 1, 0, 0, 0))
    info.create_system = 3
    info.external_attr = 0o100644 << 16
    archive.writestr(info, body, compress_type=ZIP_DEFLATED, compresslevel=9)


def release_prefix(archive: ZipFile) -> str:
    # Published releases through 0.17.0 use the original directory name.
    return "Crocodile-Studio/" if "Crocodile-Studio/" + MANIFEST in archive.namelist() else PREFIX


def verify_release(archive_path: Path) -> dict[str, Any]:
    with ZipFile(archive_path) as archive:
        prefix = release_prefix(archive)
        names: set[str] = set()
        casefolded: set[str] = set()
        for info in archive.infolist():
            name = info.filename
            if not name.startswith(prefix):
                raise ValueError(f"Unexpected ZIP prefix: {name}")
            relative = checked_name(name.removeprefix(prefix))
            if info.create_system == 3 and stat.S_IFMT(info.external_attr >> 16) not in (
                0,
                stat.S_IFREG,
            ):
                raise ValueError(f"Non-regular release member: {name}")
            folded = relative.casefold()
            if folded in casefolded:
                raise ValueError(f"Duplicate release member: {name}")
            names.add(relative)
            casefolded.add(folded)

        if not (REQUIRED | {MANIFEST}) <= names:
            raise ValueError("Release is missing required files or the manifest")
        manifest = json.loads(archive.read(prefix + MANIFEST))
        if not isinstance(manifest, dict) or manifest.get("format") != 1:
            raise ValueError("Unsupported release manifest")
        hashes = manifest.get("sha256")
        if not isinstance(hashes, dict) or hashes.keys() != names - {MANIFEST}:
            raise ValueError("ZIP members differ from the release manifest")
        for name, expected in sorted(hashes.items()):
            with archive.open(prefix + name) as body:
                if hashlib.file_digest(cast(Any, body), "sha256").hexdigest() != expected:
                    raise ValueError(f"SHA-256 mismatch: {name}")
        package = json.loads(archive.read(prefix + "studio/package.json"))
        if manifest.get("studioVersion") != package["version"]:
            raise ValueError("Studio version differs from the release manifest")
    return manifest


def build_release(root: Path, destination: Path) -> dict[str, Any]:
    root = root.resolve()
    destination = destination.absolute()
    if destination.exists() or destination.is_symlink():
        raise FileExistsError(f"Output already exists: {destination}")
    input_roots = [root / "src", *(root / "studio" / name for name in ("src", "public", "dist"))]
    if destination.suffix.lower() != ".zip" or any(
        destination.resolve().is_relative_to(directory.resolve()) for directory in input_roots
    ):
        raise ValueError("Choose a new .zip file outside the release input directories")

    files = input_files(root)
    version = json.loads(files["studio/package.json"].read_bytes())["version"]
    hashes = {}
    with tempfile.TemporaryDirectory() as staging:
        candidate = Path(staging) / "release.zip"
        with ZipFile(candidate, "w") as archive:
            for name, path in sorted(files.items()):
                body = path.read_bytes()
                hashes[name] = hashlib.sha256(body).hexdigest()
                zip_member(archive, name, body)
            manifest = {"format": 1, "studioVersion": version, "sha256": hashes}
            zip_member(archive, MANIFEST, (json.dumps(manifest, sort_keys=True) + "\n").encode())
        verify_release(candidate)
        destination.parent.mkdir(parents=True, exist_ok=True)
        output = destination.open("xb")
        try:
            with output, candidate.open("rb") as source:
                shutil.copyfileobj(source, output)
        except OSError:
            destination.unlink(missing_ok=True)
            raise
    return manifest


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    action = parser.add_mutually_exclusive_group(required=True)
    action.add_argument("--output", type=Path, help="Create a new release ZIP using studio/dist")
    action.add_argument("--verify", type=Path, help="Verify a release ZIP against its manifest")
    args = parser.parse_args()
    try:
        path = args.output or args.verify
        manifest = build_release(ROOT, path) if args.output else verify_release(path)
        with path.open("rb") as archive:
            checksum = hashlib.file_digest(archive, "sha256").hexdigest()
        version, count = manifest["studioVersion"], len(manifest["sha256"]) + 1
        print(f"Studio {version} | {count} files | {checksum}")
    except (BadZipFile, KeyError, OSError, ValueError, subprocess.CalledProcessError) as exc:
        parser.exit(1, f"Release error: {exc}\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
