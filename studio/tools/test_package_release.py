from __future__ import annotations

import subprocess
import sys
from pathlib import Path
from zipfile import ZipFile, ZipInfo

import pytest
from studio.tools import build_exe
from studio.tools import package_release as release


@pytest.fixture
def release_tree(tmp_path: Path) -> Path:
    root = tmp_path / "project"
    root.mkdir()
    licenses = [f"studio/node_modules/{name}/LICENSE" for name in release.DEPENDENCY_LICENSES]
    inputs = {
        *release.PROJECT_FILES,
        *release.REQUIRED,
        *(f"studio/{name}" for name in release.STUDIO_FILES),
        *licenses,
        "studio/src/main.tsx",
        "studio/public/favicon.svg",
        "studio/public/favicon.ico",
        "studio/tools/package_release.py",
        "studio/tools/licenses/fancy-canvas.txt",
    }
    for name in inputs:
        path = root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(name, encoding="utf-8")
    (root / "studio/package.json").write_text('{"version":"0.1.0"}', encoding="utf-8")
    subprocess.run(["git", "init", "-q"], cwd=root, check=True)
    subprocess.run(["git", "add", "src"], cwd=root, check=True)
    return root


def test_package_is_reproducible_and_does_not_overwrite(release_tree: Path, tmp_path: Path) -> None:
    first, second = tmp_path / "first.zip", tmp_path / "second.zip"
    manifest = release.build_release(release_tree, first)
    assert release.build_release(release_tree, second) == manifest
    assert first.read_bytes() == second.read_bytes()
    assert release.verify_release(first) == manifest
    assert not any("node_modules" in path for path in manifest["sha256"])
    with pytest.raises(FileExistsError):
        release.build_release(release_tree, first)
    assert first.read_bytes() == second.read_bytes()


def test_verify_previous_release_directory(release_tree: Path, tmp_path: Path) -> None:
    current = tmp_path / "current.zip"
    legacy = tmp_path / "legacy.zip"
    release.build_release(release_tree, current)
    with ZipFile(current) as source, ZipFile(legacy, "w") as target:
        for name in source.namelist():
            target.writestr(
                "Crocodile-Studio/" + name.removeprefix(release.PREFIX), source.read(name)
            )
    assert release.verify_release(legacy) == release.verify_release(current)


def test_packager_rejects_state_or_secret_inside_input_tree(
    release_tree: Path, tmp_path: Path
) -> None:
    (release_tree / "studio/dist/private.sqlite3").write_bytes(b"")
    with pytest.raises(ValueError, match="Unexpected release path"):
        release.build_release(release_tree, tmp_path / "bad.zip")
    assert not (tmp_path / "bad.zip").exists()


def test_verification_checks_modified_payload(release_tree: Path, tmp_path: Path) -> None:
    original, modified = tmp_path / "original.zip", tmp_path / "modified.zip"
    release.build_release(release_tree, original)
    with ZipFile(original) as source, ZipFile(modified, "w") as rewritten:
        for name in source.namelist():
            data = source.read(name) if not name.endswith("/server.py") else b"changed"
            rewritten.writestr(ZipInfo(name), data)
    with pytest.raises(ValueError, match=r"SHA-256 mismatch: studio/server\.py"):
        release.verify_release(modified)


def test_checked_name_rejects_traversal_and_special_segments() -> None:
    for bad in ("../secret.txt", "studio/../evil", "./server.py", "a\\b", "C:/x"):
        with pytest.raises(ValueError, match="Unexpected release path"):
            release.checked_name(bad)


def test_verify_release_rejects_duplicate_casefold_and_missing_notice(
    release_tree: Path, tmp_path: Path
) -> None:
    dup_zip = tmp_path / "dup.zip"
    with ZipFile(dup_zip, "w") as archive:
        archive.writestr(ZipInfo(release.PREFIX + "studio/Notice"), b"a")
        archive.writestr(ZipInfo(release.PREFIX + "studio/NOTICE"), b"b")
    with pytest.raises(ValueError, match="Duplicate release member"):
        release.verify_release(dup_zip)

    bad_prefix = tmp_path / "prefix.zip"
    with ZipFile(bad_prefix, "w") as archive:
        archive.writestr(ZipInfo("Other/studio/server.py"), b"x")
    with pytest.raises(ValueError, match="Unexpected ZIP prefix"):
        release.verify_release(bad_prefix)

    (release_tree / "studio/NOTICE").unlink()
    with pytest.raises(ValueError, match="NOTICE"):
        release.build_release(release_tree, tmp_path / "missing-notice.zip")


def test_input_files_rejects_symlinks(release_tree: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    target = release_tree / "studio/src/main.tsx"
    orig_is_symlink = Path.is_symlink
    monkeypatch.setattr(
        Path, "is_symlink", lambda self: True if self == target else orig_is_symlink(self)
    )
    with pytest.raises(ValueError, match="symbolic link"):
        release.input_files(release_tree)


def test_package_cli_output_and_verify(
    release_tree: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    out = tmp_path / "cli.zip"
    monkeypatch.setattr(release, "ROOT", release_tree)
    monkeypatch.setattr(sys, "argv", ["package_release.py", "--output", str(out)])
    assert release.main() == 0
    monkeypatch.setattr(sys, "argv", ["package_release.py", "--verify", str(out)])
    assert release.main() == 0
    monkeypatch.setattr(sys, "argv", ["package_release.py", "--verify", str(tmp_path / "nope.zip")])
    with pytest.raises(SystemExit):
        release.main()


def test_build_exe_verify_inputs_checks_notice_and_modules(release_tree: Path) -> None:
    studio_dir = release_tree / "studio"
    actual_modules = sorted(p.stem for p in build_exe.STUDIO_DIR.glob("*.py"))
    assert actual_modules == sorted(build_exe.STUDIO_MODULES)

    (studio_dir / "server.py").write_text("", encoding="utf-8")
    build_exe.verify_build_inputs(
        studio_dir=studio_dir,
        dist_dir=studio_dir / "dist",
        icon_path=studio_dir / "public/favicon.ico",
        notice_path=studio_dir / "NOTICE",
        fancy_canvas_license=studio_dir / "tools/licenses/fancy-canvas.txt",
        studio_modules=["server"],
    )
    (studio_dir / "NOTICE").unlink()
    with pytest.raises(SystemExit, match="NOTICE missing"):
        build_exe.verify_build_inputs(
            studio_dir=studio_dir,
            dist_dir=studio_dir / "dist",
            icon_path=studio_dir / "public/favicon.ico",
            notice_path=studio_dir / "NOTICE",
            fancy_canvas_license=studio_dir / "tools/licenses/fancy-canvas.txt",
            studio_modules=["server"],
        )
