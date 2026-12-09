# Antigravity App notes (Windows)

Notes on how Vibe Controller integrates with the Google Antigravity desktop app on Windows, based on the official Antigravity documentation (`antigravity.google/docs`).

## Process & window detection
- Executable: `Antigravity.exe` (`ProcessName`: `Antigravity`).
- Registered protocol: `HKEY_CLASSES_ROOT\antigravity` (used to restore the main window from the system tray when no visible `MainWindowHandle` is present).

## Local state & conversation records
- Primary summaries DB: `%USERPROFILE%\.gemini\antigravity\conversation_summaries.db` (SQLite WAL mode; opened read-only via Node's built-in `node:sqlite`).
  - Table `conversation_summaries`: `conversation_id, title, preview, status, step_count, last_modified_time, last_user_input_time, workspace_uris, not_fully_idle, killed, project_id, parent_conversation_id, nesting_depth`.
  - Filter `parent_conversation_id = '' AND nesting_depth = 0 AND killed = 0` to keep only top-level interactive conversations (excluding subagents).
  - `workspace_uris` stores a JSON array of `file://` URIs converted to local paths for project grouping.
  - `status` reports live run state (`CASCADE_RUN_STATUS_RUNNING`, `CASCADE_RUN_STATUS_IDLE`, etc.).
- Per-conversation annotations: `%USERPROFILE%\.gemini\antigravity\annotations\<id>.pbtxt`.
  - Stores custom `title`, `archived`, and `last_user_view_time` (used for the grey `seen` state and identifying the most recently viewed conversation).
- Transcripts: `%USERPROFILE%\.gemini\antigravity\brain\<id>\.system_generated\logs\transcript.jsonl`.
  - Tail lines include `model` (e.g. `gemini-3.1-pro-high`, split into base model + thinking effort) and step `status` / `type`.

## Hooks (`~/.gemini/config/hooks.json`)
- Top-level JSON object maps named hooks (e.g. `"vibe-controller"`) to event arrays:
  - Flat arrays: `SessionStart`, `PreInvocation`, `PostInvocation`, `Stop`.
  - Grouped arrays (`matcher` + `hooks`): `PostToolUse`.
  - `PreToolUse` is intentionally not registered so the deck hook never interferes with permission decisions.
- On Windows, Antigravity invokes command hooks via `cmd /c`, passes camelCase JSON on `stdin`, and parses `stdout` strictly as protojson (`{}` for lifecycle hooks; `{"decision":"allow"}` for `Stop`).
- Product-specific paths (`antigravity/` vs `antigravity-cli/` vs `antigravity-ide/`) allow skipping non-desktop CLI/IDE runs.

## Keyboard shortcuts (official Windows defaults)
- **Why slots type in the picker instead of jumping silently:** Unlike Claude (`claude://code/continue?session=<id>`) and Codex (`codex://threads/<id>`), Antigravity's `antigravity://` URL scheme does not expose a route to open an existing conversation by ID or start a new one in a specific folder path. Vibe Controller works around this using Antigravity's built-in command palettes (`Ctrl+K` for conversations, `Ctrl+Shift+K` for projects).
- **Jump to conversation (Slots 1–6 / Needs you):** `Ctrl+K` (Conversations command palette), type conversation title, `Enter`.
- **New conversation:** `Ctrl+N` (or `Ctrl+Shift+K`, type project name, `Enter` when filtered to a project).
- **Approve waiting step:** `Alt+Enter` (`%{ENTER}`)
- **Reject waiting step:** `Alt+Shift+Backspace` (`%+{BACKSPACE}`); hold clears message box (`Ctrl+L`, `Ctrl+A`, `Backspace`).
- **Stop / Cancel active response:** `Ctrl+D` (`^d`)
- **Voice dictation:** `Ctrl+M` (`^m`) toggles recording; second press stops and sends `Enter` after `voiceSendMs` / `voiceHoldSendMs`.
- **Focus message box:** `Ctrl+L` (`^l`)
- **Model / Thinking level:** `Ctrl+/` (`^/`) opens Antigravity's model & thinking-level selector (Antigravity App does not have `/model` or `/effort` slash commands; the deck displays the live model/effort from `transcript.jsonl` and opens the selector on press).
- **Plan / Hold:** focus message box (`^l`), type `/plan` (hold: `/boost`), `Enter`.
- **Ship:** focus message box (`^l`), type `push`, `Enter`.
