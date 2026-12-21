import { stripVTControlCharacters } from 'node:util'
import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent'
import { bi } from './preferences.js'
import { isOrchestrator, type Phase } from './provider.js'
import { executorColor } from './status.js'

type Stage = { name: string; tasks: { content: string; status: string }[] }
type Snapshot = {
  phases: Stage[]
  op?: string
  completedTasks?: { phase: string; content: string }[]
}
type KeyPress = { id: string; kind: 'press' | 'repeat' | 'release' }
const key = (stage: string, content: string) => JSON.stringify([stage, content])
const clean = (text: string) => stripVTControlCharacters(text).replace(/\p{Cc}/gu, ' ')

function decodeKey(data: string): KeyPress | undefined {
  if (data === '\x1b') return { id: 'escape', kind: 'press' }
  if (data === '\r' || data === '\n') return { id: 'enter', kind: 'press' }
  if (data === 'q' || data === 'j' || data === 'k') return { id: data, kind: 'press' }
  const csiU = /^\x1b\[(\d+)(?::[0-9:]*)?(?:;(\d+)?(?::(\d+))?)?(?:;[0-9:]*)?u$/.exec(data)
  if (csiU) {
    if (Number(csiU[2] ?? 1) !== 1) return undefined
    const event = Number(csiU[3] ?? 1)
    if (event !== 1 && event !== 2 && event !== 3) return undefined
    const cp = Number(csiU[1])
    const id =
      cp === 27
        ? 'escape'
        : cp === 13 || cp === 10
          ? 'enter'
          : cp === 113
            ? 'q'
            : cp === 106
              ? 'j'
              : cp === 107
                ? 'k'
                : undefined
    if (!id) return undefined
    return { id, kind: event === 3 ? 'release' : event === 2 ? 'repeat' : 'press' }
  }
  const arrow = /^\x1b\[(?:1)?(?:;(\d+)?(?::(\d+))?)?([AB])$/.exec(data)
  if (!arrow || Number(arrow[1] ?? 1) !== 1) return undefined
  const event = Number(arrow[2] ?? 1)
  if (event !== 1 && event !== 2 && event !== 3) return undefined
  return {
    id: arrow[3] === 'A' ? 'up' : 'down',
    kind: event === 3 ? 'release' : event === 2 ? 'repeat' : 'press',
  }
}

// Only explicit completion transitions identify a role. OMP advances the next task automatically.
function history(ctx: ExtensionContext, state: string) {
  const owners = new Map<string, Phase>()
  let phases: Stage[] = [], phase: Phase = 'plan', routed = true
  for (const entry of ctx.sessionManager.getBranch()) {
    // /clear resets the conversation and route, but OMP retains its task snapshot.
    if (entry.type === 'reset_boundary') phase = 'plan'
    if (entry.type === 'model_change' && (!entry.role || entry.role === 'default'))
      routed = entry.model.split(':')[0] === 'orchestrator/auto'
    if (entry.type === 'model_preset' && entry.roles?.default)
      routed = entry.roles.default.split(':')[0] === 'orchestrator/auto'
    if (entry.type === 'custom' && entry.customType === state)
      phase = (entry.data as { phase?: Phase } | undefined)?.phase === 'execute' ? 'execute' : 'plan'
    if (entry.type === 'custom' && entry.customType === 'user_todo_edit') {
      phases = (entry.data as Snapshot).phases
      const retained = new Set(phases.flatMap(p => p.tasks.filter(t => t.status === 'completed').map(t => key(p.name, t.content))))
      for (const id of owners.keys()) if (!retained.has(id)) owners.delete(id)
    }
    if (entry.type !== 'message') continue
    const m = entry.message
    if (m.role !== 'toolResult' || m.toolName !== 'todo' || m.isError) continue
    const d = m.details as Snapshot | undefined
    if (!d?.phases || d.op === 'view') continue
    phases = d.phases
    if (d.op === 'init') owners.clear()
    for (const t of d.completedTasks ?? []) {
      const id = key(t.phase, t.content)
      if (routed) owners.set(id, phase)
      else owners.delete(id)
    }
  }
  return { phases, owners }
}

export function todoView(pi: ExtensionAPI, state: string, enabled: () => boolean) {
  let changed = false
  let overlay: AbortController | undefined
  let cancelTimer: (() => void) | undefined
  function reset() {
    changed = false
    cancelTimer?.()
    overlay?.abort()
    overlay = undefined
  }
  async function show(ctx: ExtensionContext, automatic = false, question = false) {
    if (overlay) return
    cancelTimer?.()
    changed = false
    const { phases, owners } = history(ctx, state)
    if (!phases.length) {
      if (!automatic) ctx.ui.notify(bi('当前分支暂无任务', 'No tasks on this branch.'), 'info')
      return
    }
    if (
      automatic &&
      (!phases.some((phase) => phase.tasks.some((task) => task.status === 'completed')) || question)
    )
      return
    const controller = overlay = new AbortController()
    try {
      await ctx.ui.custom<void>((ui, theme, _keybindings, done) => {
        const other = executorColor(theme)
        const title = theme.bold('TODO') + '   ' + theme.fg('accent', '● Planner') + '   ' + theme.fg(other, '● Executor')
        const rows: string[] = []
        for (const stage of phases) {
          const closed = stage.tasks.filter(t => t.status === 'completed' || t.status === 'abandoned').length
          rows.push(theme.bold(clean(stage.name)) + theme.fg('dim', `  ${closed}/${stage.tasks.length}`))
          stage.tasks.forEach((task, i) => {
            const complete = task.status === 'completed', dropped = task.status === 'abandoned'
            const owner = complete && owners.get(key(stage.name, task.content))
            const color = dropped ? 'error' : owner === 'execute' ? other : owner === 'plan' ? 'accent' : 'dim'
            const mark = complete ? 'success' : dropped ? 'error' : task.status === 'in_progress' ? 'accent' : 'dim'
            const text = clean(task.content)
            rows.push(theme.fg('dim', i + 1 === stage.tasks.length ? ' └─ ' : ' ├─ ') +
              theme.fg(mark, complete ? '☑ ' : '☐ ') + theme.fg(color, complete || dropped ? theme.strikethrough(text) : text))
          })
        }
        let offset = 0
        return {
          render() {
            const page = Math.max(1, ui.size().rows - 2)
            offset = Math.max(0, Math.min(offset, rows.length - page))
            return [
              title,
              ...rows.slice(offset, offset + page),
              theme.fg('dim', bi('↑↓/j/k 滚动 · q/Esc/Enter 关闭', '↑↓/j/k Scroll · q/Esc/Enter Close')),
            ]
          },
          handleInput(data) {
            const key = decodeKey(data)
            if (!key || key.kind === 'release') return
            if (key.id === 'q' || key.id === 'escape' || key.id === 'enter') return done()
            if (key.id === 'up' || key.id === 'k') offset--
            else if (key.id === 'down' || key.id === 'j') offset++
            else return
            ui.requestRender()
          },
        }
      }, { overlay: true, fullscreen: true, signal: controller.signal })
    } catch (error) {
      if (!controller.signal.aborted) throw error
    } finally {
      if (overlay === controller) overlay = undefined
    }
  }
  pi.on('tool_result', (event, ctx) => {
    if (!enabled() || ctx.agent.kind !== 'main' || ctx.mode !== 'tui' || event.toolName !== 'todo' || event.isError) return
    const d = event.details as Snapshot | undefined
    if (d?.phases && d.op !== 'view') changed = true
  })
  pi.on('agent_end', (event, ctx) => {
    if (!changed || ctx.agent.kind !== 'main' || event.willContinue || event.awaitingAsyncWork) return
    changed = false
    const reply = event.messages.findLast((message) => message.role === 'assistant')
    const content = reply?.content
    const text =
      typeof content === 'string'
        ? content
        : Array.isArray(content)
          ? content.map((part) => (part.type === 'text' ? part.text : '')).join('')
          : ''
    const question = /[?？]$/.test(text.trim().replace(/[\s*_~`]+$/g, ''))
    // Let the host finish settling. Never hold the agent open while the user reads.
    const timer = ctx.setTimeout(() => {
      cancelTimer = undefined
      if (!enabled() || !isOrchestrator(ctx.models.current()) || !ctx.isIdle() || ctx.hasPendingMessages() || ctx.ui.getEditorText()) return
      void show(ctx, true, question).catch(error => ctx.ui.notify(String(error), 'warning'))
    }, 100)
    cancelTimer = () => {
      ctx.clearTimer(timer)
      cancelTimer = undefined
    }
  })
  pi.on('agent_start', (_, ctx) => {
    if (ctx.agent.kind === 'main') {
      cancelTimer?.()
      overlay?.abort()
    }
  })
  return { reset, show }
}
