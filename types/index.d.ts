export type DiffLine = {
  kind: 'file' | 'hunk' | 'add' | 'del' | 'ctx' | 'note' | 'commit'
  text: string
  file: string
  no: number
  adds: number
  dels: number
}
export type View = { cursor: number; anchor: number; top: number; col: number; wrap: boolean; open: string[]; multi: boolean; box: '' | 'comment' | 'file' | 'edit' }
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
    }
  }
}
