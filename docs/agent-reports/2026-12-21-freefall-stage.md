# Task: Stage Windows Freefall developer runtime

- Agent: protocol (Codex)
- Time: 2026-12-21T03:04:20+00:00

## Done
- Added developer staging for Freefall v0.3.0 using pinned source, license and lock hashes, upstream report checks and offline source installation. Preserves wheel licenses in site-packages.

## Files
- still-desktop/scripts/stage-freefall.py and .gitignore

## Checks
- Python --check-source passed on Linux with 36 hashed pins. git check-ignore matched the generated executable.

## Handoff
- From still-desktop run py -3.13 -I scripts/stage-freefall.py on Windows x64 with Git. Windows installation remains untested. Scripts/freefall.exe under src-tauri/freefall-runtime is developer-only and nonrelocatable. No desktop client or installer included.
