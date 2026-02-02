# Cursor Thread Atlas

Turn every Cursor chat into a cross-repo thread you can resume anytime.

## User Guide

### What it captures
- Hook events: `beforeSubmitPrompt`, `afterAgentResponse`, `afterFileEdit`, `stop`.
- Truncated prompt/response text (default 4k chars) + lengths.
- File paths and edit counts (no old/new content stored).
- Session and thread metadata (timestamps, project roots, summaries).

### What it does NOT capture
- No full file diffs or raw file contents.
- No shell history or terminal output.
- No cloud sync unless explicitly enabled (local-first default).

### Quick start (60 seconds)
1) Install the extension
2) Open the **Thread Atlas** view (Activity Bar)
3) Click **Enable tracking**
4) Restart Cursor once
5) Send a prompt in Cursor Agent - Threads should start appearing

If you prefer the Command Palette:
- Run **Thread Atlas: Install Hooks (Global)**, then restart.

### How threads work
- A **Session** groups hook events for a single conversation.
- A **Thread** can include sessions across multiple projects.
- Threads are assigned with a baseline scorer (text similarity, recency, file overlap, pin, etc.).
- If confidence is low, the UI hints: "Multiple possible threads".

### Correct threads
Manual actions improve quality and create training examples:
- **Move Session** to another thread
- **Merge Threads**
- **Rename**, **Pin**, **Pause**, **Mark Done**

### Learning (local only)
- Learning uses your corrections to evolve a scoring formula locally.
- Baseline remains the safe fallback.
- Use **Improve Threading (Learn)** when you have enough corrections.
- You can **Lock** the model to prevent replacement and review a candidate model.

### Disable / uninstall / delete data
- Run **Thread Atlas: Uninstall Hooks** to remove hooks.
- Disable the extension to stop all processing.
- Delete local data in your extension global storage directory to wipe state.

## Key Commands
- Thread Atlas: Install Hooks (Global)
- Thread Atlas: Diagnostic Report
- Thread Atlas: Improve Threading (Learn)
- Thread Atlas: Revert to Baseline
- Thread Atlas: Self Check

## Settings
- `threadAtlas.threading.mode`: `baseline` or `learned`
- `threadAtlas.threading.lockLearnedModel`: prevent replacing the learned model

## Release Notes

### 0.0.17
- Status bar indicator works reliably in Cursor (ASCII + color).
- Setup panel shows last-event age and updates quickly on live capture.
