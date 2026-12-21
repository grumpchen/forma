# Task: Freefall single-window frame transport

- Agent: Codex coordinator, assistant UI worker and read-only protocol reviewer
- Time: 2026-12-21T03:11:40+00:00

## Done
- Integrated the UI worker's dde34af. Window sharing requires a connected local test session, explicit selection and a verified single-window video source. Preview includes Stop. Capture ends when the source ends, the page is hidden or the component unmounts.
- Added a main-webview-only Tauri command, bounded JPEG validation, one pending frame slot and authenticated v1 binary delivery. Frames are never model tools. The test provider remains in dry-run mode.
- The protocol reviewer confirmed there is no per-frame acknowledgement. The UI indicates sharing, not model comprehension.

## Files
- FreefallSettings.tsx, FreefallShare.tsx, platform/assistant.ts, tests/freefall.test.mjs and README.md.
- src-tauri/src/freefall.rs, main.rs, build.rs, Cargo files and command permissions.

## Checks
- pnpm build passed with a chunk-size warning. All 17 selected assistant adapter, permission and Freefall tests passed. Mocked media covered monitor rejection, downscaling, manual and system stop, and a picker resolving after unmount.
- Seven isolated Rust tests passed on Linux without Tauri wrappers. The real v0.3.0 local service returned two synthetic JPEGs through its control socket with matching sequence numbers, dry-run mode and identical bytes.
- Windows GNU cargo check --locked and cargo check --tests --locked passed. Tests were not executed on Windows.

## Handoff
- Verify WebView2 picker availability, reported surface type, preview positioning and cleanup on Windows. No live user desktop was captured. Model interpretation, voice and desktop input remain separate work.
