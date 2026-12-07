import type { EngineInterface } from 'claude-code'

// Receives review comments from the Send to Claude VS Code extension (vscode/).
//   ~/.claude/review-inbox/sessions/<id>.json  this session's entry, refreshed while it runs
//   ~/.claude/review-inbox/inbox/<id>/*.json   batches sent to this session: { text }
const POLL_MS = 1000
const HEARTBEAT_MS = 30_000
const MAX_TEXT = 200_000

let base = ''
let me = ''
let sending = false

async function announce($: EngineInterface) {
  const cwd = await $.session.cwd()
  const git = (argv: string[]) => $.process.run(['git', ...argv], { cwd }).then(r => r.stdout.trim()).catch(() => '')
  const entry = {
    id: me,
    cwd,
    root: (await git(['rev-parse', '--show-toplevel'])) || cwd,
    branch: await git(['branch', '--show-current']),
    seenAt: Date.now(),
  }
  await $.fs.write(`${base}/sessions/${me}.json`, JSON.stringify(entry))
}

function textOf(raw: string): string {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && 'text' in parsed && typeof parsed.text === 'string') return parsed.text
  } catch {
    // an unreadable batch is skipped below
  }
  return ''
}

async function deliver($: EngineInterface) {
  if (sending) return
  const dir = `${base}/inbox/${me}`
  const found = await $.fs.list(dir).catch(() => [])
  const batches = found
    .filter(f => f.kind === 'file' && f.name.endsWith('.json') && !f.name.startsWith('.'))
    .sort((a, b) => a.name.localeCompare(b.name))
  if (!batches.length) return
  sending = true
  try {
    for (const f of batches) {
      const path = `${dir}/${f.name}`
      const raw = await $.fs.read(path).catch(() => '')
      // Removed before submitting, so a batch is never sent twice.
      await $.fs.remove(path).catch(() => undefined)
      const text = textOf(raw)
      if (!text.trim() || text.length > MAX_TEXT) {
        $.ui.log(`Skipped an unreadable review batch (${f.name})`, { to: 'debug' })
        continue
      }
      $.ui.toast('Review comments from VS Code queued for Claude')
      // Waits until Claude is idle, then runs as its own turn.
      await $.prompt.submit({ text, asUser: true })
    }
  } finally {
    sending = false
  }
}

export async function startInbox($: EngineInterface) {
  base = `${(await $.env.get('HOME')) ?? ''}/.claude/review-inbox`
  me = await $.session.id()
  await announce($)
  $.clock.every(HEARTBEAT_MS, () => void announce($))
  $.clock.every(POLL_MS, () => void deliver($))
}

export async function endInbox($: EngineInterface) {
  if (me) await $.fs.remove(`${base}/sessions/${me}.json`).catch(() => undefined)
}
