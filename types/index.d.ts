export type DiffLine = {
  kind: 'file' | 'hunk' | 'add' | 'del' | 'ctx' | 'note' | 'commit'
  text: string
  file: string
  no: number
  adds: number
  dels: number
  // File rows: how the file changed, its old path when renamed, whether part of it is not committed yet, and how much of it is staged.
  status?: 'A' | 'D' | 'R' | 'M'
  from?: string
  dirty?: boolean
  staged?: 'all' | 'part'
  // Hunk rows: unchanged lines skipped before the hunk.
  hidden?: number
}
export type Scope = 'uncommitted' | 'staged' | 'branch'
export type View = { cursor: number; anchor: number; top: number; col: number; wrap: boolean; scope: Scope; open: string[]; multi: boolean; box: '' | 'comment' | 'file' | 'edit'; preview: string }
export type Pr = { number: number; url: string; title: string; state: string }
export type ReviewComment = { file: string; start: number; end: number; endKey: string; snippet: string[]; body: string }

declare module 'claude-code' {
  interface PluginState {
    changes: {
      where: Shaped<string>
      lines: Shaped<DiffLine[]>
      view: Shaped<View>
      comments: Shaped<ReviewComment[]>
      pr: Shaped<Pr | null>
      viewed: Shaped<Record<string, string>>
      staged: Shaped<number>
    }
  }
}
