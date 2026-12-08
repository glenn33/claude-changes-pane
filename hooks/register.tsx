import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { DiffLine, Pr, ReviewComment, Scope, View } from '../types'
import { endInbox, startInbox } from './inbox'

const PANE = 'changes'
const MAX_NEW_FILES = 30
const MAX_COMMITS = 15
const PR_TTL_MS = 60_000
const WHEEL_ROWS = 3
const START_VIEW: View = { cursor: 0, anchor: -1, top: 0, col: 0, wrap: false, scope: 'uncommitted', open: [], multi: false, box: '', preview: '' }
const PAN = 8
const whereAtom = atom({ plugin: 'changes', key: 'where' } as const, '', { shape: 'where-1' })
const linesAtom = atom({ plugin: 'changes', key: 'lines' } as const, [], { shape: 'lines-3' })
const viewAtom = atom({ plugin: 'changes', key: 'view' } as const, START_VIEW, { shape: 'view-10' })
const commentsAtom = atom({ plugin: 'changes', key: 'comments' } as const, [], { shape: 'comments-1' })
const prAtom = atom({ plugin: 'changes', key: 'pr' } as const, null, { shape: 'pr-1' })
// Files marked viewed per view (`scope:file`), each with the signature of the diff that was viewed: a new change unmarks it.
const viewedAtom = atom({ plugin: 'changes', key: 'viewed' } as const, {}, { shape: 'viewed-2' })
const stagedAtom = atom({ plugin: 'changes', key: 'staged' } as const, 0, { shape: 'staged-1' })

// Module values the ui.key hook reads synchronously: it must answer within 50 ms.
let bodyRows = 30
// Columns a wrapped code line gets per row, set while drawing.
let wrapCols = 60
let editing = false
let selecting = false
let previewing = false
let root = ''
// The repo the pane shows: the session's, or another worktree of it that Claude last edited.
let target = ''
let prLookup = { branch: '', at: 0 }
const EDIT_MAX_ROWS = 10

const KEYS = new Set([
  'down', 'up', 'j', 'k', 'pagedown', 'pageup', 'left', 'right', 'return', 'c',
  'space', 'v', 'n', 'p', ']', '[', 's', 'x', 'r', 'm', 'tab', 'e', 'i', 'h', 'l', 'w', 'd', 'b', 'o',
])
const isMarkdown = (file: string) => /\.(md|markdown|mdx)$/i.test(file)

type Row =
  | { kind: 'line'; i: number }
  | { kind: 'cont'; i: number; part: number }
  | { kind: 'comment'; c: number; part: number }
  | { kind: 'gap'; i: number }

const STATUS_COLOR = { A: 'success', D: 'error', R: 'suggestion', M: 'warning' } as const
const isCode = (l: DiffLine) => l.kind === 'add' || l.kind === 'del' || l.kind === 'ctx'
const keyOf = (l: DiffLine) => `${l.kind}:${l.no}`
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`
// Splits text into rows of at most `width` columns, breaking at a space when one is near the edge.
function wrapText(s: string, width: number): string[] {
  const out: string[] = []
  let rest = s
  while (rest.length > width) {
    const space = rest.lastIndexOf(' ', width)
    const at = space > width / 2 ? space + 1 : width
    out.push(rest.slice(0, at))
    rest = rest.slice(at)
  }
  out.push(rest)
  return out
}
const chunks = (s: string) => wrapText(s, wrapCols)
const commentRows = (c: ReviewComment) => wrapText(c.body, Math.max(10, wrapCols - 4))

// One short hash per file of its diff, so a file marked viewed shows as unviewed once it changes again.
function signatures(lines: DiffLine[]): Record<string, string> {
  const hashes: Record<string, number> = {}
  for (const l of lines) {
    if (!l.file || l.kind === 'file') continue
    let h = hashes[l.file] ?? 5381
    const text = `${l.kind}${l.text}\n`
    for (let k = 0; k < text.length; k++) h = ((h * 33) ^ text.charCodeAt(k)) >>> 0
    hashes[l.file] = h
  }
  return Object.fromEntries(Object.entries(hashes).map(([f, h]) => [f, h.toString(36)]))
}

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
  // The first line of the new file not yet shown, to count what each hunk skips.
  let shownTo = 1
  for (const line of text.split('\n')) {
    if (line.startsWith('diff --git')) {
      file = line.replace(/^diff --git a\/.* b\//, '')
      header = { kind: 'file', text: file, file, no: 0, adds: 0, dels: 0, status: 'M' }
      out.push(header)
      shownTo = 1
    } else if (line.startsWith('new file mode')) {
      if (header) header.status = 'A'
    } else if (line.startsWith('deleted file mode')) {
      if (header) header.status = 'D'
    } else if (line.startsWith('rename from ')) {
      if (header) {
        header.status = 'R'
        header.from = line.slice('rename from '.length)
      }
    } else if (/^(index |--- |\+\+\+ |similarity|rename to|old mode|new mode|\\)/.test(line)) {
      continue
    } else if (line.startsWith('@@')) {
      const m = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)/)
      oldNo = m ? Number(m[1]) : 0
      newNo = m ? Number(m[2]) : 0
      const hidden = Math.max(0, newNo - shownTo)
      out.push({ kind: 'hunk', text: line.replace(/^@@[^@]*@@\s?/, ''), file, no: newNo, adds: 0, dels: 0, hidden })
    } else if (line.startsWith('+')) {
      out.push({ kind: 'add', text: line.slice(1), file, no: newNo++, adds: 0, dels: 0 })
      shownTo = newNo
      if (header) header.adds++
    } else if (line.startsWith('-')) {
      out.push({ kind: 'del', text: line.slice(1), file, no: oldNo++, adds: 0, dels: 0 })
      if (header) header.dels++
    } else if (line.startsWith(' ')) {
      out.push({ kind: 'ctx', text: line.slice(1), file, no: newNo++, adds: 0, dels: 0 })
      shownTo = newNo
      oldNo++
    }
  }
  if (extraNote) out.push({ kind: 'note', text: extraNote, file: '', no: 0, adds: 0, dels: 0 })
  return out
}

async function baseRef($: EngineInterface): Promise<string> {
  for (const ref of ['origin/HEAD', 'origin/master', 'origin/main']) {
    const ok = await run($, ['git', 'rev-parse', '--verify', '--quiet', ref])
    if (ok.exitCode === 0) return ref
  }
  return ''
}

// What is not committed yet; staged, only what is in the index; branch, the whole branch as one diff: what its commits changed since it left the base too.
async function collect($: EngineInterface, base: string, scope: Scope): Promise<DiffLine[]> {
  const inRepo = await run($, ['git', 'rev-parse', '--is-inside-work-tree'])
  if (inRepo.exitCode !== 0) return []
  if (scope === 'staged') return parse((await run($, ['git', 'diff', '--cached', '--no-color', '--no-ext-diff'])).stdout, '')
  const whole = scope === 'branch'
  const fork = whole && base ? (await run($, ['git', 'merge-base', base, 'HEAD'])).stdout.trim() : ''
  const tracked = await run($, ['git', 'diff', fork || 'HEAD', '--no-color', '--no-ext-diff'])
  const uncommitted = await run($, ['git', 'diff', 'HEAD', '--name-only'])
  const untracked = await run($, ['git', 'ls-files', '--others', '--exclude-standard'])
  const newFiles = untracked.stdout.split('\n').filter(Boolean)
  const dirty = new Set([...uncommitted.stdout.split('\n').filter(Boolean), ...newFiles])
  let text = tracked.stdout
  for (const file of newFiles.slice(0, MAX_NEW_FILES)) {
    const one = await run($, ['git', 'diff', '--no-index', '--no-color', '--', '/dev/null', file])
    text += one.stdout
  }
  const extra = newFiles.length > MAX_NEW_FILES ? `…and ${newFiles.length - MAX_NEW_FILES} more new files` : ''
  const found = parse(text, extra)
  for (const l of found) if (l.kind === 'file' && dirty.has(l.file)) l.dirty = true
  return found
}

async function commitLines($: EngineInterface, branch: string, base: string): Promise<DiffLine[]> {
  if (!base || base === `origin/${branch}`) return []
  const count = Number((await run($, ['git', 'rev-list', '--count', `${base}..HEAD`])).stdout.trim()) || 0
  if (!count) return []
  const log = await run($, ['git', 'log', '--no-color', '--format=%h %s', '-n', String(MAX_COMMITS), `${base}..HEAD`])
  const note = (text: string): DiffLine => ({ kind: 'note', text, file: '', no: 0, adds: 0, dels: 0 })
  const rows = log.stdout.split('\n').filter(Boolean).map((text): DiffLine => ({ kind: 'commit', text, file: '', no: 0, adds: 0, dels: 0 }))
  const more = count > rows.length ? [note(`…and ${count - rows.length} more`)] : []
  return [note(`${plural(count, 'commit')} ahead of ${base.replace('origin/', '')}`), ...rows, ...more]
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
  const cwd = await $.session.cwd()
  root = (await run($, ['git', 'rev-parse', '--show-toplevel'])).stdout.trim() || cwd
  const branch = (await run($, ['git', 'branch', '--show-current'])).stdout.trim()
  const base = await baseRef($)
  const names = async (argv: string[]) => new Set((await run($, argv)).stdout.split('\n').filter(Boolean))
  const staged = await names(['git', 'diff', '--cached', '--name-only'])
  const unstaged = await names(['git', 'diff', '--name-only'])
  await update($, stagedAtom, () => staged.size)
  // A Staged view left empty by a commit goes back to Uncommitted.
  if (!staged.size) await update($, viewAtom, v => (v.scope === 'staged' ? { ...v, scope: 'uncommitted' as const } : v))
  const scope = (await read($, viewAtom)).scope
  const diff = await collect($, base, scope)
  for (const l of diff) if (l.kind === 'file' && staged.has(l.file)) l.staged = unstaged.has(l.file) ? 'part' : 'all'
  const where = `${root.split('/').pop() ?? root} · ${branch || 'detached'}`
  const found = [...(scope === 'branch' ? await commitLines($, branch, base) : []), ...diff]
  const firstFile = Math.max(0, found.findIndex(l => l.kind === 'file'))
  await update($, linesAtom, () => found)
  await update($, whereAtom, () => where)
  await update($, viewAtom, v => {
    // A previewed file that left the list (committed, or another view) closes its preview.
    const kept = v.preview && !found.some(l => l.kind === 'file' && l.file === v.preview) ? { ...v, preview: '' } : v
    return found[v.cursor]?.kind === 'commit' || found[v.cursor]?.kind === 'note' ? { ...kept, cursor: firstFile, top: 0 } : kept
  })
  await refreshPr($, branch, force)
}

function buildRows(lines: DiffLine[], view: View, comments: ReviewComment[]): Row[] {
  const rows: Row[] = []
  lines.forEach((l, i) => {
    if (l.kind !== 'file' && l.kind !== 'commit' && l.kind !== 'note' && !view.open.includes(l.file)) return
    if (l.kind === 'hunk' && !l.hidden) return
    if (l.kind === 'file' && rows.length) rows.push({ kind: 'gap', i })
    rows.push({ kind: 'line', i })
    if (view.wrap && isCode(l)) chunks(l.text).slice(1).forEach((_, k) => rows.push({ kind: 'cont', i, part: k + 1 }))
    const at = l.kind === 'file' ? 'file' : isCode(l) ? keyOf(l) : ''
    if (!at) return
    comments.forEach((c, ci) => {
      if (c.file !== l.file || c.endKey !== at) return
      rows.push({ kind: 'comment', c: ci, part: 0 })
      commentRows(c).forEach((_, k) => rows.push({ kind: 'comment', c: ci, part: k + 1 }))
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
  const rows = buildRows(lines, next, comments)
  const row = Math.max(0, rows.findIndex(r => r.kind === 'line' && r.i === cursor))
  // Keep the wrapped rest of the line and its comments in view with it.
  let end = row
  while (rows[end + 1] && rows[end + 1]!.kind !== 'line' && rows[end + 1]!.kind !== 'gap') end++
  const top = fitTop(view.top, row, bodyRows)
  return { ...next, top: end >= top + bodyRows ? Math.min(row, end - bodyRows + 1) : top }
}

function reviewText(comments: ReviewComment[]): string {
  const parts = comments.map(
    (c, k) =>
      c.snippet.length
        ? `${k + 1}. ${rangeLabel(c)}\n\`\`\`diff\n${c.snippet.join('\n')}\n\`\`\`\n${c.body}`
        : `${k + 1}. ${rangeLabel(c)} (whole file)\n${c.body}`,
  )
  return ["Review comments on this branch's changes. Address each one:", ...parts].join('\n\n')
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

const SCOPES: Scope[] = ['uncommitted', 'staged', 'branch']
// Staged is skipped while nothing is staged.
const nextScope = (s: Scope, staged: number): Scope => {
  const next = SCOPES[(SCOPES.indexOf(s) + 1) % SCOPES.length] ?? 'uncommitted'
  return next === 'staged' && !staged ? 'branch' : next
}
const SCOPE_LABEL: Record<Scope, string> = { uncommitted: 'Uncommitted', staged: 'Staged', branch: 'Whole branch' }

async function setScope($: EngineInterface, scope: Scope | 'next') {
  const staged = await read($, stagedAtom)
  await update($, viewAtom, v => ({ ...v, scope: scope === 'next' ? nextScope(v.scope, staged) : scope, cursor: 0, anchor: -1, top: 0 }))
  await refresh($)
}

async function togglePreview($: EngineInterface, file?: string) {
  await setView($, (v, lines) => {
    const name = file ?? lines[v.cursor]?.file ?? ''
    if (v.preview || !isMarkdown(name)) return { ...v, preview: '' }
    const head = lines.findIndex(l => l.kind === 'file' && l.file === name)
    return { ...v, preview: name, cursor: head, anchor: -1, open: setOpen(v, name, true) }
  })
}

async function toggleWrap($: EngineInterface) {
  await update($, viewAtom, v => ({ ...v, wrap: !v.wrap, col: 0 }))
}

async function toggleSelect($: EngineInterface) {
  const { lines, view } = await load($)
  if (lines[view.cursor]?.kind === 'file') return toggleViewed($)
  await update($, viewAtom, v => ({ ...v, anchor: v.anchor >= 0 ? -1 : v.cursor }))
}

// Like GitHub: marking a file viewed folds it and opens the next file not yet viewed.
async function toggleViewed($: EngineInterface, file?: string) {
  const { lines, comments, view } = await load($)
  const name = file ?? lines[view.cursor]?.file
  if (!name) return
  const sigs = signatures(lines)
  const viewed = await read($, viewedAtom)
  const at = (f: string) => `${view.scope}:${f}`
  const was = viewed[at(name)] === sigs[name]
  await update($, viewedAtom, v => {
    const next = { ...v }
    if (was) delete next[at(name)]
    else next[at(name)] = sigs[name] ?? ''
    return next
  })
  if (was) return
  const heads = lines.map((l, i) => (l.kind === 'file' ? i : -1)).filter(i => i >= 0)
  const here = heads.find(h => lines[h]!.file === name) ?? 0
  const after = heads.find(h => h > here && viewed[at(lines[h]!.file)] !== sigs[lines[h]!.file])
  await setView($, v => {
    const closed = { ...v, anchor: -1, preview: '', open: setOpen(v, name, false) }
    if (after === undefined) return withCursor(lines, comments, closed, here, false)
    return withCursor(lines, comments, { ...closed, open: setOpen(closed, lines[after]!.file, true) }, after, false)
  })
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
  if (view.scope === 'staged') {
    $.ui.toast('Edit from Uncommitted: Staged shows the index, not your files')
    return
  }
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
  if (key === 'd') return toggleViewed($)
  if (key === 'b') return setScope($, 'next')
  if (key === 'o') return togglePreview($)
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
    if (previewing) {
      if (e.key === 'escape' || e.key === 'o') void togglePreview($)
      else if (e.key === 'd') void toggleViewed($)
      else return next(e)
      return {}
    }
    if (!KEYS.has(e.key) || e.ctrl || e.meta) return next(e)
    void keyAction($, e.key, e.shift === true)
    return {}
  })

  // The pane draws its own window of rows, so the wheel has to move that window.
  on('ui.scroll', { requestId: PANE }, async ($, e, next) => {
    if (previewing) return next(e)
    const by = Math.abs(e.by) === 1 ? e.by * WHEEL_ROWS : e.by
    await setView($, (v, lines, comments) => {
      const last = Math.max(0, buildRows(lines, v, comments).length - bodyRows)
      return { ...v, top: Math.max(0, Math.min(last, v.top + by)) }
    })
    return {}
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button, Input, Code, Link, Markdown } = $.ui.resolve(e)
    const { lines, comments, view } = await load($)
    const where = await read($, whereAtom)
    const pr = await read($, prAtom)
    const viewed = await read($, viewedAtom)
    const stagedCount = await read($, stagedAtom)
    editing = view.box !== ''
    selecting = view.anchor >= 0
    previewing = view.preview !== ''
    const width = Math.max(30, e.props.bodyColumns ?? 60)
    // The last column holds the scrollbar.
    const inner = width - 1
    const editRows = view.box === 'edit' ? Math.min(EDIT_MAX_ROWS, editable(lines, view).length + 1) : 0
    const footerRows = view.box === 'edit' ? editRows + 1 : view.box ? 3 : 2
    // Header: name line, totals line, rule.
    bodyRows = Math.max(3, (e.props.scroll?.bodyRows ?? 30) - 3 - footerRows)
    wrapCols = Math.max(10, inner - 12)

    const files = lines.filter(l => l.kind === 'file')
    const sigs = signatures(lines)
    const isViewed = (file: string) => viewed[`${view.scope}:${file}`] !== undefined && viewed[`${view.scope}:${file}`] === (sigs[file] ?? '')
    const viewedCount = files.filter(f => isViewed(f.file)).length
    const dirtyCount = files.filter(f => f.dirty).length
    const adds = files.reduce((n, f) => n + f.adds, 0)
    const dels = files.reduce((n, f) => n + f.dels, 0)
    const [repo = '', branch = ''] = where.split(' · ')
    const prColor = pr?.state === 'MERGED' ? 'merged' : pr?.state === 'CLOSED' ? 'error' : 'success'

    const header = (
      <Box flexDirection="column">
        <Box flexDirection="row">
          <Text bold>{repo}</Text>
          <Text color="merged">{`  ⎇ ${branch}`}</Text>
          {pr && <Text>{'   '}</Text>}
          {pr && <Link href={pr.url} label={`PR #${pr.number}`} />}
          {pr && (
            <Text color={prColor} wrap="truncate-end">
              {` ${pr.state.toLowerCase()} `}
              <Text color="inactive">{pr.title}</Text>
            </Text>
          )}
        </Box>
        <Box flexDirection="row">
          {SCOPES.filter(s => s !== 'staged' || stagedCount > 0).map(s => (
            <Button plain key={`scope-${s}`} onPress={() => Promise.all([takeFocus($), view.scope === s ? undefined : setScope($, s)])}>
              <Text bold={view.scope === s} inverse={view.scope === s} color={view.scope === s ? 'suggestion' : 'inactive'}>
                {` ${SCOPE_LABEL[s]}${s === 'staged' ? ` ${stagedCount}` : ''} `}
              </Text>
            </Button>
          ))}
        <Text wrap="truncate-end">
          <Text>{'  '}</Text>
          <Text bold>{plural(files.length, 'file')}</Text>
          <Text color="success">{`  +${adds}`}</Text>
          <Text color="error">{` −${dels}`}</Text>
          {files.length > 0 && (
            <Text color={viewedCount === files.length ? 'success' : 'inactive'}>
              {viewedCount === files.length ? '   ✓ all viewed' : `   ${viewedCount}/${files.length} viewed`}
            </Text>
          )}
          {view.scope === 'branch' && dirtyCount > 0 && <Text color="claude">{`   ✎ ${dirtyCount} uncommitted`}</Text>}
          {comments.length > 0 && <Text color="warning">{`   ● ${plural(comments.length, 'comment')}`}</Text>}
        </Text>
        </Box>
        <Text color="subtle">{'─'.repeat(width)}</Text>
      </Box>
    )

    if (!lines.length) {
      return (
        <Box flexDirection="column">
          {header}
          <Text color="success">{{ uncommitted: '✓ No uncommitted changes · b switches view', staged: '✓ Nothing staged · b switches view', branch: '✓ No changes on this branch' }[view.scope]}</Text>
        </Box>
      )
    }

    const [selA, selB] = selection(lines, view)
    const rows = buildRows(lines, view, comments)
    const top = Math.max(0, Math.min(view.top, Math.max(0, rows.length - bodyRows)))
    const shown = rows.slice(top, top + bodyRows)
    const cut = (s: string, n: number) => (s.length > n ? s.slice(0, Math.max(0, n - 1)) + '…' : s)
    const slid = (s: string) => (view.wrap ? (chunks(s)[0] ?? '') : view.col ? '…' + s.slice(view.col + 1) : s)
    const fileOf = (r: Row) => (r.kind === 'comment' ? (comments[r.c]?.file ?? '') : (lines[r.i]?.file ?? ''))

    // Inside an open file whose bar has scrolled away, the bar stays on the first row.
    const first = shown[0]
    const firstIsBar = first?.kind === 'gap' || (first?.kind === 'line' && lines[first.i]?.kind === 'file')
    const stickyFile = first && !firstIsBar ? fileOf(first) : ''
    const sticky = stickyFile && view.open.includes(stickyFile) ? lines.findIndex(l => l.kind === 'file' && l.file === stickyFile) : -1

    // A file action drawn as a chip that lights under the pointer; `active` when it is in effect.
    const chip = (active: boolean) => ({
      color: 'text' as const,
      backgroundColor: active ? '#2d5a3d' : '#3a3f4b',
      hover: { backgroundColor: active ? '#3a7350' : '#55607a' },
    })

    const fileBar = (i: number, key: string) => {
      const l = lines[i]!
      const isCur = i === view.cursor
      const isOpen = view.open.includes(l.file)
      const done = isViewed(l.file)
      const status = l.status ?? 'M'
      const notes = comments.filter(c => c.file === l.file).length
      const slash = l.file.lastIndexOf('/') + 1
      const stagedTag = l.staged === 'part' ? ' partly staged' : l.staged === 'all' && view.scope !== 'staged' ? ' staged' : ''
      const tags = `${view.scope === 'branch' && l.dirty ? ' ✎' : ''}${stagedTag}`
      const right = `${notes ? `● ${notes}  ` : ''}+${l.adds} −${l.dels}  `
      // The selected or open file always shows its buttons; any other shows them under the pointer, over its right end.
      const always = isCur || isOpen
      // Preview, Comment and Viewed chips, each with the column the terminal keeps for its hover bar; else room for ✓.
      const room = Math.max(4, inner - 6 - right.length - tags.length - (always ? 31 : 2))
      const name = cut(l.file.slice(slash), room)
      let dir = l.file.slice(0, slash)
      if (dir.length + name.length > room) dir = room - name.length > 2 ? '…' + dir.slice(dir.length - (room - name.length - 1)) : ''
      const from = l.from && dir.length + name.length + l.from.length + 4 <= room ? `  ← ${l.from}` : ''
      const pad = Math.max(1, room - dir.length - name.length - from.length)
      const bg = isOpen ? '#1f3a5c' : isCur ? '#333842' : '#24272e'
      // A hover scope is at most 64 characters and a path can be longer, so the scope is a hash of the path.
      let hash = 5381
      for (let k = 0; k < l.file.length; k++) hash = ((hash * 33) ^ l.file.charCodeAt(k)) >>> 0
      const scope = `bar:${hash.toString(36)}`
      const actions = [
        isMarkdown(l.file) && l.status !== 'D' ? (
          <Button plain key={`${key}-preview`} onPress={() => Promise.all([takeFocus($), togglePreview($, l.file)])}>
            <Text {...chip(view.preview === l.file)}>{' Preview '}</Text>
          </Button>
        ) : (
          <Text key={`${key}-nopreview`}>{' '.repeat(10)}</Text>
        ),
        <Button plain key={`${key}-note`} onPress={() => Promise.all([takeFocus($), commentOnFile($, i)])}>
          <Text {...chip(false)}>{' Comment '}</Text>
        </Button>,
        <Button plain key={`${key}-viewed`} onPress={() => Promise.all([takeFocus($), toggleViewed($, l.file)])}>
          <Text {...chip(done)} color={done ? 'success' : 'text'}>{done ? ' ✓ Viewed ' : ' ☐ Viewed '}</Text>
        </Button>,
      ]
      return (
        <Box key={key} flexDirection="row" backgroundColor={bg} hover={{ scope, backgroundColor: always ? bg : '#2c3038' }}>
          <Button plain key={`${key}-open`} onPress={() => Promise.all([takeFocus($), clickLine($, i)])}>
            <Text color="claude" bold>{isCur ? '▶' : ' '}</Text>
            <Text color={isOpen ? 'suggestion' : 'inactive'}>{isOpen ? ' ▾ ' : ' ▸ '}</Text>
            <Text color={STATUS_COLOR[status]} bold>{`${status} `}</Text>
            <Text color="inactive">{dir}</Text>
            <Text bold color={done ? 'inactive' : 'text'}>{name}</Text>
            <Text color="claude">{tags.slice(0, tags.length - stagedTag.length)}</Text>
            <Text color="suggestion">{stagedTag}</Text>
            <Text color="inactive">{from}</Text>
            <Text>{' '.repeat(pad)}</Text>
            {notes > 0 && <Text color="warning">{`● ${notes}  `}</Text>}
            <Text color="success">{`+${l.adds}`}</Text>
            <Text color="error">{` −${l.dels}  `}</Text>
          </Button>
          {always ? (
            actions
          ) : (
            <Text color="success">{done ? '✓ ' : '  '}</Text>
          )}
          {!always && (
            <Box position="absolute" right={0} top={0} flexDirection="row" backgroundColor={bg} display="none" hover={{ display: 'flex', scope }}>
              {actions}
            </Box>
          )}
        </Box>
      )
    }

    const guide = (l: DiffLine, isCur: boolean, isSel: boolean) => (
      <Text color={isCur ? 'claude' : isSel ? 'suggestion' : 'subtle'} bold={isCur || isSel}>
        {isCur ? ' ▶ ' : isSel ? ' ┃ ' : l.kind === 'add' ? ' ┊ ' : ' │ '}
      </Text>
    )

    const body = shown.map((r, k) => {
      if (k === 0 && sticky >= 0) return fileBar(sticky, 'sticky')
      if (r.kind === 'gap') return <Text key={`g${r.i}`}> </Text>
      if (r.kind === 'comment') {
        const c = comments[r.c]!
        const where = c.start === 0 ? 'whole file' : c.start === c.end ? `line ${c.start}` : `lines ${c.start}–${c.end}`
        return (
          <Box key={`c${r.c}.${r.part}`} flexDirection="row">
            <Text color="subtle">{' │  '}</Text>
            <Box flexDirection="row" flexGrow={1} backgroundColor="#2e2a1c">
              <Text color="warning">{'▌ '}</Text>
              {r.part === 0 ? (
                <Box flexDirection="row" flexGrow={1}>
                  <Text color="warning" bold>{'● Comment '}</Text>
                  <Text color="inactive">{`· ${where}`}</Text>
                  <Box flexGrow={1} />
                  <Button plain dimColor key={`del${r.c}`} label="✕ " onPress={() => Promise.all([takeFocus($), deleteComment($, r.c)])} />
                </Box>
              ) : (
                <Text color="text">{commentRows(c)[r.part - 1] ?? ''}</Text>
              )}
            </Box>
          </Box>
        )
      }
      if (r.kind === 'cont') {
        const l = lines[r.i]!
        return (
          <Text key={`w${r.i}.${r.part}`} color={l.kind === 'add' ? 'success' : l.kind === 'del' ? 'error' : 'text'} wrap="truncate-end">
            <Text color="subtle">{' │         '}</Text>
            {chunks(l.text)[r.part]}
          </Text>
        )
      }
      const i = r.i
      const l = lines[i]!
      const isCur = i === view.cursor
      const isSel = view.anchor >= 0 && i >= selA && i <= selB && isCode(l)
      if (l.kind === 'file') return fileBar(i, `h${i}`)
      if (l.kind === 'hunk') {
        const label = `${plural(l.hidden ?? 0, 'unchanged line')}${l.text ? ` · ${l.text}` : ''}`
        const label2 = cut(label, inner - 12)
        return (
          <Text key={`l${i}`} wrap="truncate-end">
            <Text color="subtle">{' │ ┄┄ '}</Text>
            <Text color="inactive" italic>{label2}</Text>
            <Text color="subtle">{` ${'┄'.repeat(Math.max(0, inner - 8 - label2.length))}`}</Text>
          </Text>
        )
      }
      if (l.kind === 'commit') {
        const [sha = '', ...subject] = l.text.split(' ')
        return (
          <Text key={`l${i}`} wrap="truncate-end">
            <Text color="subtle">{'  ● '}</Text>
            <Text color="claude">{sha}</Text>
            <Text>{`  ${subject.join(' ')}`}</Text>
          </Text>
        )
      }
      if (l.kind === 'note') {
        return l.text.startsWith('…') ? (
          <Text key={`l${i}`} color="inactive" italic>{`    ${l.text}`}</Text>
        ) : (
          <Text key={`l${i}`} color="inactive" bold>{l.text}</Text>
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
            {guide(l, isCur, isSel)}
          </Button>
          <Box flexGrow={1} backgroundColor={isSel ? '#264f78' : undefined}>
            <Code source={hunk} path={l.file} format="diff" wrap="truncate-end" />
          </Box>
        </Box>
      )
    })

    // A thin scrollbar in the last column, shown when the rows do not fit.
    const total = rows.length
    const thumb = total > bodyRows ? Math.max(1, Math.round((bodyRows * bodyRows) / total)) : 0
    const thumbAt = thumb ? Math.round((top / Math.max(1, total - bodyRows)) * (bodyRows - thumb)) : 0
    const scrollbar = Array.from({ length: bodyRows }, (_, k) => (!thumb ? ' ' : k >= thumbAt && k < thumbAt + thumb ? '┃' : '│'))

    const selCode = lines.slice(selA, selB + 1).filter(isCode)
    const selFirst = selCode[0]
    const selLast = selCode[selCode.length - 1]
    const selLabel = selFirst && selLast ? rangeLabel({ file: selFirst.file, start: selFirst.no, end: selLast.no }) : ''

    const hints: [string, string][] = [
      ['↑↓', 'move'],
      ['⇥', 'next file'],
      ['↵', 'comment'],
      ['d', 'viewed'],
      ...(isMarkdown(lines[view.cursor]?.file ?? '') ? ([['o', 'preview']] as [string, string][]) : []),
      ['e', 'edit'],
      ['←→', 'pan'],
      ['esc', 'leave'],
    ]

    const editLines = view.box === 'edit' ? editable(lines, view) : []
    const editFirst = editLines[0]
    const editLast = editLines[editLines.length - 1]
    const footer = view.box === 'edit' && editFirst && editLast ? (
      <Box flexDirection="column">
        <Text color="suggestion">
          {`Edit ${rangeLabel({ file: editFirst.file, start: editFirst.no, end: editLast.no })} · Enter saves · Esc cancels`}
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
        <Text color="warning">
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
        {e.props.isFocused ? (
          <Text wrap="truncate-end">
            {hints.map(([key, label]) => (
              <Text key={`hint-${key}`}>
                <Text color="suggestion" bold>{key}</Text>
                <Text color="inactive">{` ${label}   `}</Text>
              </Text>
            ))}
          </Text>
        ) : (
          <Text color="inactive" wrap="truncate-end">{'Click a line to start a selection, click again to comment · /changes to use the keys'}</Text>
        )}
        <Box flexDirection="row" gap={2}>
          {comments.length > 0 ? (
            <Button key="k-send" variant="primary" label={`Send ${plural(comments.length, 'comment')} to Claude (s)`} onPress={() => send($)} />
          ) : (
            <Button plain dimColor key="k-send" label="Send to Claude (s)" onPress={() => send($)} />
          )}
          {comments.length > 0 && <Button plain dimColor key="k-clear" label="clear (x)" onPress={() => clearComments($)} />}
          <Button plain dimColor key="k-branch" label={`show ${SCOPE_LABEL[nextScope(view.scope, stagedCount)].toLowerCase()} (b)`} onPress={() => Promise.all([takeFocus($), setScope($, 'next')])} />
          <Button plain dimColor key="k-ref" label="refresh (r)" onPress={() => refresh($, true)} />
          <Button plain dimColor key="k-wrap" label={view.wrap ? 'scroll long lines (w)' : 'wrap long lines (w)'} onPress={() => Promise.all([takeFocus($), toggleWrap($)])} />
        </Box>
      </Box>
    )

    if (view.preview) {
      const text = await $.fs.read(`${root}/${view.preview}`).catch(() => '')
      return (
        <Box flexDirection="column">
          {header}
          {fileBar(lines.findIndex(l => l.kind === 'file' && l.file === view.preview), 'preview-bar')}
          <Box flexDirection="column" overflowY="scroll">
            <Markdown text={text || '_Empty file_'} />
          </Box>
          <Text wrap="truncate-end">
            <Text color="suggestion" bold>{'o'}</Text>
            <Text color="inactive">{' back to the diff   '}</Text>
            <Text color="suggestion" bold>{'↑↓'}</Text>
            <Text color="inactive">{' scroll   '}</Text>
            <Text color="suggestion" bold>{'d'}</Text>
            <Text color="inactive">{' viewed'}</Text>
          </Text>
        </Box>
      )
    }

    return (
      <Box flexDirection="column">
        {header}
        <Box flexDirection="row" height={bodyRows}>
          <Box flexDirection="column" width={inner}>
            {body}
          </Box>
          <Box flexDirection="column" width={1}>
            {scrollbar.map((ch, k) => (
              <Text key={`sb${k}`} color={ch === '┃' ? 'inactive' : 'subtle'}>{ch}</Text>
            ))}
          </Box>
        </Box>
        {footer}
      </Box>
    )
  })
}
