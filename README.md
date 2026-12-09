# Changes pane

Review what Claude changed without leaving Claude Code. A panel beside the chat shows your changes like `/diff`, updated as Claude works. Comment on lines, edit them in place, and send every comment to Claude in one message.

## Install

At the prompt of a Claude Code terminal session:

```
/plugin install changes --marketplace glenn33/claude-changes-pane
```

Or from a shell:

```
claude plugin install changes --marketplace glenn33/claude-changes-pane
```

Works best with `/tui fullscreen`, where the panel docks on the right.

## Use

`/changes` opens the panel and gives it the keyboard. Esc goes back to the prompt. `?` lists every key.

**Move around**

- ↑↓ or `j` `k` move · Ctrl+D / Ctrl+U half a page · the mouse wheel scrolls
- Tab / Shift+Tab next / previous file
- → opens a file, ← closes it · on a long line → ← scroll sideways · `w` wraps long lines instead
- `b` switches view: **Uncommitted** (the default), **Staged** (when something is staged), **Whole branch** (every commit since the branch left the base branch, plus what is not committed yet, marked ✎)

**Review**

- Select lines with Shift+↑↓ or `v`, or click a line and click again
- Enter comments on the selected lines · `c` on a file's row comments on the whole file
- `s` sends all comments to Claude · `x` twice deletes them
- `d` marks a file viewed: it folds and the next file opens. A new change to it unmarks it
- `o` previews a Markdown file, with changed paragraphs marked in the margin

**Change files**

- `e` edits the selected lines in place: Enter saves, Shift+Enter adds a line, Esc cancels
- **Discard** on a file's row puts it back as it was at the last commit (a new file is deleted). Click it twice. In the Staged view the same button is **Unstage**

Hover over a file's row for its buttons: Preview, Comment, Viewed, Discard. The header links the branch's GitHub pull request when there is one (needs `gh`).

Comments and viewed marks are kept with the conversation, so they survive a restart or `--resume`.

## Send comments from VS Code (optional)

`vscode/` holds a small **Send to Claude** extension. Click the **+** beside any line in VS Code, write a comment, and press **Send N to Claude** in the status bar. The comments arrive as a prompt in the Claude Code session working in that folder, once Claude is idle.

Build and install it (needs Node):

```
cd vscode && npm install && npm run package && code --install-extension send-to-claude.vsix
```

Which session gets the comments:

1. The session you picked last in this window, or one pinned to the folder in `~/.claude/review-inbox/bindings.json` (`{ "<folder path>": "<session id>" }`).
2. Otherwise the one session running in this folder.
3. Otherwise you choose from the running sessions (also: **Claude: Choose Claude session**).

Sessions register in `~/.claude/review-inbox/sessions/` and read comments from `~/.claude/review-inbox/inbox/<session id>/`.

## License

MIT
