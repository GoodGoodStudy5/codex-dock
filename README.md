# Codex Dock — Session Manager

**English** · [简体中文](./README.zh-CN.md)

Find a previous Codex conversation by project or title, then continue it in the official Codex editor. This VS Code extension adds a sidebar for organizing sessions and checking account usage on your workspace host.

[Install from Marketplace](https://marketplace.visualstudio.com/items?itemName=goodgoodstudy5.codex-dock) · [Release notes](./CHANGELOG.md) · [Report an issue](https://github.com/GoodGoodStudy5/codex-dock/issues)

## Get started

1. In VS Code 1.96.2 or later, install and enable [OpenAI Codex](https://marketplace.visualstudio.com/items?itemName=openai.chatgpt) and **Codex Dock — Session Manager** by **GoodGoodStudy5**.
2. Open a folder or workspace and select **Codex Dock** in the Activity Bar.
3. Type part of a title to find a session. Select an unarchived session to resume it, or choose **New Session** in the sidebar or editor title bar. Codex saves the new conversation when you send the first message.

> [!IMPORTANT]
> By default, the extension archives eligible sessions in the current workspace after more than **7 days** without updates. This changes their status in Codex. Set `codexSessionManager.autoArchiveDays` to `0` to disable automatic archiving.

## Find and organize sessions

**Workspace** shows conversations associated with the current project. **All sessions** includes other projects on the same host. Both views include archived sessions. Search matches titles only.

| Task | How |
| --- | --- |
| Return to recent work | Select **Recently used** for sessions opened from this sidebar in the last seven days. |
| Keep a session visible | Hover over the session and pin it. Pins stay first when you sort by last update, last opening or title. |
| Organize a project | Create a group and drag sessions into it. Each workspace keeps its own groups and pins. |
| Archive a session | Drag it to **Archived**. Like renaming, archiving updates the conversation in Codex. |
| Restore a session | Select it in **Archived** or drag it into any other group. Restoring restarts the count of days without updates. |

Automatic archiving stays within the current workspace even in **All sessions**. It skips pinned sessions, sessions detected as open in this window, and turns marked as running, awaiting input or unknown. Tabs in other windows and drafts without a session ID may go undetected.

## Work with Codex tabs

Selecting an open session focuses its tab. New sessions open alongside the oldest open Codex tab. If no Codex tab is open, the extension creates a locked editor group on the right. A new Codex tab opened elsewhere in the window moves to the same group.

After a restart, the extension reopens saved conversations that were still open and locks editor groups that contain only Codex tabs.

If a saved conversation stops responding, right-click its tab and choose **Reload Current Codex Tab**. Save unsent text and attachments elsewhere first. The editor may discard them on reload.

After a possible wake from sleep, `codexSessionManager.resumeRecovery` controls what happens to the current saved conversation. The default `manual` asks before reloading. Choose `off` to disable recovery or `auto` to reload automatically. Remote hosts may miss a local sleep event.

### Continue a conversation that is in use

Codex lets one program write to a conversation at a time. If Codex reports that a conversation is open in another app, you can take it over from the current window:

1. Right-click the tab and choose **Reload Current Codex Tab**, then confirm the reload.
2. Check the program path and the session IDs in the next prompt. The program can be another editor window, the ChatGPT or Codex desktop app, or Codex in a terminal.
3. Choose **Stop process and reload**. This stops the Codex process and interrupts every conversation listed.

This works in local and remote workspaces on macOS and Linux and requires `lsof` on the workspace host. Without `lsof`, or on Windows, the tab reloads without this check.

## Where sessions and usage come from

The sidebar reads sessions and account usage from the machine running the workspace. With Remote SSH, check the account on the remote machine. With Dev Containers, check the account inside the container. **Account & Usage** shows the email address, plan, available usage limits and reset times for that account. Collapse the section before sharing your screen if you want to hide the address.

If a session is missing, switch to **All sessions**, clear the search and status filters, then check the host label. The extension uses `codexSessionManager.codexHome` when set, otherwise `CODEX_HOME` or `~/.codex`.

The extension reads Codex metadata and recent log events to determine session status. It stores workspace associations in VS Code and uses the official Codex app-server for renaming, archiving and restoring. It keeps no full-text conversation index and operates no separate cloud service.

## Development

Run `npm ci` to install dependencies, `npm test` to compile and test, and `npm run package` to build a VSIX in `.output/releases/`.

[Contributing](./CONTRIBUTING.md) · [MIT license](./LICENSE)

## Acknowledgments

Codex Dock is independently maintained from [Codex Ext v0.6.21](https://github.com/wzrzt/codex-ext/tree/v0.6.21). Thanks to Rain Wei for the original project, distributed under the [MIT license](./LICENSE).
