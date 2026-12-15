import { stripVTControlCharacters as plain } from 'node:util'

// OMP runs in Bun. Node-based test hosts use the same wide ranges as the TUI.
const runtime = globalThis as typeof globalThis & { Bun?: { stringWidth: (text: string) => number } }
export function cells(text: string) {
  if (runtime.Bun) return runtime.Bun.stringWidth(text)
  let size = 0
  for (const ch of plain(text))
    size +=
      /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\uff00-\uff60\p{Extended_Pictographic}]/u.test(ch)
        ? 2
        : 1
  return size
}
export function cut(text: string, width: number) {
  if (cells(text) <= width) return text
  let out = '',
    used = 0
  for (const ch of text) {
    used += cells(ch)
    if (used > width) break
    out += ch
  }
  return out
}
