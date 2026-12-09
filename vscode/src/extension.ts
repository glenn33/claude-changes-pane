import * as fs from 'fs/promises'
import * as os from 'os'
import * as path from 'path'
import * as vscode from 'vscode'

// Shared with the changes mod (hooks/inbox.ts).
const BASE = path.join(os.homedir(), '.claude', 'review-inbox')
const LIVE_MS = 90_000
const MAX_SNIPPET_LINES = 40
const PICKUP_MS = 5000

type Session = { id: string; cwd: string; root: string; branch: string; seenAt: number }

class Note implements vscode.Comment {
  mode = vscode.CommentMode.Preview
  author = { name: 'You' }
  constructor(public body: string) {}
}

const threads = new Set<vscode.CommentThread>()
let chosen: Session | undefined
let status: vscode.StatusBarItem

function folders(): string[] {
  return (vscode.workspace.workspaceFolders ?? []).map(f => f.uri.fsPath)
}

// A session working in this folder or below it. One in a parent folder (a main checkout above `.worktrees/x`) is only offered in the picker.
const inFolder = (p: string) => folders().some(f => p === f || p.startsWith(f + path.sep))
const aboveFolder = (p: string) => folders().some(f => f.startsWith(p + path.sep))

async function liveSessions(): Promise<Session[]> {
  const dir = path.join(BASE, 'sessions')
  const names = await fs.readdir(dir).catch(() => [] as string[])
  const all = await Promise.all(
    names.filter(n => n.endsWith('.json')).map(n => fs.readFile(path.join(dir, n), 'utf8').then(t => JSON.parse(t) as Session).catch(() => undefined)),
  )
  return all.filter((s): s is Session => !!s && Date.now() - s.seenAt < LIVE_MS).sort((a, b) => b.seenAt - a.seenAt)
}

// A session pinned to this folder in bindings.json, by whatever opened the window for it.
async function boundSessionId(): Promise<string | undefined> {
  const raw = await fs.readFile(path.join(BASE, 'bindings.json'), 'utf8').catch(() => '{}')
  try {
    const bindings = JSON.parse(raw) as Record<string, string>
    return folders().map(f => bindings[f]).find(Boolean)
  } catch {
    void vscode.window.showWarningMessage('~/.claude/review-inbox/bindings.json is not valid JSON, so it was ignored.')
    return undefined
  }
}

const describe = (s: Session) => `${s.branch || 'detached'} · ${path.basename(s.root)}`

async function pickSession(): Promise<Session | undefined> {
  const live = await liveSessions()
  if (!live.length) {
    void vscode.window.showWarningMessage('No running Claude Code session found. Start one with the changes mod enabled.')
    return undefined
  }
  const near = (s: Session) => Number(inFolder(s.root)) * 2 + Number(aboveFolder(s.root))
  const items = [...live]
    .sort((a, b) => near(b) - near(a))
    .map(s => ({ label: describe(s), description: inFolder(s.root) ? 'this folder' : s.root, detail: `session ${s.id.slice(0, 8)}`, s }))
  const pick = await vscode.window.showQuickPick(items, { placeHolder: 'Send comments to which Claude session?' })
  if (pick) chosen = pick.s
  updateStatus()
  return pick?.s
}

async function target(): Promise<Session | undefined> {
  const live = await liveSessions()
  if (chosen && live.some(s => s.id === chosen!.id)) return chosen
  const bound = await boundSessionId()
  const fromButton = live.find(s => s.id === bound)
  if (fromButton) return (chosen = fromButton)
  const here = live.filter(s => inFolder(s.root))
  if (here.length === 1) return (chosen = here[0])
  return pickSession()
}

function codeFence(doc: vscode.TextDocument, range: vscode.Range): string {
  const last = Math.min(range.end.line, range.start.line + MAX_SNIPPET_LINES - 1)
  const lines: string[] = []
  for (let i = range.start.line; i <= last && i < doc.lineCount; i++) lines.push(doc.lineAt(i).text)
  if (last < range.end.line) lines.push(`… ${range.end.line - last} more lines`)
  return '```' + doc.languageId + '\n' + lines.join('\n') + '\n```'
}

async function threadText(thread: vscode.CommentThread, n: number): Promise<string> {
  const file = vscode.workspace.asRelativePath(thread.uri.with({ scheme: 'file', query: '' }))
  const old = thread.uri.scheme === 'file' ? '' : ' (old version)'
  const range = thread.range ?? new vscode.Range(0, 0, 0, 0)
  const lines = range.start.line === range.end.line ? `${range.start.line + 1}` : `${range.start.line + 1}-${range.end.line + 1}`
  const doc = await vscode.workspace.openTextDocument(thread.uri)
  const body = thread.comments.map(c => (typeof c.body === 'string' ? c.body : c.body.value)).join('\n')
  return `${n}. ${file}:${lines}${old}\n${codeFence(doc, range)}\n${body}`
}

async function send() {
  const pending = [...threads].filter(t => t.comments.length)
  if (!pending.length) {
    void vscode.window.showInformationMessage('No comments yet: click the + beside a line to add one.')
    return
  }
  const session = await target()
  if (!session) return
  const parts = await Promise.all(pending.map((t, k) => threadText(t, k + 1)))
  const text = ['Review comments from VS Code. Address each one:', ...parts].join('\n\n')

  const dir = path.join(BASE, 'inbox', session.id)
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  const name = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`
  // Written aside, then renamed in, so the mod never reads half a batch.
  await fs.writeFile(path.join(dir, `.${name}`), JSON.stringify({ text }), { mode: 0o600 })
  await fs.rename(path.join(dir, `.${name}`), path.join(dir, name))

  clear()
  void vscode.window.showInformationMessage(`Sent ${pending.length} comment${pending.length === 1 ? '' : 's'} to Claude (${describe(session)})`)
  // A running session picks a batch up within a second; one still there means the session stopped.
  setTimeout(() => {
    void fs.access(path.join(dir, name)).then(
      () => vscode.window.showWarningMessage(`Claude has not picked up your comments: is the session on ${describe(session)} still running? They are kept in ${dir}.`),
      () => undefined,
    )
  }, PICKUP_MS)
}

function clear() {
  threads.forEach(t => t.dispose())
  threads.clear()
  updateStatus()
}

function updateStatus() {
  const n = [...threads].filter(t => t.comments.length).length
  status.text = `$(comment-discussion) Send ${n} to Claude`
  status.tooltip = chosen ? `To ${describe(chosen)} — click to send` : 'Click to send'
  if (n) status.show()
  else status.hide()
}

export function activate(context: vscode.ExtensionContext) {
  const controller = vscode.comments.createCommentController('send-to-claude', 'Send to Claude')
  controller.options = { prompt: 'Comment for Claude', placeHolder: 'Ask or ask for a change…' }
  controller.commentingRangeProvider = {
    provideCommentingRanges: doc => (['file', 'git'].includes(doc.uri.scheme) ? [new vscode.Range(0, 0, Math.max(0, doc.lineCount - 1), 0)] : []),
  }

  status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100)
  status.command = 'sendToClaude.send'

  context.subscriptions.push(
    controller,
    status,
    vscode.commands.registerCommand('sendToClaude.addComment', (reply: vscode.CommentReply) => {
      const thread = reply.thread
      thread.comments = [...thread.comments, new Note(reply.text)]
      thread.label = 'For Claude'
      thread.canReply = true
      threads.add(thread)
      updateStatus()
    }),
    vscode.commands.registerCommand('sendToClaude.deleteThread', (thread: vscode.CommentThread) => {
      threads.delete(thread)
      thread.dispose()
      updateStatus()
    }),
    vscode.commands.registerCommand('sendToClaude.send', send),
    vscode.commands.registerCommand('sendToClaude.pickSession', pickSession),
    vscode.commands.registerCommand('sendToClaude.clear', clear),
  )
  updateStatus()
}

export function deactivate() {}
