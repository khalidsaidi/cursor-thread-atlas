# Change Log

All notable changes to the "cursor-thread-atlas" extension will be documented in this file.

Check [Keep a Changelog](http://keepachangelog.com/) for recommendations on how to structure this file.

## [Unreleased]

## [0.0.60]

- Lead with the everyday workflow of finding a thread and picking up where you left off.

## [0.0.59]

- Clarify how Thread Atlas displays threads in the sidebar.

## [0.0.58]

- Update the guide and walkthrough to show how to find and resume one of several threads.

## [0.0.57]

- Package Windows x64 and ARM64, macOS Intel and Apple silicon, and Linux x64 and ARM64 as separate downloads.
- Import completed OpenAI Codex and Grok Build conversations through **Refresh**. Find them by project and reopen supported originals from Atlas.
- Use one connector contract for history discovery, import, session references, and reopening.

## [0.0.56]

Use **Link Conversation** to group related chats. Open either original from **Sessions**, or use **Copy Recap** to continue in a fresh chat.

- Link related Cursor and Claude Code conversations in a single thread. Open each original from the list of sessions.
- Save your goal, established findings, decisions, files or branches, and next actions in **Edit Work**. **Copy Recap** includes those notes and references to the originals.
- See which history sources Atlas can read and when each last refreshed successfully. If a source becomes unavailable, its saved sessions stay in the archive.
- Return to your current project and recently updated active work from the sidebar.

The v0.0.56 VSIX passed [native package checks](https://github.com/khalidsaidi/cursor-thread-atlas/actions/runs/46549015822) on Windows x64 and ARM64, macOS Intel and Apple silicon, and Linux x64 and ARM64.

## [0.0.55]

- Explain where history comes from on first launch and link to source diagnostics.
- Save the archive as one snapshot. Older archives load in place and move to the new format on the first save. Unreadable state now surfaces an error.

## [0.0.52–0.0.54]

- Import completed Cursor and Claude Code Desktop conversations on Refresh.
- Browse sessions by project, search by title and source, and reopen originals.
- Hide or restore projects and copy a recap with a complete progress excerpt and original session reference.

## [0.0.17] - 2026-02-02

### Fixed

- Status indicator: use plain ASCII in the status bar (Cursor may strip codicons/non-ASCII).
- Setup: show last-event age and refresh quickly when events arrive.
- Hooks config I/O: use Node fs for more reliable reads/writes across WSL setups.

### Changed

- Safer cleanup of redundant Thread Atlas hook installs (keep only the active hooks.json).
