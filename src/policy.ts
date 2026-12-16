import { bi } from './preferences.js'
import type { Phase } from './provider.js'

export const EXIT = 'exit_plan_mode'
export const ENTER = 'enter_plan_mode'
export const HANDOFF: Record<string, true> = { [EXIT]: true, [ENTER]: true }
export const INSPECTION: Record<string, true> = {
  read: true,
  grep: true,
  glob: true,
  find: true,
  ast_grep: true,
  web_search: true,
}
// Read-only helpers the Planner may delegate to. Each one inherits the Planner's restrictions.
export const HELPERS: Record<string, true> = { scout: true, reviewer: true, 'security-reviewer': true }
export const MAX_EXECUTOR_RESPONSES = 30
export const PHASE_MARKER = '[Orchestrator]'

/** Keep the model's tool list aligned with the active phase and its handoff direction. */
export function allowedTool(phase: Phase, name: string) {
  // Main-session controls stay separate from helper inspection permissions.
  if (name === 'todo' || name === 'goal' || name === 'ask' || name === 'wait') return true
  if (name === 'task') return phase === 'plan'
  return phase === 'plan' ? Object.hasOwn(INSPECTION, name) || name === EXIT : name !== EXIT
}

/** Own data properties only: never follow a prototype getter or an inherited field. */
export function textField(value: unknown, field: string) {
  if (!value || typeof value !== 'object') return ''
  const raw = Object.getOwnPropertyDescriptor(value, field)?.value
  return typeof raw === 'string' ? raw : ''
}

/** A task call qualifies only when every item targets a read-only helper with no custom tools. */
export function helperTask(input: unknown) {
  if (!input || typeof input !== 'object' || 'tools' in input) return false
  if (!('tasks' in input)) return Object.hasOwn(HELPERS, textField(input, 'agent'))
  return (
    Array.isArray(input.tasks) &&
    input.tasks.length > 0 &&
    input.tasks.every((item) => Object.hasOwn(HELPERS, textField(item, 'agent')) && !('tools' in item))
  )
}

export function deniedDispatch() {
  return {
    block: true,
    reason: bi(
      '仅规划者可通过 task 派发只读助手 scout、reviewer、security-reviewer',
      'Only the Planner may use task with scout, reviewer or security-reviewer, without custom tools.',
    ),
  }
}

/** Whether a tool call would write to an agent inbox, i.e. wake another agent. */
export function wakesAgent(name: string, input: unknown) {
  return name === 'write' && /^agent:\/\//i.test(textField(input, 'path').trimStart())
}

/** Whether this agent is one of the Planner's read-only helpers for the route owning `root`. */
export function isHelper(
  agent: { kind: string; name: string },
  routes: { has(root: string): boolean },
  root: string,
) {
  return agent.kind === 'sub' && Object.hasOwn(HELPERS, agent.name) && routes.has(root)
}

/**
 * Tool policy for a child session. Handoff tools belong to the main session only. A Planner
 * helper may just inspect, search and report back; any other child is left to its own host.
 */
export function childToolDenial(name: string, input: unknown, helper: boolean) {
  if (Object.hasOwn(HANDOFF, name))
    return {
      block: true,
      reason: bi('编排器交接工具仅在主会话可用', 'Orchestrator handoff tools are unavailable here.'),
    }
  if (helper && (name === 'task' || wakesAgent(name, input))) return deniedDispatch()
  if (helper && !Object.hasOwn(INSPECTION, name) && name !== 'yield')
    return {
      block: true,
      reason: bi('规划助手仅可读取、搜索和汇报', 'Planner helpers may only inspect and yield.'),
    }
  return undefined
}

/**
 * Spawn policy for a child session. A Planner helper may not delegate at all; any other
 * child is left to its own host.
 */
export function childSpawnDenial(helper: boolean) {
  return helper ? deniedDispatch() : undefined
}

/**
 * Spawn policy for the main session. Only an active Planner may start read-only helpers
 * through the task tool.
 */
export function spawnDenial(
  event: { agent: string; invocationKind?: string },
  active: boolean,
  phase: Phase,
) {
  if (!active || phase !== 'plan' || event.invocationKind !== 'task' || !Object.hasOwn(HELPERS, event.agent))
    return deniedDispatch()
  return undefined
}

/** The non-empty `plan` (exit) or `report` (enter) payload of a handoff call, if present. */
export function rolePayload(kind: string, input: unknown) {
  const field = kind === EXIT ? 'plan' : 'report'
  const value = (input as Record<string, unknown> | undefined)?.[field]
  if (typeof value !== 'string') return
  const text = value.trim()
  return text ? text : undefined
}

/** A finished assistant reply that produced a usable answer rather than an error or abort. */
export function completedAssistant(message: unknown) {
  const value = message as { role?: string; stopReason?: string } | undefined
  return value?.role === 'assistant' && value.stopReason !== 'error' && value.stopReason !== 'aborted'
}

export function hasToolCall(message: unknown) {
  if (!message || typeof message !== 'object' || !('content' in message)) return false
  const { content } = message
  if (!Array.isArray(content)) return false
  return content.some(
    (block) => block !== null && typeof block === 'object' && 'type' in block && block.type === 'toolCall',
  )
}
