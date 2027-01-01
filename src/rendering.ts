import type { AgentToolResult, ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent'
import { bi } from './preferences.js'
import { ENTER, EXIT, HANDOFF, textField } from './policy.js'
import { cut } from './transcript.js'

export const RECORD = 'omp-fusion-lite.orchestrator.record'

/** Runs a validated handoff for the main session's current phase. */
export type HandoffExecutor = (
  kind: string,
  toolCallId: string,
  params: unknown,
  ctx: ExtensionContext,
) => Promise<AgentToolResult<unknown>>
/** Transcript blocks this module rendered, so a language switch can ask the host to redraw them. */
export interface TranscriptMemory {
  ids: () => string[]
  clear: () => void
}

export function planEntryLabel() {
  return bi('进入计划模式 · Planner', 'Enter plan mode')
}
export function executeEntryLabel() {
  return bi('退出计划模式 · Executor', 'Exit plan mode')
}
function handoffLabel(kind: string) {
  return kind === EXIT ? executeEntryLabel() : planEntryLabel()
}
export function textContent(value: unknown) {
  if (typeof value === 'string') return value
  if (!Array.isArray(value)) return ''
  const parts: string[] = []
  for (const part of value) {
    if (!part || typeof part !== 'object') continue
    const text = Object.getOwnPropertyDescriptor(part, 'text')?.value
    if (typeof text === 'string') parts.push(text)
  }
  return parts.join('\n')
}
function errorText(result: unknown) {
  const fallback = bi('转换失败', 'Transition failed')
  if (!result || typeof result !== 'object') return fallback
  return textContent(Object.getOwnPropertyDescriptor(result, 'content')?.value).trim() || fallback
}
function wrapRows(lines: string[], width: number) {
  const max = Number.isFinite(width) && width > 0 ? Math.floor(width) : 80
  return lines.flatMap((line) => {
    if (!line) return ['']
    return line.split('\n').flatMap((segment) => {
      if (!segment) return ['']
      const output: string[] = []
      let rest = segment
      while (rest) {
        const piece = cut(rest, max)
        if (!piece) break
        output.push(piece)
        rest = rest.slice(piece.length)
      }
      return output.length ? output : ['']
    })
  })
}
export function extensionRows(expanded: boolean, lines: string[], bullet?: string) {
  // OMP adds its own bullet to presenter labels. Wrap custom headings before applying ANSI color.
  if (bullet) lines[0] = '• ' + lines[0]
  return {
    render(width: number) {
      const rows = wrapRows(lines, width)
      if (bullet) rows[0] = bullet + rows[0].slice(1)
      return rows
    },
    isTranscriptBlockCompact() {
      return !expanded
    },
  }
}

/**
 * Registers the two handoff tools, the planner-record renderer and the transcript presenter.
 * Handoffs are executed by the caller, which owns the phase state machine.
 */
export function registerHandoffTools(
  pi: ExtensionAPI,
  execute: HandoffExecutor,
  isActive: () => boolean,
): TranscriptMemory {
  type Handoff = { kind: string; field: 'plan' | 'report'; description: string; detail: string }
  const handoffs: Handoff[] = [
    {
      kind: EXIT,
      field: 'plan',
      description:
        'Planner-only handoff. Call ALONE with a concrete implementation plan to enable the Executor role ' +
        'for the next request.',
      detail:
        'Complete plan including decisions, implementation steps and how to verify the result. ' +
        'Include any required plan file contents.',
    },
    {
      kind: ENTER,
      field: 'report',
      description:
        'Executor-only handoff. Call ALONE with a concise report when blocked, needing a decision/review, ' +
        'or finished to return control to the Planner.',
      detail: 'Concise executor report for the Planner.',
    },
  ]
  for (const { kind, field, description, detail } of handoffs) {
    pi.registerTool({
      name: kind,
      label: handoffLabel(kind),
      description,
      parameters: {
        type: 'object',
        properties: { [field]: { type: 'string', description: detail } },
        required: [field],
        additionalProperties: false,
      } as Record<string, unknown>,
      defaultInactive: true,
      approval: 'read',
      renderCall(args, options, theme) {
        const lines = [handoffLabel(kind)]
        if (options.expanded) {
          const payload = textField(args, field).trim()
          if (payload) lines.push(...payload.split('\n'))
        }
        return extensionRows(options.expanded, lines, theme.fg('dim', '•'))
      },
      renderResult(result, options) {
        if (!result.isError) return
        return extensionRows(options.expanded, [errorText(result)])
      },
      async execute(toolCallId, params, _signal, _onUpdate, ctx) {
        return execute(kind, toolCallId, params, ctx)
      },
    })
  }

  pi.registerMessageRenderer(RECORD, (message, options, theme) => {
    const lines = [planEntryLabel()]
    if (options.expanded) {
      const content = textContent(message.content).trim()
      if (content) lines.push(...content.split('\n'))
    }
    return extensionRows(options.expanded, lines, theme.fg('dim', '•'))
  })

  // Remember rendered blocks so a language switch can ask the host to redraw them.
  const transcriptIds = new Set<string>()
  const remember = (id: string) => {
    transcriptIds.add(id)
    if (transcriptIds.size > 200) transcriptIds.delete(transcriptIds.values().next().value!)
  }
  pi.registerTranscriptPresenter((block) => {
    if (block.type === 'event' && block.event.type === 'todo_reminder' && isActive()) {
      const { todos, attempt, maxAttempts } = block.event
      const summary = bi(`剩余 ${todos.length} 项 · 提醒`, `${todos.length} open · reminder`)
      remember(block.id)
      return { compact: { label: `TODO · ${summary} ${attempt}/${maxAttempts} · /orchestrator todo`, rows: [] } }
    }
    if (block.type === 'message') {
      const message = block.message as { customType?: string }
      if (message.customType !== RECORD) return
      remember(block.id)
      return { compact: { label: planEntryLabel(), rows: [] } }
    }
    if (block.type !== 'toolCall' || !HANDOFF[block.toolName]) return
    remember(block.id)
    const label = handoffLabel(block.toolName)
    if (block.isError) return { compact: { label, rows: [[{ t: errorText(block.result), s: 'error' }]] } }
    return { compact: { label, rows: [] } }
  })
  return {
    ids: () => [...transcriptIds],
    clear: () => transcriptIds.clear(),
  }
}
