# Cursor Thread Atlas

Find and resume threads across Cursor, Claude Code, Codex, and Grok Build. A thread brings together related conversations, decisions, and next actions for one piece of work. The sidebar groups threads by project and can show a thread under several projects or under **No project**.

## Find your thread and pick up the work

Three sample threads appear under `sample-app`, **Fix CSV export**, **Add a download preview**, and **Update empty-state copy**. Open **Fix CSV export** to see the Cursor investigation, the Claude Code review, and the saved decision and next test.

Use **Search** to find a thread by title. Reopen an original conversation from **Sessions**, or use **Copy Recap** to carry that thread’s context into a fresh chat.

![Thread Atlas showing three threads under sample-app and the saved decisions, next action, and linked conversations for Fix CSV export.](resources/thread-atlas-walkthrough.png)

_Thread Atlas with sample threads._

## Get started

1. For manual installation, get the `.vsix` for your extension host from [GitHub Releases](https://github.com/khalidsaidi/cursor-thread-atlas/releases) and run **Extensions: Install from VSIX…** in Cursor’s Command Palette. Then open **Thread Atlas** in the Activity Bar.
2. Open **History Sources** to see what Atlas can read on this machine. Choose **Refresh Local History** to import completed conversations from the available sources.
3. Expand the current project or use **Search**. The current workspace appears first. Search shows each result’s project and source. Select a conversation to reopen it.

## Download targets

| Cursor extension host | VSIX target    |
| --------------------- | -------------- |
| Windows x64           | `win32-x64`    |
| Windows ARM64         | `win32-arm64`  |
| macOS Intel           | `darwin-x64`   |
| macOS Apple silicon   | `darwin-arm64` |
| Linux x64             | `linux-x64`    |
| Linux ARM64           | `linux-arm64`  |

The [v0.0.56 release](https://github.com/khalidsaidi/cursor-thread-atlas/releases/tag/v0.0.56) uses one reviewed VSIX for all six hosts. Starting with v0.0.57, choose the target for the host that runs Atlas. For Atlas running in Windows Cursor with an attached WSL workspace, use the Windows target. For Atlas running in a Linux extension host, use the matching Linux target.

## Connect conversations and keep your place

1. Right-click a conversation and choose **Open Thread Details**. Use **Rename Thread** from the sidebar if you want to give the work its own name.
2. In Thread Details, choose **Link Conversation** and select a related conversation. This changes where it appears in Atlas. Its original session stays in its source app.
3. Choose **Edit Work** to save your goal, established findings, decisions, files or branches, and next actions.
4. Return to the work through the sidebar or Search. Use **Sessions** to open the original you want. For a fresh chat, choose **Copy Recap**. It includes your saved notes, original-session references, and labeled excerpts from the conversations. Review the text before pasting it.

Pin important work, pause it, or mark it done using the thread’s context menu. **Mark Thread Active** brings it to the top of its project. **Manage Hidden Projects** lets you hide or restore groups in the sidebar and Search. Work can appear under more than one project when it spans repositories.

## Supported history

| Source                         | What Atlas can use                                                                                                                                                      |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cursor                         | Completed conversations in a supported local Cursor history index. Reopen the original from that conversation’s Cursor workspace.                                       |
| Claude Code Desktop on Windows | Completed, unarchived desktop sessions in locally present Claude profiles, including sessions from the Windows app that use WSL. Originals open in Claude Code Desktop. |
| OpenAI Codex                   | Completed local Codex conversations. Open by thread link in Codex Desktop or by session ID in the Codex CLI.                                                            |
| Grok Build                     | Completed local Grok Build terminal sessions. Resume by session ID with the official Grok Build CLI.                                                                    |
| Older Thread Atlas records     | Saved history and recaps. Reopening the original depends on whether Atlas can match it to an available source.                                                          |

Atlas imports on demand. After a chat finishes, select **Refresh** to bring it in. **History Sources** shows available, missing, or unsupported history and the last successful refresh for each source. If one source becomes unavailable, Atlas keeps what it already saved and can still import from available sources.

## Local data and upgrades

Atlas reads source history locally and opens Cursor’s history database read-only. It stores imported titles, source references, short response excerpts, and the notes and organization you add in Cursor’s extension storage. **Copy Recap** writes the recap to your system clipboard.

If you’re upgrading from v0.0.50 with Atlas hooks installed, run **Thread Atlas: Uninstall Hooks** in that version before installing the new VSIX. This removes the old hooks while keeping the archive. Then open the new version and refresh.

The current release reads older archives in place and stores new changes in a single snapshot. Older versions still read the earlier state files after a downgrade. Edits saved in the new snapshot are available when you return to the current release.

[Report an installation or compatibility issue](https://github.com/khalidsaidi/cursor-thread-atlas/issues)
