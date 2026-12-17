import type { ExtensionAPI, ExtensionContext, ProviderModelConfig } from '@oh-my-pi/pi-coding-agent'
import {
  createAssistantMessageEventStream,
  streamSimple,
  type Context,
  type Model,
  type SimpleStreamOptions,
} from '@oh-my-pi/pi-ai'
import { bi } from './preferences.js'
import { allowedTool } from './policy.js'
import type { ResolvedRole } from './roles.js'

export type Phase = 'plan' | 'execute'
export const ORCHESTRATOR_API = 'omp-fusion-lite-orchestrator'
export const isOrchestrator = (model: Model | undefined) =>
  model?.provider === 'orchestrator' && model.id === 'auto'
const VIRTUAL_BASE_URL = 'http://127.0.0.1:9/v1'
// A role must resolve to a real model even when both plugins are installed.
export const isVirtual = (model: Model | undefined) =>
  model?.id === 'auto' && (model.provider === 'fusion' || model.provider === 'orchestrator')
export const identityOf = (model: { provider: string; id: string }) => model.provider + '/' + model.id

// The main session of each artifact root owns one route. Child extension instances share the
// module and the host's custom API registry with their parent, so this table alone decides
// which session a provider call serves.
export interface RouteRecord {
  retired: Set<string>
  ctx: ExtensionContext
  phase: Phase
  planner?: ResolvedRole
  executor?: ResolvedRole
  active: boolean
  keys: string[]
}
export const orchestratorRoots = new Map<string, RouteRecord>()

export function modelEntry(planner?: ResolvedRole, executor?: ResolvedRole): ProviderModelConfig {
  const left = planner?.model,
    right = executor?.model
  const inputs =
    left?.input && right?.input
      ? left.input.filter((item) => right.input.includes(item))
      : (left?.input ?? right?.input ?? ['text'])
  const positive = (values: unknown[]) =>
    values.filter((value): value is number => typeof value === 'number' && value > 0)
  const windows = positive([left?.contextWindow, right?.contextWindow])
  const tokens = positive([left?.maxTokens, right?.maxTokens])
  const extended = positive([left?.maxContextWindow, right?.maxContextWindow])
  return {
    id: 'auto',
    name: bi('Orchestrator · 自动', 'Orchestrator · auto'),
    input: (inputs.length ? inputs : ['text']) as ('text' | 'image')[],
    reasoning:
      left && right
        ? Boolean(left.reasoning && right.reasoning)
        : (left?.reasoning ?? right?.reasoning ?? true),
    thinking: left?.thinking ?? right?.thinking,
    cost: left?.cost ?? right?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: windows.length ? Math.min(...windows) : 200000,
    maxTokens: tokens.length ? Math.min(...tokens) : 32000,
    maxContextWindow: extended.length ? Math.min(...extended) : undefined,
    ...(left?.promptCache || right?.promptCache
      ? { promptCache: left?.promptCache ?? right?.promptCache }
      : {}),
  }
}

/**
 * Installs the `orchestrator` provider for this extension instance. The owner callback is read
 * on every call because the owning route changes with sessions and phases; `undefined` means
 * this instance has no live route (never started, or shut down).
 */
export function registerRouteProvider(pi: ExtensionAPI, owner: () => RouteRecord | undefined) {
  let publishedKey: string | undefined
  return (planner?: ResolvedRole, executor?: ResolvedRole) => {
    const entry = modelEntry(planner, executor)
    const key = JSON.stringify(entry)
    if (key === publishedKey) return false
    if (publishedKey !== undefined) pi.unregisterProvider('orchestrator')
    publishedKey = key
    pi.registerProvider('orchestrator', {
      api: ORCHESTRATOR_API,
      baseUrl: VIRTUAL_BASE_URL,
      apiKey: 'orchestrator-local',
      models: [entry],
      streamSimple(_model, context: Context, options?: SimpleStreamOptions) {
        const out = createAssistantMessageEventStream()
        void (async () => {
          const route = owner()
          if (!route) throw Error('Orchestrator: no active route for this session')
          const id = options?.sessionId
          if (typeof id === 'string') {
            if (route.retired.has(id)) throw Error('Orchestrator: request belongs to a retired session')
            // OMP also accepts custom routing IDs. Reject only known foreign owners.
            if (orchestratorRoots.size > 1 && !route.keys.includes(id)) {
              for (const other of orchestratorRoots.values()) {
                if (other.keys.includes(id))
                  throw Error('Orchestrator: request belongs to a different session')
              }
            }
          }
          if (!route.active || route.ctx.agent.kind !== 'main') throw Error('Orchestrator: inactive')
          if (!isOrchestrator(route.ctx.models.current()))
            throw Error('Orchestrator: select orchestrator/auto with /model')
          const planning = route.phase === 'plan'
          const role = planning ? route.planner : route.executor
          const roleKind = planning ? 'planner' : 'executor'
          if (!role) throw Error('Orchestrator: ' + roleKind + ' role unavailable. Run /orchestrator setup.')
          const model = role.model
          if (isVirtual(model)) throw Error('Orchestrator: refusing recursive virtual model route')
          const ctx = route.ctx
          // The phase decides which tools the backing model may even see.
          const visible = (tool: { name: string }) => allowedTool(route.phase, tool.name)
          const effectiveContext = {
            ...context,
            tools: context.tools?.filter(visible),
            inactiveTools: context.inactiveTools?.filter(visible),
          }
          const apiKey = await ctx.modelRegistry.getApiKey(model, ctx.sessionManager.getSessionId(), {
            signal: options?.signal,
          })
          if (!apiKey) throw Error('Orchestrator: ' + roleKind + ' authentication unavailable')
          const { effort } = role
          const inner = streamSimple(model, effectiveContext, {
            ...(options ?? {}),
            ...(effort && effort !== 'auto' && effort !== 'inherit'
              ? { reasoning: effort === 'off' ? undefined : effort, disableReasoning: effort === 'off' }
              : {}),
            model,
            apiKey,
          } as SimpleStreamOptions)
          for await (const event of inner) out.push(event)
          out.end()
        })().catch((error) => out.fail(error))
        return out
      },
    })
    return true
  }
}
