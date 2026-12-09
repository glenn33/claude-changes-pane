import { expect, mock, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'

type On = Parameters<TestBody>[1]
type $ = Parameters<TestBody>[0]

const PANE_PROPS = {
  title: 'Changes',
  isFocused: true,
  bodyColumns: 100,
  placement: 'dock',
  scroll: { offset: 0, bodyRows: 40 },
  view: {},
} as const

// A repo at /repo with one changed file (plus `newFiles`, untracked, and `staged`, the staged diff), `diff` its `git diff HEAD`. Returns the git commands run and the prompts sent to Claude.
type Options = { newFiles?: string[]; staged?: string; refuseSend?: string }

function repo(on: On, files: Record<string, string>, diff: string, options: Options = {}) {
  const ran: string[][] = []
  const sent: string[] = []
  mock.clock(on)
  mock.env(on, { HOME: '/home/me' })
  on('session.id', () => ({ value: 's1' }))
  on('session.cwd', () => ({ value: '/repo' }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('command.register', () => ({ value: { command: 'changes' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.focus', () => ({}))
  on('process.run', (_, e) => {
    // The `-c name=value` settings the mod adds to every git call are left out.
    const argv = e.argv.filter((a, k) => a !== '-c' && e.argv[k - 1] !== '-c')
    ran.push(argv)
    const has = (...words: string[]) => words.every(w => argv.includes(w))
    const answer = (stdout: string, exitCode = 0) => ({ value: { exitCode, stdout, stderr: '' } }) as never
    if (argv[0] === 'gh') return answer('', 1)
    if (has('--show-toplevel')) return answer('/repo\n')
    if (has('--is-inside-work-tree')) return answer('true\n')
    if (has('--show-current')) return answer('feature\n')
    if (has('--verify')) return answer('', 1)
    if (has('--others')) return answer((options.newFiles ?? []).join('\n'))
    if (has('--no-index')) {
      const name = argv[argv.length - 1]!
      return answer(`diff --git a/${name} b/${name}\nnew file mode 100644\n--- /dev/null\n+++ b/${name}\n@@ -0,0 +1 @@\n+${files[`/repo/${name}`] ?? ''}\n`)
    }
    if (has('--name-only', '--cached')) return answer(options.staged ? 'app.sql\n' : '')
    if (has('diff', '--cached', '--no-color')) return answer(options.staged ?? '')
    if (has('--name-only')) return answer(has('--cached') ? '' : `${Object.keys(files).map(f => f.replace('/repo/', '')).join('\n')}\n`)
    if (has('diff', 'HEAD', '--no-color')) return answer(diff)
    if (has('cat-file')) return answer('', (options.newFiles ?? []).some(f => argv.includes(`HEAD:${f}`)) ? 1 : 0)
    return answer('')
  })
  on('fs.read', (_, e) => (e.path in files ? { value: files[e.path]! } : { deny: 'ENOENT' }))
  on('fs.write', (_, e) => {
    files[e.path] = e.text
    return { value: undefined }
  })
  on('fs.remove', (_, e) => {
    delete files[e.path]
    return { value: undefined }
  })
  on('fs.list', () => ({ value: [] }))
  on('prompt.submit', (_, e) => {
    if (options.refuseSend) return { drop: options.refuseSend }
    sent.push(e.text)
    return { text: e.text }
  })
  return { ran, sent }
}

async function openPane($: $) {
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  return $.ui.mount({ plugin: 'changes', surface: 'terminal', component: 'Pane', requestId: 'changes', props: PANE_PROPS })
}

const SQL = 'select 1;\n-- new note\nselect 2;\n'
const SQL_DIFF = [
  'diff --git a/app.sql b/app.sql',
  'index 1111111..2222222 100644',
  '--- a/app.sql',
  '+++ b/app.sql',
  '@@ -1,3 +1,3 @@',
  ' select 1;',
  '--- old note',
  '+-- new note',
  ' select 2;',
  '',
].join('\n')

test('a removed line that starts with "--" shows in the pane, and the lines after it keep their numbers', async ($, on) => {
  repo(on, { '/repo/app.sql': SQL }, SQL_DIFF)
  const ui = await openPane($)

  await ui.press({ key: 'h0-open' })

  const unchanged = (await ui.findAll({ type: 'Code' })).map(c => c.props.source)
  expect(unchanged).toEqual(['@@ -1,1 +1,1 @@\n select 1;', '@@ -3,1 +3,1 @@\n select 2;'])
  expect(await ui.find({ type: 'Text', text: ' 2 --- old note' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: ' 2 +-- new note' })).toBeDefined()
})

test('in a changed line, only the words that changed are highlighted', async ($, on) => {
  repo(on, { '/repo/app.sql': SQL }, SQL_DIFF)
  const ui = await openPane($)

  await ui.press({ key: 'h0-open' })

  const strong = (await ui.findAll({ type: 'Text' })).filter(t => t.props.backgroundColor === '#9a3036' || t.props.backgroundColor === '#2e7a3c')
  expect(strong.map(t => t.text)).toEqual(['old', 'new'])
})

test('a comment on a line is sent to Claude with the file, line number and the line itself', async ($, on) => {
  const { sent } = repo(on, { '/repo/app.sql': SQL }, SQL_DIFF)
  const ui = await openPane($)

  await ui.press({ key: 'h0-open' })
  await ui.press({ key: 'l4' })
  await ui.press({ key: 'l4' })
  await ui.input({ key: 'box-input', text: 'Why this wording?' })
  await ui.press({ key: 'k-send' })

  expect(sent).toEqual(["Review comments on this branch's changes. Address each one:\n\n1. app.sql:2\n```diff\n+-- new note\n```\nWhy this wording?"])
})

test('clearing comments takes a second press, so one stray press loses nothing', async ($, on) => {
  const { sent } = repo(on, { '/repo/app.sql': SQL }, SQL_DIFF)
  const ui = await openPane($)
  await ui.press({ key: 'h0-open' })
  await ui.press({ key: 'l4' })
  await ui.press({ key: 'l4' })
  await ui.input({ key: 'box-input', text: 'Keep me' })

  await ui.press({ key: 'k-clear' })
  await ui.press({ key: 'k-send' })
  expect(sent).toHaveLength(1)
})

test('two presses of clear delete every comment', async ($, on) => {
  const { sent } = repo(on, { '/repo/app.sql': SQL }, SQL_DIFF)
  const ui = await openPane($)
  await ui.press({ key: 'h0-open' })
  await ui.press({ key: 'l4' })
  await ui.press({ key: 'l4' })
  await ui.input({ key: 'box-input', text: 'Drop me' })

  await ui.press({ key: 'k-clear' })
  await ui.press({ key: 'k-clear' })
  await ui.press({ key: 'k-send' })
  expect(sent).toEqual([])
})

test("Discard throws a file's uncommitted changes away only on the second press", async ($, on) => {
  const { ran } = repo(on, { '/repo/app.sql': SQL }, SQL_DIFF)
  const ui = await openPane($)
  const restores = () => ran.filter(a => a.includes('restore'))

  await ui.press({ key: 'h0-revert' })
  expect(restores()).toEqual([])

  await ui.press({ key: 'h0-revert' })
  expect(restores()).toEqual([['git', 'restore', '--source=HEAD', '--staged', '--worktree', '--', 'app.sql']])
})

test('the Markdown preview marks a new paragraph green and notes a removed one in red', async ($, on) => {
  const doc = '# Title\n\nKept.\n\nNew paragraph.\n'
  const diff = [
    'diff --git a/doc.md b/doc.md',
    '--- a/doc.md',
    '+++ b/doc.md',
    '@@ -1,5 +1,5 @@',
    ' # Title',
    ' ',
    '-Old paragraph.',
    '-',
    ' Kept.',
    ' ',
    '+New paragraph.',
    '',
  ].join('\n')
  repo(on, { '/repo/doc.md': doc }, diff)
  const ui = await openPane($)

  await ui.press({ key: 'h0-preview' })

  const bars = (await ui.findAll({ type: 'Box' })).map(b => b.props.backgroundColor).filter(c => c === '#3fa34d' || c === '#3a7bd5')
  expect(bars).toEqual(['#3fa34d'])
  expect(await ui.find({ type: 'Text', text: '▁ 2 lines removed' })).toBeDefined()
})

test('Discard on a new file deletes it, but only on the second press', async ($, on) => {
  const files: Record<string, string> = { '/repo/new.txt': 'hello' }
  repo(on, files, '', { newFiles: ['new.txt'] })
  const ui = await openPane($)

  await ui.press({ key: 'h0-revert' })
  expect(files['/repo/new.txt']).toBe('hello')

  await ui.press({ key: 'h0-revert' })
  expect(files['/repo/new.txt']).toBeUndefined()
})

test('Discard on a changed file leaves the file in place for git to restore', async ($, on) => {
  const files: Record<string, string> = { '/repo/app.sql': SQL }
  repo(on, files, SQL_DIFF)
  const ui = await openPane($)

  await ui.press({ key: 'h0-revert' })
  await ui.press({ key: 'h0-revert' })

  expect(files['/repo/app.sql']).toBe(SQL)
})

test('Unstage in the Staged view only unstages: the file on disk is not touched', async ($, on) => {
  const files: Record<string, string> = { '/repo/app.sql': SQL }
  const { ran } = repo(on, files, SQL_DIFF, { staged: SQL_DIFF })
  const ui = await openPane($)

  await ui.press({ key: 'scope-staged' })
  await ui.press({ key: 'h0-revert' })

  expect(ran.filter(a => a.includes('restore'))).toEqual([['git', 'restore', '--staged', '--', 'app.sql']])
  expect(files['/repo/app.sql']).toBe(SQL)
})

test('editing a line saves the new text in the file', async ($, on) => {
  const files: Record<string, string> = { '/repo/app.sql': SQL }
  repo(on, files, SQL_DIFF)
  const ui = await openPane($)

  await ui.press({ key: 'h0-open' })
  await ui.press({ key: 'l4' })
  await ui.press({ key: 'k-edit' })
  await ui.input({ key: 'box-input', text: '-- edited note' })

  expect(files['/repo/app.sql']).toBe('select 1;\n-- edited note\nselect 2;\n')
})

test('an edit is not saved when the file changed after the edit box opened', async ($, on) => {
  const files: Record<string, string> = { '/repo/app.sql': SQL }
  repo(on, files, SQL_DIFF)
  const ui = await openPane($)

  await ui.press({ key: 'h0-open' })
  await ui.press({ key: 'l4' })
  await ui.press({ key: 'k-edit' })
  files['/repo/app.sql'] = 'changed by Claude\n'
  await ui.input({ key: 'box-input', text: '-- edited note' })

  expect(files['/repo/app.sql']).toBe('changed by Claude\n')
})

test('comments are kept when Claude Code refuses to take them', async ($, on) => {
  const { sent } = repo(on, { '/repo/app.sql': SQL }, SQL_DIFF, { refuseSend: 'busy' })
  const ui = await openPane($)
  await ui.press({ key: 'h0-open' })
  await ui.press({ key: 'l4' })
  await ui.press({ key: 'l4' })
  await ui.input({ key: 'box-input', text: 'Keep me' })

  await ui.press({ key: 'k-send' })

  expect(sent).toEqual([])
  expect(await ui.find({ type: 'Text', text: '● Comment ' })).toBeDefined()
})
