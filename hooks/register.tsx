import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { DiffLine, Pr, ReviewComment, View } from '../types'
import { endInbox, startInbox } from './inbox'

const PANE = 'changes'
const MAX_NEW_FILES = 30
const MAX_COMMITS = 15
const PR_TTL_MS = 60_000
const WHEEL_ROWS = 3
const START_VIEW: View = { cursor: 0, anchor: -1, top: 0, col: 0, wrap: false, open: [], multi: false, box: '' }
const PAN = 8
const whereAtom = atom({ plugin: 'changes', key: 'where' } as const, '', { shape: 'where-1' })
const linesAtom = atom({ plugin: 'changes', key: 'lines' } as const, [], { shape: 'lines-2' })
const viewAtom = atom({ plugin: 'changes', key: 'view' } as const, START_VIEW, { shape: 'view-7' })
const commentsAtom = atom({ plugin: 'changes', key: 'comments' } as const, [], { shape: 'comments-1' })
const prAtom = atom({ plugin: 'changes', key: 'pr' } as const, null, { shape: 'pr-1' })

// Module values the ui.key hook reads synchronously: it must answer within 50 ms.
let bodyRows = 30
// Columns a wrapped code line gets per row, set while drawing.
let wrapCols = 60
let editing = false
let selecting = false
let root = ''
// The repo the pane shows: the session's, or another worktree of it that Claude last edited.
let target = ''
let prLookup = { branch: '', at: 0 }
const EDIT_MAX_ROWS = 10

const KEYS = new Set([
  'down', 'up', 'j', 'k', 'pagedown', 'pageup', 'left', 'right', 'return', 'c',
  'space', 'v', 'n', 'p', ']', '[', 's', 'x', 'r', 'm', 'tab', 'e', 'i', 'h', 'l', 'w',
])

type Row = { kind: 'line'; i: number } | { kind: 'cont'; i: number; part: number } | { kind: 'comment'; c: number }

const isCode = (l: DiffLine) => l.kind === 'add' || l.kind === 'del' || l.kind === 'ctx'
const keyOf = (l: DiffLine) => `${l.kind}:${l.no}`
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`
const chunks = (s: string) => s.match(new RegExp(`.{1,${wrapCols}}`, 'g')) ?? ['']

const run = ($: EngineInterface, argv: readonly string[]) => $.process.run(argv, target ? { cwd: target } : undefined)

async function follow($: EngineInterface, file: string) {
  const dir = file.slice(0, file.lastIndexOf('/')) || '/'
  const at = { cwd: dir }
  const common = ['git', 'rev-parse', '--path-format=absolute', '--git-common-dir']
  const top = await $.process.run(['git', 'rev-parse', '--show-toplevel'], at).catch(() => undefined)
  if (!top || top.exitCode !== 0) return
  const theirs = (await $.process.run(common, at)).stdout.trim()
  const ours = (await $.process.run(common)).stdout.trim()
  if (theirs && theirs === ours) target = top.stdout.trim()
}

function parse(text: string, extraNote: string): DiffLine[] {
  const out: DiffLine[] = []
  let file = ''
  let header: DiffLine | undefined
  let oldNo = 0
  let newNo = 0
  for (const line of text.split('\n')) {
    if (line.startsWith('diff --git')) {
      file = line.replace(/^diff --git a\/.* b\//, '')
      header = { kind: 'file', text: file, file, no: 0, adds: 0, dels: 0 }
      out.push(header)
    } else if (/^(index |--- |\+\+\+ |new file mode|deleted file mode|similarity|rename |old mode|new mode|\\)/.test(line)) {
      continue
    } else if (line.startsWith('@@')) {
      const m = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)/)
      oldNo = m ? Number(m[1]) : 0
      newNo = m ? Number(m[2]) : 0
      out.push({ kind: 'hunk', text: line.replace(/^@@[^@]*@@\s?/, ''), file, no: 0, adds: 0, dels: 0 })
    } else if (line.startsWith('+')) {
      out.push({ kind: 'add', text: line.slice(1), file, no: newNo++, adds: 0, dels: 0 })
      if (header) header.adds++
    } else if (line.startsWith('-')) {
      out.push({ kind: 'del', text: line.slice(1), file, no: oldNo++, adds: 0, dels: 0 })
      if (header) header.dels++
    } else if (line.startsWith(' ')) {
      out.push({ kind: 'ctx', text: line.slice(1), file, no: newNo++, adds: 0, dels: 0 })
      oldNo++
    }
  }
  if (extraNote) out.push({ kind: 'note', text: extraNote, file: '', no: 0, adds: 0, dels: 0 })
  return out
}

async function collect($: EngineInterface): Promise<DiffLine[]> {
  const inRepo = await run($, ['git', 'rev-parse', '--is-inside-work-tree'])
  if (inRepo.exitCode !== 0) return []
  const tracked = await run($, ['git', 'diff', 'HEAD', '--no-color', '--no-ext-diff'])
  const untracked = await run($, ['git', 'ls-files', '--others', '--exclude-standard'])
  const newFiles = untracked.stdout.split('\n').filter(Boolean)
  let text = tracked.stdout
  for (const file of newFiles.slice(0, MAX_NEW_FILES)) {
    const one = await run($, ['git', 'diff', '--no-index', '--no-color', '--', '/dev/null', file])
    text += one.stdout
  }
  const extra = newFiles.length > MAX_NEW_FILES ? `…and ${newFiles.length - MAX_NEW_FILES} more new files` : ''
  return parse(text, extra)
}

async function commitLines($: EngineInterface, branch: string): Promise<DiffLine[]> {
  let base = ''
  for (const ref of ['origin/HEAD', 'origin/master', 'origin/main']) {
    const ok = await run($, ['git', 'rev-parse', '--verify', '--quiet', ref])
    if (ok.exitCode === 0) {
      base = ref
      break
    }
  }
  if (!base || base === `origin/${branch}`) return []
  const count = Number((await run($, ['git', 'rev-list', '--count', `${base}..HEAD`])).stdout.trim()) || 0
  if (!count) return []
  const log = await run($, ['git', 'log', '--no-color', '--format=%h %s', '-n', String(MAX_COMMITS), `${base}..HEAD`])
  const note = (text: string): DiffLine => ({ kind: 'note', text, file: '', no: 0, adds: 0, dels: 0 })
  const rows = log.stdout.split('\n').filter(Boolean).map((text): DiffLine => ({ kind: 'commit', text, file: '', no: 0, adds: 0, dels: 0 }))
  const more = count > rows.length ? [note(`…and ${count - rows.length} more`)] : []
  return [note(`${plural(count, 'commit')} on this branch (vs ${base.replace('origin/', '')})`), ...rows, ...more]
}

async function refreshPr($: EngineInterface, branch: string, force: boolean) {
  if (!branch) return update($, prAtom, () => null)
  const fresh = prLookup.branch === branch && Date.now() - prLookup.at < PR_TTL_MS
  if (fresh && !force) return
  prLookup = { branch, at: Date.now() }
  const out = await run($, ['gh', 'pr', 'view', '--json', 'number,url,title,state']).catch(() => undefined)
  let pr: Pr | null = null
  if (out && out.exitCode === 0) {
    try {
      pr = JSON.parse(out.stdout) as Pr
    } catch {
      pr = null
    }
  }
  await update($, prAtom, () => pr)
}

async function refresh($: EngineInterface, force = false) {
  const diff = await collect($)
  const cwd = await $.session.cwd()
  root = (await run($, ['git', 'rev-parse', '--show-toplevel'])).stdout.trim() || cwd
  const branch = (await run($, ['git', 'branch', '--show-current'])).stdout.trim()
  const where = `${root.split('/').pop() ?? root} · ${branch || 'detached'}`
  const found = [...(await commitLines($, branch)), ...diff]
  const firstFile = Math.max(0, found.findIndex(l => l.kind === 'file'))
  await update($, linesAtom, () => found)
  await update($, whereAtom, () => where)
  await update($, viewAtom, v => (found[v.cursor]?.kind === 'commit' || found[v.cursor]?.kind === 'note' ? { ...v, cursor: firstFile, top: 0 } : v))
  await refreshPr($, branch, force)
}

function buildRows(lines: DiffLine[], view: View, comments: ReviewComment[]): Row[] {
  const rows: Row[] = []
  lines.forEach((l, i) => {
    if (l.kind !== 'file' && l.kind !== 'commit' && l.kind !== 'note' && !view.open.includes(l.file)) return
    rows.push({ kind: 'line', i })
    if (view.wrap && isCode(l)) chunks(l.text).slice(1).forEach((_, k) => rows.push({ kind: 'cont', i, part: k + 1 }))
    const at = l.kind === 'file' ? 'file' : isCode(l) ? keyOf(l) : ''
    if (!at) return
    comments.forEach((c, ci) => {
      if (c.file === l.file && c.endKey === at) rows.push({ kind: 'comment', c: ci })
    })
  })
  return rows
}

function navigable(lines: DiffLine[], view: View): number[] {
  return lines
    .map((_, i) => i)
    .filter(i => {
      const l = lines[i]!
      return l.kind === 'file' || (isCode(l) && view.open.includes(l.file))
    })
}

function fitTop(top: number, cursorRow: number, height: number): number {
  if (cursorRow < top) return Math.max(0, cursorRow - 2)
  if (cursorRow >= top + height) return cursorRow - height + 3
  return top
}

function selection(lines: DiffLine[], view: View): [number, number] {
  const cur = Math.min(view.cursor, lines.length - 1)
  if (view.anchor < 0 || !lines[view.anchor] || lines[view.anchor]!.file !== lines[cur]?.file) return [cur, cur]
  return [Math.min(view.anchor, cur), Math.max(view.anchor, cur)]
}

function setOpen(v: View, file: string, want: boolean): string[] {
  if (!file) return v.open
  if (!want) return v.open.filter(f => f !== file)
  return v.multi ? [...v.open.filter(f => f !== file), file] : [file]
}

function rangeLabel(c: { file: string; start: number; end: number }): string {
  if (c.start === 0) return c.file
  return `${c.file}:${c.start === c.end ? c.start : `${c.start}-${c.end}`}`
}

// Lines of the selection that exist in the new file, so they can be edited in place.
function editable(lines: DiffLine[], view: View): DiffLine[] {
  const [a, b] = selection(lines, view)
  return lines.slice(a, b + 1).filter(l => l.kind === 'add' || l.kind === 'ctx')
}

function withCursor(lines: DiffLine[], comments: ReviewComment[], view: View, cursor: number, extend: boolean): View {
  const anchor = extend ? (view.anchor < 0 ? view.cursor : view.anchor) : view.anchor
  const next: View = { ...view, cursor, anchor }
  const row = buildRows(lines, next, comments).findIndex(r => r.kind === 'line' && r.i === cursor)
  return { ...next, top: fitTop(view.top, Math.max(0, row), bodyRows) }
}

function reviewText(comments: ReviewComment[]): string {
  const parts = comments.map(
    (c, k) =>
      c.snippet.length
        ? `${k + 1}. ${rangeLabel(c)}\n\`\`\`diff\n${c.snippet.join('\n')}\n\`\`\`\n${c.body}`
        : `${k + 1}. ${rangeLabel(c)} (whole file)\n${c.body}`,
  )
  return ['Review comments on the uncommitted changes. Address each one:', ...parts].join('\n\n')
}

async function load($: EngineInterface) {
  const lines = await read($, linesAtom)
  const comments = await read($, commentsAtom)
  const stored = await read($, viewAtom)
  const view: View = { ...stored, cursor: Math.max(0, Math.min(stored.cursor, lines.length - 1)) }
  return { lines, comments, view }
}

async function setView($: EngineInterface, fn: (v: View, lines: DiffLine[], comments: ReviewComment[]) => View) {
  const { lines, comments, view } = await load($)
  await update($, viewAtom, () => fn(view, lines, comments))
}

async function move($: EngineInterface, step: number, extend: boolean) {
  await setView($, (v, lines, comments) => {
    const nav = navigable(lines, v)
    const at = nav.indexOf(v.cursor)
    const to = nav[Math.max(0, Math.min(nav.length - 1, (at < 0 ? 0 : at) + step))] ?? 0
    return withCursor(lines, comments, extend ? v : { ...v, anchor: -1 }, to, extend)
  })
}

async function clickLine($: EngineInterface, i: number) {
  await setView($, (v, lines, comments) => {
    const li = lines[i]
    if (li?.kind === 'file') {
      const open = setOpen(v, li.file, !v.open.includes(li.file))
      return withCursor(lines, comments, { ...v, anchor: -1, open }, i, false)
    }
    if (v.box) return v
    // First click marks where the selection starts; the second marks its end and opens the box.
    if (v.anchor < 0 || lines[v.anchor]?.file !== li?.file) return withCursor(lines, comments, { ...v, anchor: i }, i, false)
    return withCursor(lines, comments, { ...v, box: 'comment' }, i, false)
  })
  const v = await read($, viewAtom)
  if (v.box) {
    editing = true
    void $.ui.focus({ requestId: PANE, key: 'box-input' })
  }
}

async function nextFile($: EngineInterface, dir: 1 | -1, openIt = true) {
  await setView($, (v, lines, comments) => {
    const heads = lines.map((l, i) => (l.kind === 'file' ? i : -1)).filter(i => i >= 0)
    if (!heads.length) return v
    const to =
      dir === 1
        ? (heads.find(h => h > v.cursor) ?? heads[0] ?? 0)
        : ([...heads].reverse().find(h => h < v.cursor) ?? heads[heads.length - 1] ?? 0)
    return withCursor(lines, comments, { ...v, anchor: -1, open: openIt ? setOpen(v, lines[to]?.file ?? '', true) : v.open }, to, false)
  })
}

async function fold($: EngineInterface, want: 'toggle' | 'close' | 'open') {
  await setView($, (v, lines, comments) => {
    const file = lines[v.cursor]?.file
    if (!file) return v
    const isOpen = v.open.includes(file)
    const close = want === 'toggle' ? isOpen : want === 'close'
    const head = lines.findIndex(l => l.kind === 'file' && l.file === file)
    if (close) return withCursor(lines, comments, { ...v, anchor: -1, open: setOpen(v, file, false) }, head, false)
    if (isOpen) return v
    return withCursor(lines, comments, { ...v, anchor: -1, open: setOpen(v, file, true) }, head, false)
  })
}

// In an open file ← → slide the text sideways; → opens a closed file, ← at column 0 closes it.
async function pan($: EngineInterface, dir: 1 | -1) {
  const { lines, view } = await load($)
  const l = lines[view.cursor]
  if (!l) return
  const isOpen = view.open.includes(l.file)
  if (!isOpen || view.wrap || (dir === -1 && view.col === 0)) return fold($, dir === 1 ? 'open' : 'close')
  const longest = lines.reduce((n, x) => (x.file === l.file && isCode(x) ? Math.max(n, x.text.length) : n), 0)
  const col = Math.max(0, Math.min(view.col + dir * PAN, Math.max(0, longest - PAN)))
  await update($, viewAtom, v => ({ ...v, col }))
}

async function toggleWrap($: EngineInterface) {
  await update($, viewAtom, v => ({ ...v, wrap: !v.wrap, col: 0 }))
}

async function toggleSelect($: EngineInterface) {
  await update($, viewAtom, v => ({ ...v, anchor: v.anchor >= 0 ? -1 : v.cursor }))
}

async function openBox($: EngineInterface, box: View['box']) {
  editing = true
  await update($, viewAtom, v => ({ ...v, box }))
  void $.ui.focus({ requestId: PANE, key: 'box-input' })
}

async function startComment($: EngineInterface, onFile: boolean) {
  const { lines, view } = await load($)
  if (lines[view.cursor]?.kind === 'file') return onFile ? openBox($, 'file') : fold($, 'toggle')
  const [a, b] = selection(lines, view)
  if (!lines.slice(a, b + 1).some(isCode)) {
    $.ui.toast('Move to a line first')
    return
  }
  await openBox($, 'comment')
}

async function commentOnFile($: EngineInterface, i: number) {
  await update($, viewAtom, v => ({ ...v, cursor: i, anchor: -1 }))
  await openBox($, 'file')
}

async function startEdit($: EngineInterface) {
  const { lines, view } = await load($)
  const rows = editable(lines, view)
  if (!rows.length) {
    $.ui.toast('Pick lines that are in the new file (green or plain) to edit')
    return
  }
  if (rows.length > 40) {
    $.ui.toast('Select at most 40 lines to edit')
    return
  }
  await openBox($, 'edit')
}

async function saveEdit($: EngineInterface, text: string) {
  const { lines, view } = await load($)
  const rows = editable(lines, view)
  const first = rows[0]
  const last = rows[rows.length - 1]
  const before = rows.map(l => l.text).join('\n')
  if (first && last && text !== before) {
    const path = `${root}/${first.file}`
    const content = await $.fs.read(path)
    const all = content.split('\n')
    all.splice(first.no - 1, last.no - first.no + 1, ...text.split('\n'))
    await $.fs.write(path, all.join('\n'))
    $.ui.toast(`Saved ${rangeLabel({ file: first.file, start: first.no, end: last.no })}`)
    await refresh($)
  }
  await stopEditing($)
}

async function openPane($: EngineInterface, focus: boolean) {
  await $.ui.open(focus ? { id: PANE, title: 'Changes', focus: true } : { id: PANE, title: 'Changes' })
}

async function takeFocus($: EngineInterface) {
  await openPane($, true)
}

async function toggleMulti($: EngineInterface) {
  await setView($, (v, lines) => {
    const here = lines[v.cursor]?.file ?? ''
    const open = v.multi ? v.open.filter(f => f === here).slice(0, 1) : v.open
    return { ...v, multi: !v.multi, open }
  })
}

async function stopEditing($: EngineInterface) {
  editing = false
  await update($, viewAtom, v => ({ ...v, box: '' as const, anchor: -1 }))
  await takeFocus($)
}

async function saveComment($: EngineInterface, body: string) {
  const { lines, view } = await load($)
  const head = lines[view.cursor]
  if (view.box === 'file' && head && body.trim()) {
    const comment: ReviewComment = { file: head.file, start: 0, end: 0, endKey: 'file', snippet: [], body: body.trim() }
    await update($, commentsAtom, list => [...list, comment])
    return stopEditing($)
  }
  const [a, b] = selection(lines, view)
  const code = lines.slice(a, b + 1).filter(isCode)
  const first = code[0]
  const last = code[code.length - 1]
  if (body.trim() && first && last) {
    const sign = (l: DiffLine) => (l.kind === 'add' ? '+' : l.kind === 'del' ? '-' : ' ')
    const comment: ReviewComment = {
      file: first.file,
      start: first.no,
      end: last.no,
      endKey: keyOf(last),
      snippet: code.map(l => sign(l) + l.text),
      body: body.trim(),
    }
    await update($, commentsAtom, list => [...list, comment])
  }
  await stopEditing($)
}

async function send($: EngineInterface) {
  const comments = await read($, commentsAtom)
  if (!comments.length) {
    $.ui.toast('No comments yet: select lines and press Enter')
    return
  }
  await $.prompt.submit({ text: reviewText(comments), asUser: true, consent: 'Pressed Send in the Changes pane' })
  await update($, commentsAtom, () => [])
  $.ui.toast(`Sent ${plural(comments.length, 'comment')} to Claude`)
}

async function clearComments($: EngineInterface) {
  await update($, commentsAtom, () => [])
}

async function deleteComment($: EngineInterface, ci: number) {
  await update($, commentsAtom, list => list.filter((_, k) => k !== ci))
}

async function keyAction($: EngineInterface, key: string, shift: boolean) {
  if (key === 'down' || key === 'j') return move($, 1, shift)
  if (key === 'up' || key === 'k') return move($, -1, shift)
  if (key === 'pagedown') return move($, Math.max(1, bodyRows - 3), shift)
  if (key === 'pageup') return move($, -Math.max(1, bodyRows - 3), shift)
  if (key === 'left' || key === 'h') return pan($, -1)
  if (key === 'right' || key === 'l') return pan($, 1)
  if (key === 'return') return startComment($, false)
  if (key === 'c') return startComment($, true)
  if (key === 'e' || key === 'i') return startEdit($)
  if (key === 'space' || key === 'v') return toggleSelect($)
  if (key === 'tab') return nextFile($, shift ? -1 : 1, false)
  if (key === 'n' || key === ']') return nextFile($, 1)
  if (key === 'p' || key === '[') return nextFile($, -1)
  if (key === 's') return send($)
  if (key === 'x') return clearComments($)
  if (key === 'r') return refresh($, true)
  if (key === 'm') return toggleMulti($)
  if (key === 'w') return toggleWrap($)
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'changes', description: 'Review uncommitted changes and comment on lines' })
    await refresh($, true)
    await update($, viewAtom, v => ({ ...v, box: '' as const }))
    void openPane($, false)
    await startInbox($)
    return next(e)
  })

  on('session.end', async ($, e, next) => {
    await endInbox($)
    return next(e)
  })

  on('command.run', { command: 'changes' }, async $ => {
    await refresh($, true)
    await openPane($, true)
    return { text: 'Changes panel focused. Esc to go back to the prompt.' }
  })

  on('tool.call', async ($, e, next) => {
    const ran = await next(e)
    const file = 'file_path' in e && typeof e.file_path === 'string' ? e.file_path : ''
    if (file.startsWith('/')) await follow($, file)
    void refresh($)
    return ran
  })

  on('ui.key', { component: 'Pane', requestId: PANE }, ($, e, next) => {
    if (editing) {
      if (e.key !== 'escape') return next(e)
      void stopEditing($)
      return {}
    }
    if (e.key === 'escape' && selecting) {
      selecting = false
      void update($, viewAtom, v => ({ ...v, anchor: -1 }))
      return {}
    }
    if (!KEYS.has(e.key) || e.ctrl || e.meta) return next(e)
    void keyAction($, e.key, e.shift === true)
    return {}
  })

  // The pane draws its own window of rows, so the wheel has to move that window.
  on('ui.scroll', { requestId: PANE }, async ($, e) => {
    const by = Math.abs(e.by) === 1 ? e.by * WHEEL_ROWS : e.by
    await setView($, (v, lines, comments) => {
      const last = Math.max(0, buildRows(lines, v, comments).length - bodyRows)
      return { ...v, top: Math.max(0, Math.min(last, v.top + by)) }
    })
    return {}
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button, Input, Code, Link } = $.ui.resolve(e)
    const { lines, comments, view } = await load($)
    const where = await read($, whereAtom)
    const pr = await read($, prAtom)
    editing = view.box !== ''
    selecting = view.anchor >= 0
    const width = Math.max(20, e.props.bodyColumns ?? 60)
    const editRows = view.box === 'edit' ? Math.min(EDIT_MAX_ROWS, editable(lines, view).length + 1) : 0
    const footerRows = view.box === 'edit' ? editRows + 1 : view.box ? 3 : 2
    // header rows + the footer; the rest is the diff window
    const headerRows = pr ? 4 : 3
    bodyRows = Math.max(3, (e.props.scroll?.bodyRows ?? 30) - headerRows - footerRows)

    const files = lines.filter(l => l.kind === 'file')
    const adds = files.reduce((n, f) => n + f.adds, 0)
    const dels = files.reduce((n, f) => n + f.dels, 0)

    const header = (
      <Box flexDirection="column" marginBottom={1}>
        <Text dimColor>{where}</Text>
        {pr && (
          <Box flexDirection="row" gap={1}>
            <Link href={pr.url} label={`PR #${pr.number}`} />
            <Text dimColor wrap="truncate-end">{pr.state.toLowerCase()} · {pr.title}</Text>
          </Box>
        )}
        <Text>
          <Text bold>{plural(files.length, 'file')}</Text>
          <Text color="green">  +{adds}</Text>
          <Text color="red"> −{dels}</Text>
          {view.col > 0 && <Text color="cyan">   ⇥ col {view.col}</Text>}
          {comments.length > 0 && <Text color="yellow">   ● {plural(comments.length, 'comment')}</Text>}
        </Text>
      </Box>
    )

    if (!lines.length) {
      return (
        <Box flexDirection="column">
          {header}
          <Text dimColor italic>No uncommitted changes.</Text>
        </Box>
      )
    }

    const [selA, selB] = selection(lines, view)
    const rows = buildRows(lines, view, comments)
    const top = Math.max(0, Math.min(view.top, Math.max(0, rows.length - bodyRows)))
    const shown = rows.slice(top, top + bodyRows)
    const textWidth = width - 8
    wrapCols = Math.max(10, width - 12)
    const cut = (s: string) => (s.length > textWidth ? s.slice(0, textWidth - 1) + '…' : s)
    const slid = (s: string) => (view.wrap ? (chunks(s)[0] ?? '') : view.col ? '…' + s.slice(view.col + 1) : s)

    const body = shown.map(r => {
      if (r.kind === 'comment') {
        const c = comments[r.c]!
        return (
          <Box key={`c${r.c}`} flexDirection="row">
            <Text color="yellow">{'      ┗ ● '}</Text>
            <Text color="yellow">{cut(c.body).slice(0, Math.max(1, textWidth - 6))} </Text>
            <Button plain dimColor key={`del${r.c}`} label="✕" onPress={() => Promise.all([takeFocus($), deleteComment($, r.c)])} />
          </Box>
        )
      }
      if (r.kind === 'cont') {
        const l = lines[r.i]!
        const color = l.kind === 'add' ? 'green' : l.kind === 'del' ? 'red' : undefined
        return (
          <Text key={`w${r.i}.${r.part}`} color={color} wrap="truncate-end">
            {'          '}
            {chunks(l.text)[r.part]}
          </Text>
        )
      }
      const i = r.i
      const l = lines[i]!
      const isCur = i === view.cursor
      const isSel = view.anchor >= 0 && i >= selA && i <= selB && isCode(l)
      const mark = isCur ? '▶' : isSel ? '┃' : ' '
      if (l.kind === 'file') {
        const folded = !view.open.includes(l.file)
        return (
          <Box key={`h${i}`} flexDirection="row">
          <Button plain key={`l${i}`} onPress={() => Promise.all([takeFocus($), clickLine($, i)])}>
            <Text color="yellow">{mark}</Text>
            <Text bold inverse={isCur}>
              {folded ? '▸ ' : '▾ '}
              {cut(l.file)}
            </Text>
            <Text color="green">  +{l.adds}</Text>
            <Text color="red"> −{l.dels}</Text>
            <Text dimColor> {'─'.repeat(Math.max(0, width - l.file.length - 18 - String(l.adds).length - String(l.dels).length))}</Text>
          </Button>
          <Button plain dimColor key={`fc${i}`} label=" 💬" onPress={() => Promise.all([takeFocus($), commentOnFile($, i)])} />
          </Box>
        )
      }
      if (l.kind === 'hunk') {
        return (
          <Text key={`l${i}`} dimColor>
            {'      ⋯ '}
            {cut(l.text)}
          </Text>
        )
      }
      if (l.kind === 'commit') {
        const [sha = '', ...subject] = l.text.split(' ')
        return (
          <Text key={`l${i}`} wrap="truncate-end">
            {'  '}
            <Text color="yellow">{sha}</Text> {cut(subject.join(' '))}
          </Text>
        )
      }
      if (l.kind === 'note') {
        return (
          <Text key={`l${i}`} dimColor italic>
            {l.text}
          </Text>
        )
      }
      // One single-line hunk per row: the engine's own highlighter draws it like /diff.
      const hunk =
        l.kind === 'add'
          ? `@@ -0,0 +${l.no},1 @@\n+${slid(l.text)}`
          : l.kind === 'del'
            ? `@@ -${l.no},1 +0,0 @@\n-${slid(l.text)}`
            : `@@ -${l.no},1 +${l.no},1 @@\n ${slid(l.text)}`
      return (
        <Box key={`r${i}`} flexDirection="row">
          <Button plain key={`l${i}`} onPress={() => Promise.all([takeFocus($), clickLine($, i)])}>
            <Text color="yellow" inverse={isCur}>{` ${mark} `}</Text>
          </Button>
          {isSel ? (
            <Text backgroundColor="#264f78" wrap="truncate-end">
              {String(l.no).padStart(4)} {l.kind === 'add' ? '+' : l.kind === 'del' ? '-' : ' '} {cut(slid(l.text)) || ' '}
            </Text>
          ) : (
            <Box flexGrow={1}>
              <Code source={hunk} path={l.file} format="diff" wrap="truncate-end" />
            </Box>
          )}
        </Box>
      )
    })

    const selCode = lines.slice(selA, selB + 1).filter(isCode)
    const selFirst = selCode[0]
    const selLast = selCode[selCode.length - 1]
    const selLabel = selFirst && selLast ? rangeLabel({ file: selFirst.file, start: selFirst.no, end: selLast.no }) : ''

    const editLines = view.box === 'edit' ? editable(lines, view) : []
    const editFirst = editLines[0]
    const editLast = editLines[editLines.length - 1]
    const footer = view.box === 'edit' && editFirst && editLast ? (
      <Box flexDirection="column">
        <Text color="cyan">
          Edit {rangeLabel({ file: editFirst.file, start: editFirst.no, end: editLast.no })} · Enter saves · Esc cancels
        </Text>
        <Input
          key="box-input"
          rows={editRows}
          autoFocus
          submitLabel="save"
          value={editLines.map(l => l.text).join('\n')}
          onSubmit={v => saveEdit($, v)}
        />
      </Box>
    ) : view.box ? (
      <Box flexDirection="column">
        <Text color="yellow">
          {view.box === 'file' ? `Comment on ${lines[view.cursor]?.file ?? ''}` : `Comment on ${selLabel}`}
        </Text>
        <Input
          key="box-input"
          rows={2}
          autoFocus
          submitLabel="save"
          placeholder="Ask or comment · Enter saves · Esc cancels"
          onSubmit={v => saveComment($, v)}
        />
      </Box>
    ) : (
      <Box flexDirection="column">
        <Text dimColor wrap="truncate-end">
          {e.props.isFocused
            ? '↑↓ move · Tab file · ←→ pan · w wrap · ⇧↑↓ select · ↵ comment · c file note · e edit · Esc leave'
            : 'Click where a selection starts, then where it ends, to comment'}
        </Text>
        <Box flexDirection="row" gap={2}>
          <Button key="k-send" variant="primary" label={`Send ${comments.length} to Claude (s)`} onPress={() => send($)} />
          <Button plain dimColor key="k-clear" label="clear (x)" onPress={() => clearComments($)} />
          <Button plain dimColor key="k-ref" label="refresh (r)" onPress={() => refresh($, true)} />
          <Button plain dimColor key="k-wrap" label={view.wrap ? 'wrapped (w)' : 'wrap (w)'} onPress={() => Promise.all([takeFocus($), toggleWrap($)])} />
          <Button plain dimColor key="k-multi" label={view.multi ? 'many files open (m)' : 'one file open (m)'} onPress={() => Promise.all([takeFocus($), toggleMulti($)])} />
        </Box>
      </Box>
    )

    return (
      <Box flexDirection="column">
        {header}
        <Box flexDirection="column" height={bodyRows}>
          {body}
        </Box>
        {footer}
      </Box>
    )
  })
}
