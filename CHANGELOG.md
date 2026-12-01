# Changelog

## [Unreleased]

## [0.0.57]

- Package Windows x64 and ARM64, macOS Intel and Apple silicon, and Linux x64 and ARM64 as separate downloads.
- Import completed OpenAI Codex and Grok Build conversations through **Refresh**. Find them by project and reopen supported originals from Atlas.
- Use one connector contract for history discovery, import, session references, and reopening.

## [0.0.56]

### Keep the work behind two conversations

The Goal Guardian documentation review had a Cursor conversation about the commit and a Claude Code conversation about what the repo was trying to achieve. Link them with **Link Conversation**, then use **Edit Work** to save the decision to use current `main` for release claims and the next check for platform and real-model evidence.

The **Sessions** section keeps both originals available. **Copy Recap** gives a fresh chat the saved goal, findings, decisions, next actions, and source references, with transcript excerpts labeled separately.

- **History Sources** reports what Atlas can read and when each source last refreshed successfully. An unavailable source keeps its previously saved sessions.
- The sidebar brings the current workspace and active work forward. **Search** shows the project and source for original conversations.
- Refresh keeps your saved work and assignments. If a refresh stops before saving, reopening Atlas loads the last committed archive.

The v0.0.56 VSIX passed [native package checks](https://github.com/khalidsaidi/cursor-thread-atlas/actions/runs/46549015822) on Windows x64 and ARM64, macOS Intel and Apple silicon, and Linux x64 and ARM64.

Install the VSIX in Cursor with **Extensions: Install from VSIX…**. Open **Thread Atlas**, choose **History Sources**, then select **Refresh Local History**. Claude Code import supports Desktop on Windows, including its WSL sessions.

[Earlier extension changes](https://github.com/khalidsaidi/cursor-thread-atlas/blob/main/apps/extension/CHANGELOG.md) · [Support](https://github.com/khalidsaidi/cursor-thread-atlas/issues)
