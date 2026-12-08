# Changes pane

A Claude Code mod: a panel beside the chat with your uncommitted changes, drawn like `/diff`, new files included. Files you have staged are marked **staged** (or **partly staged**). Press `b` to see only what is staged, or the whole branch: all its commits since it left the base branch plus what is not committed yet (marked ✎). Select lines, comment on them or on whole files, edit lines in place, and send every comment to Claude in one message.

## Use

`/changes` opens and focuses the panel. Esc goes back to the prompt.

- ↑↓ move · Tab / Shift+Tab jump between files
- → ← (or `l` `h`) scroll long lines sideways; → on a closed file opens it, ← at the left edge closes it
- `w` switches between scrolling long lines sideways and wrapping them onto the next rows
- Mouse wheel scrolls the panel
- Shift+↑↓ or a click select lines · Enter comment · `c` comment on the file · `e` edit lines
- `d` (or **Viewed** on a file) marks it viewed: it folds and the next file opens; a new change to it unmarks it. Each view keeps its own marks
- `o` (or **Preview** on a file) previews a Markdown file rendered; `o` or Esc goes back to the diff
- `b`, or **Uncommitted** / **Staged** / **Whole branch** at the top, switches between uncommitted changes (the default), only staged changes (shown while something is staged), and the whole branch
- `s` send all comments · `x` clear · `r` refresh · `m` one file / many files open

In whole-branch view the top of the list shows the branch's commits. The header links the GitHub PR for the branch when there is one (needs `gh`).

Works best with `/tui fullscreen`, where the panel docks on the right.

## Send comments from VS Code

`vscode/` holds the **Send to Claude** extension. Click the **+** beside any line (in a diff or a normal file), write a comment, and press **Send N to Claude** in the status bar. The batch arrives as a prompt in the Claude Code session working in that folder, once Claude is idle.

How a window finds its session:

1. The one running session in that folder.
2. Otherwise you pick one from the list of running sessions (also: **Claude: Choose Claude session**).

To pin a folder to a session yourself (for example from a script that opens VS Code for a session), write `{ "<folder path>": "<session id>" }` to `~/.claude/review-inbox/bindings.json`.

Each session registers in `~/.claude/review-inbox/sessions/` and reads batches from `~/.claude/review-inbox/inbox/<session id>/`.

Build and install: `cd vscode && npm install && npm run package && code --install-extension send-to-claude.vsix`

## Install

At the prompt of a terminal session:

```
/plugin install changes --marketplace glenn33/claude-changes-pane
```

From a shell:

```
claude plugin install changes --marketplace glenn33/claude-changes-pane
```

While the repository is private, your machine needs a git credential for github.com (an SSH key, or `gh auth login` then `gh auth setup-git`).
