# Codex Desktop notes (Windows)

Notes on how Vibe Controller integrates with the OpenAI Codex desktop app on Windows.

## Process & window detection
- The Store (MSIX) build runs as `ChatGPT.exe` inside `WindowsApps\OpenAI.Codex_<version>_x64__<publisher>\app\`, with `codex.exe` child processes.
- Because `ProcessName` is `ChatGPT`, foreground detection checks the executable path for `OpenAI.Codex` (or `ProcessName === 'Codex'`), so the regular ChatGPT desktop app never triggers Codex mode.
- When minimized to the system tray (`MainWindowHandle == 0`), opening `codex://launch` restores and focuses the primary window without navigating away from the open thread.

## Deep links (`codex://`)
- Registered protocol: `HKEY_CLASSES_ROOT\codex`.
- Open an existing local thread: `codex://threads/<thread-id>`
- Start a new thread in a folder: `codex://threads/new?path=<encoded-abs-path>`
- Start a new thread without a folder: `codex://threads/new`
- Show/focus main window without navigating: `codex://launch`

## Local state & session records
- Primary thread DB: `%USERPROFILE%\.codex\state_5.sqlite` (SQLite WAL mode; Vibe Controller picks the highest `state_*.sqlite` and opens it read-only via Node's built-in `node:sqlite`).
  - Table `threads`: `id, name, title, cwd, model, reasoning_effort, archived, created_at_ms, updated_at_ms, rollout_path, first_user_message, thread_source, originator`.
  - Desktop-only filter: `thread_source = 'user' AND archived = 0 AND originator IN ('Codex Desktop', 'codex_work_desktop')` (excludes background review, subagent, and CLI/exec threads).
  - Windows paths in `cwd` often carry the `\\?\` extended-path prefix (e.g. `\\?\C:\src\my-app`) and are normalized before grouping by project.
  - Table `thread_read_receipts`: `thread_id, first_unread_turn, last_published_turn`. `first_unread_turn IS NULL` (with a published turn) means the thread has been read (`seen`); non-null means unread (`done`).
- Global app state DB: `%USERPROFILE%\.codex\.codex-global-state.sqlite`, table `settings (scope, key, value)`:
  - `[global] electron-renderer-content-owner` -> active owner hash string.
  - `[electron-owner-atoms:<owner>] desktop-last-route-v1` -> currently open route, e.g. `"/local/<thread-id>"` (identifies the focused thread for the Model key & Effort knob).
  - `[global] electron-thread-read-state-v1` -> fallback unread thread IDs.
  - `[global] electron-owner-value:thread-workspace-root-hints:<owner>` -> canonical project root for worktree threads.
- Transcript rollouts: `threads.rollout_path` (`~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`).
  - Tail `event_msg` entries (`task_started`, `task_complete`, `turn_aborted`) and `turn_context` provide fallback working/done detection when no hook has fired yet.
- Models cache: `%USERPROFILE%\.codex\models_cache.json`.
  - Entries with `visibility === 'list'` provide `slug`, `display_name`, `default_reasoning_level`, and `supported_reasoning_levels`.

## Hooks (`~/.codex/hooks.json`)
- Top-level JSON structure is `{ "hooks": { "<EventName>": [ { "matcher"?: "...", "hooks": [ { "type": "command", "command": "...", "timeout"?: 5 } ] } ] } }`.
- Other user/plugin hooks live in this same file — always merge, never overwrite.
- On Windows, Codex runs command hooks in PowerShell and pipes JSON on stdin.
- Lifecycle events used: `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `PermissionRequest`, `Stop`, `Interrupt`, `SessionEnd`.
- Common stdin fields: `session_id` (matches `threads.id`), `transcript_path` (matches `threads.rollout_path`), `cwd`, `hook_event_name`, `model`, `permission_mode`, `turn_id`; `UserPromptSubmit` adds `prompt`; tool/permission events add `tool_name`; `Interrupt`/`SessionEnd` add `reason`.

## Keyboard shortcuts & slash commands (Windows Electron defaults)
- **Approve:** `Enter` (`{ENTER}`)
- **Reject:** `Escape` (`{ESC}`); hold clears composer (`Alt+L`, `Ctrl+A`, `Backspace`)
- **Stop:** double `Escape` within 2s (`{ESC}`, wait ~160ms, `{ESC}` — first `Esc` arms stop confirmation, second stops the turn).
- **Voice / Dictation:** `Ctrl+Shift+D` (`^+d`) — note `Ctrl+D` opens the debug modal in Codex.
- **Focus composer:** `Alt+L` (`%l`)
- **Model picker:** `Alt+M` (`%m`) opens the `/model` submenu directly (even with draft text), then type the model's `display_name` (from `models_cache.json`) and press `Enter`.
- **Reasoning effort:** focus composer (`%l`), type `/reasoning`, `Enter`, type the submenu display label (`Light`, `Medium`, `High`, `Extra High`, `Max`, etc.), `Enter`.
- **Plan / Review:** focus composer (`%l`), type `/plan` + `Enter` (toggles plan mode), hold types `/review` + `Enter` (starts code review).
- **Ship:** focus composer (`%l`), type `push` + `Enter`.
