"""Windows x64 developer setup: py -3.13 -I scripts/stage-freefall.py

Requires Git. The resulting venv depends on the host Python and absolute paths.
Never distribute it as an installer resource. Use --check-source on any OS.
"""
import argparse
import hashlib
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

REVISION = "8fc22dd0255aebf05d1aa777dd2920ebdcdd472a"
LOCK = "scripts/brain-lock-windows.txt"
TARGET = Path(__file__).resolve().parents[1] / "src-tauri" / "freefall-runtime"


def fetch(source):
    subprocess.run(["git", "-c", "core.autocrlf=false", "clone", "--depth=1",
                    "--branch=v0.3.0", "https://github.com/walidboulanouar/freefall.git",
                    source], check=True)
    revision = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=source, text=True)
    if revision.strip() != REVISION:
        raise RuntimeError("Freefall tag does not match pinned commit")
    for name, digest in {
        LOCK: "894aac33a851e72dc037270a5cba91eccb7c3a39591136e2618d942e0a2bdd30",
        "LICENSE": "88609e5af51d7179633b2f967375596b4d99dc9f3c58d713d3be57b23ba9d9ad",
    }.items():
        if hashlib.sha256((source / name).read_bytes()).hexdigest() != digest:
            raise RuntimeError(f"Unexpected Freefall file hash: {name}")
    subprocess.run([sys.executable, "-I", source / "scripts/dmg_brain.py",
                    "check-lock", "--target", "windows"], check=True)


def stage(source):
    env = {k: v for k, v in os.environ.items() if not k.upper().startswith(("PIP_", "PYTHON"))}
    env.update(PIP_CONFIG_FILE=os.devnull, PIP_NO_INPUT="1")
    python = TARGET / "Scripts/python.exe"
    report = source.parent / "report.json"
    install = [python, "-I", "-m", "pip", "install", "--no-cache-dir",
               "--disable-pip-version-check", "--no-deps", "--ignore-installed"]

    def run(*args):
        subprocess.run(args, env=env, check=True)

    TARGET.mkdir()
    try:
        run(sys.executable, "-I", "-m", "venv", TARGET)
        run(*install, "--only-binary=:all:", "--require-hashes", "--report", report,
            "--index-url", "https://pypi.org/simple", "-r", source / LOCK)
        run(sys.executable, "-I", source / "scripts/dmg_brain.py", "check-report",
            "--target", "windows", "--report", report)
        run(*install, "--no-build-isolation", "--no-index", source)
        run(python, "-I", "-m", "pip", "check")
        shutil.copyfile(source / "LICENSE", TARGET / "LICENSE-Freefall.txt")
        shutil.copyfile(source / LOCK, TARGET / "brain-lock-windows.txt")
        if not (TARGET / "Scripts/freefall.exe").is_file():
            raise RuntimeError("Missing Freefall entry point")
    except BaseException:
        shutil.rmtree(TARGET)
        raise
    print(TARGET / "Scripts/freefall.exe")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check-source", action="store_true")
    args = parser.parse_args()
    if not args.check_source:
        if sys.platform != "win32" or sys.version_info[:2] != (3, 13) or sys.maxsize < 2**32:
            parser.error("Use 64-bit Python 3.13 on Windows")
        if TARGET.exists():
            parser.error(f"Refusing to replace {TARGET}")
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp) / "source"
        fetch(root)
        if not args.check_source:
            stage(root)
