# Task: Native voice question transcription

- Agent: protocol (Codex)
- Time: 2026-12-21T12:15:21+00:00

## Done
- Added cancellable OpenAI transcription for WebM/Opus voice questions using the existing API key. Checks header markers and caps input at 2 MiB. Rejects transcripts over 1,000 UTF-16 units without truncation.

## Files
- still-desktop/src-tauri/src/assistant.rs

## Checks
- Isolated offline Cargo tests passed (2) for clip and transcript validators. Rustfmt parsed assistant.rs and git diff --check passed. No live API or microphone test.

## Handoff
- Coordinator owns reqwest multipart support, command registration, permissions and Windows compilation. Call with a registered requestId and raw base64 audio.
