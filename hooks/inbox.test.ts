import { expect, mock, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'

type On = Parameters<TestBody>[1]

const BASE = '/home/me/.claude/review-inbox'

function world(on: On, files: Record<string, string>) {
  const submitted: string[] = []
  mock.env(on, { HOME: '/home/me' })
  on('session.id', () => ({ value: 's1' }))
  on('session.cwd', () => ({ value: '/repo/wt' }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('process.run', (_, e) => ({ value: { exitCode: 0, stdout: e.argv.includes('--show-toplevel') ? '/repo/wt\n' : 'feature\n', stderr: '' } }) as never)
  on('command.register', () => ({ value: { command: 'changes' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('fs.write', (_, e) => {
    files[e.path] = e.text
    return { value: undefined }
  })
  on('fs.read', (_, e) => (e.path in files ? { value: files[e.path]! } : { deny: 'ENOENT' }))
  on('fs.remove', (_, e) => {
    delete files[e.path]
    return { value: undefined }
  })
  on('fs.list', (_, e) => ({
    value: Object.keys(files)
      .filter(p => p.startsWith(`${e.path}/`))
      .map(p => ({ name: p.slice(e.path.length + 1), kind: 'file' as const, size: 1, mtimeMs: 0, isLink: false })),
  }))
  on('prompt.submit', (_, e) => {
    submitted.push(e.text)
    return { text: e.text }
  })
  return submitted
}

test('a session registers itself with its worktree and branch', async ($, on) => {
  mock.clock(on)
  const files: Record<string, string> = {}
  world(on, files)

  await $.session.start({ cwd: '/repo/wt', surface: 'terminal', isInteractive: true })

  const entry = JSON.parse(files[`${BASE}/sessions/s1.json`]!)
  expect(entry.root).toBe('/repo/wt')
  expect(entry.branch).toBe('feature')
})

test('a batch in the inbox is sent to Claude once and then removed', async ($, on) => {
  const clock = mock.clock(on)
  const files: Record<string, string> = {}
  const submitted = world(on, files)
  await $.session.start({ cwd: '/repo/wt', surface: 'terminal', isInteractive: true })

  files[`${BASE}/inbox/s1/001.json`] = JSON.stringify({ text: 'Fix line 12' })
  await clock.advance(1000)
  await clock.advance(1000)

  expect(submitted).toEqual(['Fix line 12'])
  expect(`${BASE}/inbox/s1/001.json` in files).toBe(false)
})

test('another session\'s inbox is left alone', async ($, on) => {
  const clock = mock.clock(on)
  const files: Record<string, string> = {}
  const submitted = world(on, files)
  await $.session.start({ cwd: '/repo/wt', surface: 'terminal', isInteractive: true })

  files[`${BASE}/inbox/s2/001.json`] = JSON.stringify({ text: 'Not for s1' })
  await clock.advance(1000)

  expect(submitted).toEqual([])
  expect(`${BASE}/inbox/s2/001.json` in files).toBe(true)
})
