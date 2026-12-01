# Thread Atlas

Pick up project work across Cursor, Claude Code, Codex, and Grok Build. Link related conversations in one place, save what you decided, and return to the exact session you need.

## One piece of work in Goal Guardian

In the Goal Guardian documentation review, **Goal Guardian commit review** in Cursor and **Repo main ideas vs intent** in Claude Code both informed the same work. Atlas links them under **Goal Guardian documentation verification**. The saved decision is to use the current `main` branch for release claims. The next action is to check which platforms ran package checks and where real-model evidence exists.

Open either original from **Sessions** to get its full history, or choose **Copy Recap** to carry the saved goal, decision, next action, and source references into a fresh chat.

![Thread Atlas in Cursor showing Goal Guardian documentation verification, its saved decision and next action, and both linked conversations.](apps/extension/resources/goal-guardian-walkthrough.png)

_Thread Atlas v0.0.56 with sample data based on the Goal Guardian walkthrough._

## Install and import your first conversations

1. Get the `.vsix` for your extension host from [GitHub Releases](https://github.com/khalidsaidi/cursor-thread-atlas/releases).
2. In Cursor’s Command Palette, run **Extensions: Install from VSIX…** and select the file.
3. Open **Thread Atlas** in the Activity Bar. In **History Sources**, check what Atlas found and choose **Refresh Local History** to import completed conversations.
4. Expand the current project or use **Search**. Right-click a conversation and choose **Open Thread Details**, then **Link Conversation** and **Edit Work**.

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

## History sources and local data

| Source                         | Available history                                                                                                              |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| Cursor                         | Completed conversations from a supported local Cursor history index. Reopen a conversation from its original Cursor workspace. |
| Claude Code Desktop on Windows | Completed, unarchived sessions from local Claude profiles, including WSL sessions opened from the Windows app.                 |
| OpenAI Codex                   | Completed local Codex conversations. Open by thread link in Codex Desktop or by session ID in the Codex CLI.                   |
| Grok Build                     | Completed local Grok Build terminal sessions. Resume by session ID with the official Grok Build CLI.                           |
| Earlier Thread Atlas records   | Saved history and recaps. Original sessions can be reopened when Atlas can match them to an available source.                  |

Atlas imports when you choose **Refresh**. It reads Cursor history in read-only mode and stores titles, source references, short excerpts, and your saved work in Cursor’s local extension storage. **Copy Recap** puts a handoff on your clipboard so you can review it before pasting.

## Build a platform package

Run `pnpm package:vsix --target linux-x64` for one target or `pnpm package:vsix --target all` for all six. Use the **Native release packages** workflow to run each VSIX on its matching host and produce a checksum receipt.

## Add a history source

Implement the [conversation source contract](apps/extension/src/sources/registry.ts) and register it in [the source list](apps/extension/src/sources/index.ts). The connector discovers its local store, reads completed conversations, and opens the original by its stable session ID. Atlas uses that same source and ID for refresh, search, linked work, and recaps. Models available inside an already supported app inherit its connector.

Read the [release notes](CHANGELOG.md) or [report an installation or compatibility issue](https://github.com/khalidsaidi/cursor-thread-atlas/issues).
