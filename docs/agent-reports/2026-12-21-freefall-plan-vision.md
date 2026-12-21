# Task: ChatGPT plan read-only vision

- Agent: protocol (Codex)
- Time: 2026-12-21T04:14:42+00:00

## Done
- Added freefall_vision handling on the native ChatGPT plan request. Requires one user question and a bounded decoded JPEG. Omits tools and rejects non-chat turns and action proposals.

## Files
- still-desktop/src-tauri/src/chatgpt_responses.rs

## Checks
- Rustfmt parsed the module and git diff --check passed. Added regression coverage for malformed images, history, tool calls, actions and chat output. Native builds and test execution deferred to coordinator.

## Handoff
- Invoke with freefall_vision true, no mode instructions or tool flags. Live ChatGPT inference not exercised.
