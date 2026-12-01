# Changelog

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

### Keep the work behind two conversations

Use **Link Conversation** to group related chats and **Edit Work** to save a decision and next action.

The **Sessions** section keeps both originals available. **Copy Recap** gives a fresh chat the saved goal, findings, decisions, next actions, and source references, with transcript excerpts labeled separately.

- **History Sources** reports what Atlas can read and when each source last refreshed successfully. An unavailable source keeps its previously saved sessions.
- The sidebar brings the current workspace and active work forward. **Search** shows the project and source for original conversations.
- Refresh keeps your saved work and assignments. If a refresh stops before saving, reopening Atlas loads the last committed archive.

The v0.0.56 VSIX passed [native package checks](https://github.com/khalidsaidi/cursor-thread-atlas/actions/runs/46549015822) on Windows x64 and ARM64, macOS Intel and Apple silicon, and Linux x64 and ARM64.

Install the VSIX in Cursor with **Extensions: Install from VSIX…**. Open **Thread Atlas**, choose **History Sources**, then select **Refresh Local History**. Claude Code import supports Desktop on Windows, including its WSL sessions.

[Earlier extension changes](https://github.com/khalidsaidi/cursor-thread-atlas/blob/main/apps/extension/CHANGELOG.md) · [Support](https://github.com/khalidsaidi/cursor-thread-atlas/issues)
