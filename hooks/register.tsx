import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { DiffLine, Draft, Pr, ReviewComment, Scope, View } from '../types'

const PANE = 'changes'
const MAX_NEW_FILES = 30
const MAX_COMMITS = 15
const PR_TTL_MS = 60_000
const WHEEL_ROWS = 3
const CONFIRM_MS = 4000
const START_VIEW: View = { cursor: 0, anchor: -1, top: 0, col: 0, wrap: false, scope: 'uncommitted', open: [], multi: false, box: '', preview: '', draft: null, help: false }
const PAN = 8
// Tools that change no files: no refresh after them.
const READ_ONLY_TOOLS = new Set(['Read', 'Grep', 'Glob', 'LS', 'WebFetch', 'WebSearch', 'TodoWrite', 'ToolSearch'])
const EDIT_TOOLS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit'])
const whereAtom = atom({ plugin: 'changes', key: 'where' } as const, '', { shape: 'where-1' })
const linesAtom = atom({ plugin: 'changes', key: 'lines' } as const, [], { shape: 'lines-4' })
const viewAtom = atom({ plugin: 'changes', key: 'view' } as const, START_VIEW, { shape: 'view-11' })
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
// The session's folder, so a reload inside a worktree shows that worktree, not the launch folder.
let sessionDir = ''
let prLookup = { branch: '', at: 0 }
let helping = false
// Each refresh takes a number; one that a later refresh overtook writes nothing.
let generation = 0
let refreshing: Promise<void> | null = null
let refreshAgain = false
let lastRefreshError = ''
// The action waiting for its second press (`clear`, `discard:<file>`), and when it was armed.
let armed = { what: '', at: 0 }
const EDIT_MAX_ROWS = 10

const KEYS = new Set([
  'down', 'up', 'j', 'k', 'pagedown', 'pageup', 'left', 'right', 'return', 'c',
  'space', 'v', 'n', 'p', ']', '[', 's', 'x', 'r', 'm', 'tab', 'e', 'i', 'h', 'l', 'w', 'd', 'b', 'o', '?',
])
const isMarkdown = (file: string) => /\.(md|markdown|mdx)$/i.test(file)

type Row =
  | { kind: 'line'; i: number }
  | { kind: 'cont'; i: number; part: number }
  | { kind: 'comment'; c: number; part: number }
  | { kind: 'gap'; i: number }

const STATUS_COLOR = { A: 'success', D: 'error', R: 'suggestion', M: 'warning' } as const
const LINE_BG = { add: '#173a1f', del: '#4a1c1f' } as const
const WORD_BG = { add: '#2e7a3c', del: '#9a3036' } as const
const SELECTED_BG = '#264f78'
// The line number and +/− drawn before a changed line, like /diff.
const gutterOf = (l: DiffLine) => ` ${l.no} ${l.kind === 'add' ? '+' : '-'}`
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

// Git paths unquoted, so names with accents arrive as they are on disk.
function run($: EngineInterface, argv: readonly string[], cwd = target || sessionDir) {
  const full =
    argv[0] === 'git'
      ? ['git', '-c', 'core.quotePath=false', '-c', 'diff.noprefix=false', '-c', 'diff.mnemonicPrefix=false', ...argv.slice(1)]
      : argv
  return $.process.run(full, cwd ? { cwd } : undefined)
}

// The path in `diff --git a/<p> b/<p>`, safe when the path itself holds " b/".
function gitPath(line: string): string {
  const rest = line.slice('diff --git a/'.length)
  const half = (rest.length - 3) / 2
  if (Number.isInteger(half) && rest.slice(half, half + 3) === ' b/' && rest.slice(0, half) === rest.slice(half + 3)) return rest.slice(0, half)
  return rest.replace(/^.* b\//, '')
}

// True on the second press within a few seconds; the first only shows `ask`.
function confirmed($: EngineInterface, what: string, ask: string): boolean {
  if (armed.what === what && Date.now() - armed.at < CONFIRM_MS) {
    armed = { what: '', at: 0 }
    return true
  }
  armed = { what, at: Date.now() }
  $.ui.toast(ask)
  return false
}

async function follow($: EngineInterface, file: string) {
  const dir = file.slice(0, file.lastIndexOf('/')) || '/'
  const at = { cwd: dir }
  const common = ['git', 'rev-parse', '--path-format=absolute', '--git-common-dir']
  const top = await $.process.run(['git', 'rev-parse', '--show-toplevel'], at).catch(() => undefined)
  if (!top || top.exitCode !== 0) return
  // Git-ignored files (plans, scratch, build output) say nothing about which worktree is being worked on.
  const ignored = await $.process.run(['git', 'check-ignore', '-q', file], at)
  if (ignored.exitCode === 0) return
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
  // Header lines only come before a file's first hunk: inside one, `--- x` is a removed line `-- x`.
  let inHunk = false
  for (const line of text.split('\n')) {
    if (line.startsWith('diff --git')) {
      file = gitPath(line)
      header = { kind: 'file', text: file, file, no: 0, adds: 0, dels: 0, status: 'M' }
      out.push(header)
      shownTo = 1
      inHunk = false
    } else if (line.startsWith('\\')) {
      continue
    } else if (!inHunk && line.startsWith('new file mode')) {
      if (header) header.status = 'A'
    } else if (!inHunk && line.startsWith('deleted file mode')) {
      if (header) header.status = 'D'
    } else if (!inHunk && line.startsWith('rename from ')) {
      if (header) {
        header.status = 'R'
        header.from = line.slice('rename from '.length)
      }
    } else if (!inHunk && line.startsWith('rename to ')) {
      file = line.slice('rename to '.length)
      if (header) header.file = header.text = file
    } else if (!inHunk && /^(index |--- |\+\+\+ |similarity|old mode|new mode|Binary files )/.test(line)) {
      continue
    } else if (line.startsWith('@@')) {
      inHunk = true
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
  emphasize(out)
  if (extraNote) out.push({ kind: 'note', text: extraNote, file: '', no: 0, adds: 0, dels: 0 })
  return out
}

const TOKEN = /\w+|\s+|[^\w\s]/g
const MAX_TOKEN_PAIRS = 40_000

// The words that differ between an old and a new line, as [start, end) offsets two by two; none when the lines share too little to be worth it.
function changedWords(a: string, b: string): [number[], number[]] | null {
  const ta = a.match(TOKEN) ?? []
  const tb = b.match(TOKEN) ?? []
  if (!ta.length || !tb.length || ta.length * tb.length > MAX_TOKEN_PAIRS) return null
  // Longest common run of tokens, from the end, so the walk below goes forwards.
  const common = Array.from({ length: ta.length + 1 }, () => new Uint16Array(tb.length + 1))
  for (let i = ta.length - 1; i >= 0; i--) {
    for (let j = tb.length - 1; j >= 0; j--) {
      common[i]![j] = ta[i] === tb[j] ? common[i + 1]![j + 1]! + 1 : Math.max(common[i + 1]![j]!, common[i]![j + 1]!)
    }
  }
  const marksA: number[] = []
  const marksB: number[] = []
  const mark = (marks: number[], from: number, to: number) => {
    if (marks.length && marks[marks.length - 1] === from) marks[marks.length - 1] = to
    else marks.push(from, to)
  }
  let i = 0
  let j = 0
  let atA = 0
  let atB = 0
  let same = 0
  while (i < ta.length || j < tb.length) {
    if (i < ta.length && j < tb.length && ta[i] === tb[j]) {
      same += ta[i]!.length
      atA += ta[i++]!.length
      atB += tb[j++]!.length
    } else if (j >= tb.length || (i < ta.length && common[i + 1]![j]! >= common[i]![j + 1]!)) {
      mark(marksA, atA, (atA += ta[i++]!.length))
    } else {
      mark(marksB, atB, (atB += tb[j++]!.length))
    }
  }
  if (same < Math.max(a.length, b.length) * 0.4) return null
  return [marksA, marksB]
}

// Pairs each run of removed lines with the added lines right after it, and marks the words that changed.
function emphasize(lines: DiffLine[]) {
  for (let k = 0; k < lines.length; ) {
    if (lines[k]!.kind !== 'del') {
      k++
      continue
    }
    const dels: DiffLine[] = []
    while (lines[k]?.kind === 'del') dels.push(lines[k++]!)
    const adds: DiffLine[] = []
    while (lines[k]?.kind === 'add') adds.push(lines[k++]!)
    for (let n = 0; n < Math.min(dels.length, adds.length); n++) {
      const found = changedWords(dels[n]!.text, adds[n]!.text)
      if (!found) continue
      dels[n]!.marks = found[0]
      adds[n]!.marks = found[1]
    }
  }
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
  if (whole && base && !fork) return [note(`Could not find where this branch left ${base.replace('origin/', '')}`)]
  const tracked = await run($, ['git', 'diff', fork || 'HEAD', '--no-color', '--no-ext-diff'])
  if (tracked.exitCode !== 0) return [note(`git diff failed: ${tracked.stderr.trim().split('\n')[0] ?? ''}`)]
  const uncommitted = await run($, ['git', 'diff', 'HEAD', '--name-only'])
  // Paths from the repo root, like the diff's, wherever the session started.
  const untracked = await run($, ['git', 'ls-files', '--others', '--exclude-standard', '--full-name', '--', ':/'])
  const newFiles = untracked.stdout.split('\n').filter(Boolean)
  const dirty = new Set([...uncommitted.stdout.split('\n').filter(Boolean), ...newFiles])
  let text = tracked.stdout
  for (const file of newFiles.slice(0, MAX_NEW_FILES)) {
    const one = await run($, ['git', 'diff', '--no-index', '--no-color', '--', '/dev/null', file], root)
    text += one.stdout
  }
  const extra = newFiles.length > MAX_NEW_FILES ? `…and ${newFiles.length - MAX_NEW_FILES} more new files` : ''
  const found = parse(text, extra)
  for (const l of found) if (l.kind === 'file' && dirty.has(l.file)) l.dirty = true
  return found
}

const note = (text: string): DiffLine => ({ kind: 'note', text, file: '', no: 0, adds: 0, dels: 0 })

async function commitLines($: EngineInterface, branch: string, base: string): Promise<DiffLine[]> {
  if (!base || base === `origin/${branch}`) return []
  const count = Number((await run($, ['git', 'rev-list', '--count', `${base}..HEAD`])).stdout.trim()) || 0
  if (!count) return []
  const log = await run($, ['git', 'log', '--no-color', '--format=%h %s', '-n', String(MAX_COMMITS), `${base}..HEAD`])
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

// Comments and viewed marks are kept with the conversation, so a restart or resume does not lose them.
async function keepComments($: EngineInterface, change: (list: ReviewComment[]) => ReviewComment[]) {
  const value = change(await read($, commentsAtom))
  await $.state.set({ plugin: 'changes', key: 'comments' }, { shape: 'comments-1', value }, { lasts: 'transcript' })
}

async function keepViewed($: EngineInterface, change: (marks: Record<string, string>) => Record<string, string>) {
  const value = change(await read($, viewedAtom))
  await $.state.set({ plugin: 'changes', key: 'viewed' }, { shape: 'viewed-2', value }, { lasts: 'transcript' })
}

async function refresh($: EngineInterface, force = false) {
  const mine = ++generation
  const cwd = await $.session.cwd()
  sessionDir = cwd
  const top =(await run($, ['git', 'rev-parse', '--show-toplevel'])).stdout.trim() || cwd
  if (mine !== generation) return
  root = top
  const branch = (await run($, ['git', 'branch', '--show-current'])).stdout.trim()
  const base = await baseRef($)
  const names = async (argv: string[]) => new Set((await run($, argv)).stdout.split('\n').filter(Boolean))
  const staged = await names(['git', 'diff', '--cached', '--name-only'])
  const unstaged = await names(['git', 'diff', '--name-only'])
  if (mine !== generation) return
  await update($, stagedAtom, () => staged.size)
  // A Staged view left empty by a commit goes back to Uncommitted.
  if (!staged.size) await update($, viewAtom, v => (v.scope === 'staged' ? { ...v, scope: 'uncommitted' as const } : v))
  const scope = (await read($, viewAtom)).scope
  const diff = await collect($, base, scope)
  for (const l of diff) if (l.kind === 'file' && staged.has(l.file)) l.staged = unstaged.has(l.file) ? 'part' : 'all'
  const where = `${root.split('/').pop() ?? root} · ${branch || 'detached'}`
  const found = [...(scope === 'branch' ? await commitLines($, branch, base) : []), ...diff]
  const firstFile = Math.max(0, found.findIndex(l => l.kind === 'file'))
  // A later refresh, or a switch of view while this one ran, owns the pane now.
  if (mine !== generation || (await read($, viewAtom)).scope !== scope) return
  const before = await read($, linesAtom)
  // The preview is closed before its file leaves the list, so no drawing looks for a file that is gone.
  await update($, viewAtom, v => {
    const kept = v.preview && !found.some(l => l.kind === 'file' && l.file === v.preview) ? { ...v, preview: '' } : v
    // The cursor stays on its line when lines above it come or go; a selection is dropped.
    const was = before[v.cursor]
    const at = was ? found.findIndex(l => l.file === was.file && l.kind === was.kind && (l.kind === 'file' || keyOf(l) === keyOf(was))) : -1
    const cursor = at >= 0 ? at : v.cursor
    const moved = cursor !== v.cursor || before.length !== found.length ? { ...kept, cursor, anchor: -1 } : kept
    return found[moved.cursor]?.kind === 'commit' || found[moved.cursor]?.kind === 'note' ? { ...moved, cursor: firstFile, top: 0 } : moved
  })
  await update($, linesAtom, () => found)
  await update($, whereAtom, () => where)
  await refreshPr($, branch, force)
}

// After a tool call: one refresh at a time, and one more if calls came in while it ran.
function refreshSoon($: EngineInterface) {
  if (refreshing) {
    refreshAgain = true
    return
  }
  refreshing = (async () => {
    do {
      refreshAgain = false
      await refresh($).catch((err: unknown) => {
        const why = err instanceof Error ? err.message : String(err)
        if (why !== lastRefreshError) $.ui.toast(`Changes pane could not refresh: ${why}`)
        lastRefreshError = why
      })
    } while (refreshAgain)
  })().finally(() => {
    refreshing = null
  })
}

type PreviewBlock = { text: string; mark: '' | 'add' | 'mod'; removedBefore: number }

// The Markdown file cut at blank lines (never inside a code fence), each block marked like an editor's gutter:
// green when all its changed lines are new, blue when lines in it were also removed, and a red note where lines were removed between blocks.
function previewBlocks(text: string, diff: DiffLine[]): PreviewBlock[] {
  const added = new Set(diff.filter(l => l.kind === 'add').map(l => l.no))
  // Where removed lines were, as the new-file line they sat before, with how many.
  const removedAt = new Map<number, number>()
  let pending = 0
  let lastNew = 0
  for (const l of diff) {
    if (l.kind === 'del') pending++
    else if (l.kind === 'add' || l.kind === 'ctx') {
      if (pending) removedAt.set(l.no, (removedAt.get(l.no) ?? 0) + pending)
      pending = 0
      lastNew = l.no
    } else if (l.kind === 'hunk' && pending) {
      removedAt.set(lastNew + 1, (removedAt.get(lastNew + 1) ?? 0) + pending)
      pending = 0
    }
  }
  if (pending) removedAt.set(lastNew + 1, (removedAt.get(lastNew + 1) ?? 0) + pending)

  const rows = text.split('\n')
  const blocks: PreviewBlock[] = []
  let start = 0
  let fenced = false
  let prevEnd = 0
  const close = (end: number) => {
    if (end <= start) return
    let adds = 0
    let removedInside = 0
    let removedBefore = 0
    for (let n = prevEnd + 1; n <= end; n++) {
      if (added.has(n)) adds++
      const gone = removedAt.get(n) ?? 0
      // Removed just above the block's first line: lines removed between blocks, not from this one.
      if (n <= start + 1) removedBefore += gone
      else removedInside += gone
    }
    // Lines removed right before a block it also adds to count as a change to the block.
    if (adds && removedBefore) {
      removedInside += removedBefore
      removedBefore = 0
    }
    const mark = adds ? (removedInside ? 'mod' : 'add') : removedInside ? 'mod' : ''
    blocks.push({ text: rows.slice(start, end).join('\n'), mark, removedBefore })
    prevEnd = end
  }
  rows.forEach((row, k) => {
    if (/^\s*(```|~~~)/.test(row)) fenced = !fenced
    if (!fenced && !row.trim()) {
      close(k)
      start = k + 1
    }
  })
  close(rows.length)
  const leftover = [...removedAt].filter(([n]) => n > prevEnd).reduce((s, [, c]) => s + c, 0)
  if (leftover) blocks.push({ text: '', mark: '', removedBefore: leftover })
  return blocks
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

const sign = (l: DiffLine) => (l.kind === 'add' ? '+' : l.kind === 'del' ? '-' : ' ')

// Fixes what the box is about when it opens. Line numbers are the new file's, or the old file's when only removed lines are picked.
function draftOf(lines: DiffLine[], view: View, box: View['box']): Draft | null {
  const head = lines[view.cursor]
  if (box === 'file') return head ? { root, file: head.file, start: 0, end: 0, endKey: 'file', snippet: [], text: '' } : null
  const [a, b] = selection(lines, view)
  const code = box === 'edit' ? editable(lines, view) : lines.slice(a, b + 1).filter(isCode)
  const kept = code.filter(l => l.kind !== 'del')
  const numbered = kept.length ? kept : code
  const first = numbered[0]
  const last = numbered[numbered.length - 1]
  if (!first || !last) return null
  return {
    root,
    file: first.file,
    start: first.no,
    end: last.no,
    endKey: keyOf(code[code.length - 1]!),
    snippet: code.map(l => sign(l) + l.text),
    text: code.map(l => l.text).join('\n'),
  }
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

// The view is read inside the update, so two quick key presses both land.
async function setView($: EngineInterface, fn: (v: View, lines: DiffLine[], comments: ReviewComment[]) => View) {
  const lines = await read($, linesAtom)
  const comments = await read($, commentsAtom)
  await update($, viewAtom, stored => fn({ ...stored, cursor: Math.max(0, Math.min(stored.cursor, lines.length - 1)) }, lines, comments))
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
    const next = withCursor(lines, comments, { ...v, box: 'comment' }, i, false)
    return { ...next, draft: draftOf(lines, next, 'comment') }
  })
  const v = await read($, viewAtom)
  if (v.box) {
    editing = true
    void $.ui.focus({ requestId: PANE, key: 'box-input' }).catch(() => undefined)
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
  await keepViewed($, v => {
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
  const lines = await read($, linesAtom)
  editing = true
  await update($, viewAtom, v => ({ ...v, box, draft: draftOf(lines, v, box) }))
  void $.ui.focus({ requestId: PANE, key: 'box-input' }).catch(() => undefined)
}

async function startComment($: EngineInterface, onFile: boolean) {
  const { lines, view } = await load($)
  if (lines[view.cursor]?.kind === 'file') return onFile ? openBox($, 'file') : fold($, 'toggle')
  const [a, b] = selection(lines, view)
  if (!lines.slice(a, b + 1).some(isCode)) {
    $.ui.toast('Select a line to comment on')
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
    $.ui.toast('Switch to Uncommitted (b) to edit')
    return
  }
  const rows = editable(lines, view)
  if (!rows.length) {
    $.ui.toast('Removed (red) lines cannot be edited')
    return
  }
  if (rows.length > 40) {
    $.ui.toast('Select at most 40 lines to edit')
    return
  }
  // Lines hidden between two hunks are not in the box, so saving would drop them.
  if (rows.some((l, k) => k > 0 && l.no !== rows[k - 1]!.no + 1)) {
    $.ui.toast('Select lines with no hidden lines between them to edit')
    return
  }
  await openBox($, 'edit')
}

async function saveEdit($: EngineInterface, text: string) {
  const draft = (await read($, viewAtom)).draft
  const bare = (s: string) => s.replace(/\r$/gm, '')
  if (draft && bare(text) !== bare(draft.text)) {
    const path = `${draft.root}/${draft.file}`
    let content: string
    try {
      content = await $.fs.read(path)
    } catch (err) {
      $.ui.toast(`Nothing saved: could not read ${draft.file} (${err instanceof Error ? err.message : String(err)})`)
      return stopEditing($)
    }
    const all = content.split('\n')
    // The file must still hold what the box opened with: Claude or an editor may have changed it since.
    if (all.slice(draft.start - 1, draft.end).join('\n') !== draft.text) {
      $.ui.toast(`${draft.file} changed meanwhile, so nothing was saved. Try again`)
      return stopEditing($)
    }
    const eol = draft.text.includes('\r') ? '\r' : ''
    all.splice(draft.start - 1, draft.end - draft.start + 1, ...bare(text).split('\n').map(s => s + eol))
    try {
      await $.fs.write(path, all.join('\n'))
    } catch (err) {
      $.ui.toast(`Nothing saved: ${err instanceof Error ? err.message : String(err)}`)
      return stopEditing($)
    }
    $.ui.toast(`Saved ${rangeLabel(draft)}`)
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
  await update($, viewAtom, v => ({ ...v, box: '' as const, anchor: -1, draft: null }))
  await takeFocus($)
}

async function saveComment($: EngineInterface, body: string) {
  const draft = (await read($, viewAtom)).draft
  if (draft && body.trim()) {
    const { file, start, end, endKey, snippet } = draft
    await keepComments($, list => [...list, { file, start, end, endKey, snippet, body: body.trim() }])
  }
  await stopEditing($)
}

async function send($: EngineInterface) {
  const comments = await read($, commentsAtom)
  if (!comments.length) {
    $.ui.toast('No comments yet: select lines and press Enter')
    return
  }
  const sent = await $.prompt.submit({ text: reviewText(comments), asUser: true, consent: 'Pressed Send in the Changes pane' })
  if ('drop' in sent && sent.drop !== undefined) {
    $.ui.toast(`Not sent, your comments are kept: ${sent.drop}`)
    return
  }
  await keepComments($, () => [])
  $.ui.toast(`Sent ${plural(comments.length, 'comment')} to Claude`)
}

async function clearComments($: EngineInterface) {
  const n = (await read($, commentsAtom)).length
  if (!n || !confirmed($, 'clear', `Press x again to delete ${plural(n, 'comment')}`)) return
  await keepComments($, () => [])
  $.ui.toast(`Deleted ${plural(n, 'comment')}`)
}

async function deleteComment($: EngineInterface, gone: ReviewComment) {
  const same = (c: ReviewComment) => c.file === gone.file && c.endKey === gone.endKey && c.body === gone.body
  await keepComments($, list => {
    const at = list.findIndex(same)
    return at < 0 ? list : list.filter((_, k) => k !== at)
  })
}

// Like VS Code's Discard Changes: puts the file back as it was at the last commit (a new file is deleted). In the Staged view it only unstages.
async function revertFile($: EngineInterface, l: DiffLine, scope: Scope) {
  const paths = l.from ? [l.from, l.file] : [l.file]
  const failed = async (argv: string[]) => {
    const r = await run($, argv, root)
    if (r.exitCode === 0) return false
    $.ui.toast(`${scope === 'staged' ? 'Unstage' : 'Discard'} failed: ${r.stderr.trim().split('\n')[0] || `git exited ${r.exitCode}`}`)
    await refresh($)
    return true
  }
  if (scope === 'staged') {
    if (await failed(['git', 'restore', '--staged', '--', ...paths])) return
    $.ui.toast(`Unstaged ${l.file}`)
    return refresh($)
  }
  if (!confirmed($, `discard:${l.file}`, `Press Discard again to throw away all uncommitted changes to ${l.file}`)) return
  const inHead = (p: string) => run($, ['git', 'cat-file', '-e', `HEAD:${p}`], root).then(r => r.exitCode === 0)
  for (const p of paths) {
    if (await inHead(p)) {
      if (await failed(['git', 'restore', '--source=HEAD', '--staged', '--worktree', '--', p])) return
    } else {
      if (await failed(['git', 'rm', '--cached', '--quiet', '--ignore-unmatch', '--', p])) return
      try {
        await $.fs.remove(`${root}/${p}`)
      } catch (err) {
        $.ui.toast(`Discard failed: could not delete ${p} (${err instanceof Error ? err.message : String(err)})`)
        return refresh($)
      }
    }
  }
  $.ui.toast(`Discarded changes to ${l.file}`)
  await refresh($)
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
  if (key === '?') return update($, viewAtom, v => ({ ...v, help: true }))
}

const HELP: [string, string][] = [
  ['↑↓  j k', 'move · PgUp PgDn a page'],
  ['Tab  n p', 'next / previous file (n p also open it)'],
  ['→ ←  l h', 'scroll a long line; → opens a file, ← at the edge closes it'],
  ['Shift+↑↓  v', 'select lines (or click a line, then click again)'],
  ['Enter', 'comment on the selected lines'],
  ['c', 'on a file row, comment on the whole file'],
  ['e', 'edit the selected lines in place'],
  ['s', 'send all comments to Claude'],
  ['x x', 'delete all comments (press twice)'],
  ['d', 'mark the file viewed and open the next one'],
  ['b', 'switch view: Uncommitted, Staged, Whole branch'],
  ['o', 'preview a Markdown file'],
  ['w', 'wrap long lines / scroll them sideways'],
  ['m', 'one file open at a time / many'],
  ['r', 'refresh'],
  ['Esc', 'back to the prompt'],
]

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'changes', description: 'Review uncommitted changes and comment on lines' })
    await refresh($, true)
    await update($, viewAtom, v => ({ ...v, box: '' as const, draft: null, help: false }))
    void openPane($, false)
    return next(e)
  })

  on('command.run', { command: 'changes' }, async $ => {
    await refresh($, true)
    await openPane($, true)
    return { text: 'Changes panel focused. Esc to go back to the prompt.' }
  })

  on('tool.call', async ($, e, next) => {
    const ran = await next(e)
    const tool = String((e as { tool?: unknown }).tool ?? '')
    if (READ_ONLY_TOOLS.has(tool)) return ran
    const file = 'file_path' in e && typeof e.file_path === 'string' ? e.file_path : ''
    // Follows the worktree Claude edits, not one it only reads.
    if (EDIT_TOOLS.has(tool) && file.startsWith('/')) await follow($, file)
    refreshSoon($)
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
    if (helping) {
      void update($, viewAtom, v => ({ ...v, help: false }))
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
    helping = view.help
    const width = Math.max(30, e.props.bodyColumns ?? 60)
    // The last column holds the scrollbar.
    const inner = width - 1
    const draft = view.draft
    const editRows = view.box === 'edit' && draft ? Math.min(EDIT_MAX_ROWS, draft.text.split('\n').length + 1) : 0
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

    if (view.help) {
      return (
        <Box flexDirection="column">
          {header}
          {HELP.map(([keys, what]) => (
            <Text key={`help-${keys}`} wrap="truncate-end">
              <Text color="suggestion" bold>{keys.padEnd(13)}</Text>
              <Text>{what}</Text>
            </Text>
          ))}
          <Text color="inactive">{'Any key closes this'}</Text>
        </Box>
      )
    }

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
      // Discard puts the file back as committed; in the Staged view the same chip unstages it. Committed work has none.
      const revert = view.scope === 'uncommitted' ? ' Discard ' : view.scope === 'staged' ? ' Unstage ' : ''
      // Preview, Comment, Viewed and Discard chips, each with the column the terminal keeps for its hover bar; else room for ✓.
      const room = Math.max(4, inner - 6 - right.length - tags.length - (always ? 31 + (revert ? revert.length + 1 : 0) : 2))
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
        ...(revert
          ? [
              <Button plain key={`${key}-revert`} onPress={() => Promise.all([takeFocus($), revertFile($, l, view.scope)])}>
                <Text color="text" backgroundColor="#5a2d2d" hover={{ backgroundColor: '#7a3535' }}>{revert}</Text>
              </Button>,
            ]
          : []),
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

    // A removed or added line: its row in red or green, the words that changed in a deeper shade, the same on every wrapped row.
    const changedRow = (l: DiffLine, from: number, to: number, lead: string, isSel = false) => {
      const kind = l.kind === 'add' ? 'add' : 'del'
      const marks = l.marks ?? []
      const pieces: { text: string; strong: boolean }[] = []
      let at = from
      for (let k = 0; k < marks.length && at < to; k += 2) {
        const start = Math.max(at, marks[k]!)
        const end = Math.min(to, marks[k + 1]!)
        if (end <= start) continue
        if (start > at) pieces.push({ text: l.text.slice(at, start), strong: false })
        pieces.push({ text: l.text.slice(start, end), strong: true })
        at = end
      }
      if (at < to) pieces.push({ text: l.text.slice(at, to), strong: false })
      return (
        <Box flexGrow={1} backgroundColor={isSel ? SELECTED_BG : LINE_BG[kind]}>
          <Text wrap="truncate-end">
            <Text color={kind === 'add' ? 'success' : 'error'}>{lead}</Text>
            {pieces.map((p, k) =>
              p.strong ? (
                <Text key={`p${k}`} color="text" backgroundColor={WORD_BG[kind]}>{p.text}</Text>
              ) : (
                <Text key={`p${k}`} color={kind === 'add' ? 'success' : 'error'}>{p.text}</Text>
              ),
            )}
          </Text>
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
                  <Button plain dimColor key={`del${r.c}`} label="✕ " onPress={() => Promise.all([takeFocus($), deleteComment($, c)])} />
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
        const parts = chunks(l.text)
        const from = parts.slice(0, r.part).reduce((n, p) => n + p.length, 0)
        if (l.kind === 'add' || l.kind === 'del') {
          return (
            <Box key={`w${r.i}.${r.part}`} flexDirection="row">
              <Text color="subtle">{' │ '}</Text>
              {changedRow(l, from, from + (parts[r.part]?.length ?? 0), ' '.repeat(gutterOf(l).length))}
            </Box>
          )
        }
        return (
          <Text key={`w${r.i}.${r.part}`} wrap="truncate-end">
            <Text color="subtle">{' │         '}</Text>
            {parts[r.part]}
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
      const button = (
        <Button plain key={`l${i}`} onPress={() => Promise.all([takeFocus($), clickLine($, i)])}>
          {guide(l, isCur, isSel)}
        </Button>
      )
      if (l.kind === 'add' || l.kind === 'del') {
        // Wrapped: the row's first part. Scrolled sideways: from the column, behind an ellipsis.
        const from = view.wrap ? 0 : view.col ? view.col + 1 : 0
        const to = view.wrap ? (chunks(l.text)[0]?.length ?? 0) : l.text.length
        return (
          <Box key={`r${i}`} flexDirection="row">
            {button}
            {changedRow(l, from, to, gutterOf(l) + (!view.wrap && view.col ? '…' : ''), isSel)}
          </Box>
        )
      }
      // Unchanged lines: one single-line hunk, so the engine's highlighter draws the code in colour.
      return (
        <Box key={`r${i}`} flexDirection="row">
          {button}
          <Box flexGrow={1} backgroundColor={isSel ? SELECTED_BG : undefined}>
            <Code source={`@@ -${l.no},1 +${l.no},1 @@\n ${slid(l.text)}`} path={l.file} format="diff" wrap="truncate-end" />
          </Box>
        </Box>
      )
    })

    // A thin scrollbar in the last column, shown when the rows do not fit.
    const total = rows.length
    const thumb = total > bodyRows ? Math.max(1, Math.round((bodyRows * bodyRows) / total)) : 0
    const thumbAt = thumb ? Math.round((top / Math.max(1, total - bodyRows)) * (bodyRows - thumb)) : 0
    const scrollbar = Array.from({ length: bodyRows }, (_, k) => (!thumb ? ' ' : k >= thumbAt && k < thumbAt + thumb ? '┃' : '│'))

    const hints: [string, string][] = [
      ['?', 'all keys'],
      ['↑↓', 'move'],
      ['⇥', 'next file'],
      ['↵', 'comment'],
      ['d', 'viewed'],
    ]

    const footer = view.box === 'edit' && draft ? (
      <Box flexDirection="column">
        <Text color="suggestion" wrap="truncate-end">{`Edit ${rangeLabel(draft)}   Shift+Enter new line · Esc cancel`}</Text>
        <Input
          key="box-input"
          rows={editRows}
          autoFocus
          submitLabel="save"
          value={draft.text.replace(/\r$/gm, '')}
          onSubmit={v => saveEdit($, v)}
        />
      </Box>
    ) : view.box ? (
      <Box flexDirection="column">
        <Text color="warning">{`${draft ? `Comment on ${rangeLabel(draft)}` : 'Comment'}   Esc cancel`}</Text>
        <Input
          key="box-input"
          rows={2}
          autoFocus
          submitLabel="save"
          placeholder="Write a comment or a question"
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
          <Text color="inactive" wrap="truncate-end">{'Click a line, then click again to comment · /changes for keys'}</Text>
        )}
        <Box flexDirection="row" gap={2}>
          {comments.length > 0 ? (
            <Button key="k-send" variant="primary" label={`Send ${plural(comments.length, 'comment')} to Claude (s)`} onPress={() => send($)} />
          ) : (
            <Button plain dimColor key="k-send" label="Send to Claude (s)" onPress={() => send($)} />
          )}
          {comments.length > 0 && <Button plain dimColor key="k-clear" label="clear (x)" onPress={() => clearComments($)} />}
          <Button plain dimColor key="k-branch" label={`show ${SCOPE_LABEL[nextScope(view.scope, stagedCount)].toLowerCase()} (b)`} onPress={() => Promise.all([takeFocus($), setScope($, 'next')])} />
          {view.scope !== 'staged' && (lines[view.cursor]?.kind === 'add' || lines[view.cursor]?.kind === 'ctx') && (
            <Button plain dimColor key="k-edit" label="edit lines (e)" onPress={() => Promise.all([takeFocus($), startEdit($)])} />
          )}
          <Button plain dimColor key="k-ref" label="refresh (r)" onPress={() => refresh($, true)} />
          <Button plain dimColor key="k-wrap" label={view.wrap ? 'scroll long lines (w)' : 'wrap long lines (w)'} onPress={() => Promise.all([takeFocus($), toggleWrap($)])} />
        </Box>
      </Box>
    )

    if (view.preview) {
      const text =
        view.scope === 'staged'
          ? (await run($, ['git', 'show', `:${view.preview}`], root)).stdout
          : await $.fs.read(`${root}/${view.preview}`).catch(() => `_Could not read ${view.preview}_`)
      const bar = lines.findIndex(l => l.kind === 'file' && l.file === view.preview)
      return (
        <Box flexDirection="column">
          {header}
          {bar >= 0 && fileBar(bar, 'preview-bar')}
          <Box flexDirection="column" overflowY="scroll">
            {text ? (
              previewBlocks(text, lines.filter(l => l.file === view.preview)).map((b, k) => (
                <Box key={`pb${k}`} flexDirection="column" marginBottom={1}>
                  {b.removedBefore > 0 && <Text color="error">{`▁ ${plural(b.removedBefore, 'line')} removed`}</Text>}
                  <Box flexDirection="row">
                    <Box width={1} backgroundColor={b.mark === 'add' ? '#3fa34d' : b.mark === 'mod' ? '#3a7bd5' : undefined} />
                    <Box width={1} />
                    <Box flexDirection="column" flexGrow={1}>
                      <Markdown text={b.text} />
                    </Box>
                  </Box>
                </Box>
              ))
            ) : (
              <Markdown text="_Empty file_" />
            )}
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
