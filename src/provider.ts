import { isDeepStrictEqual } from 'node:util'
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

// Main sessions publish active routes by artifact root for helper permissions and isolation.
export interface RouteRecord {
  retired: Set<string>
  // A switch or clear can reuse both the route object and session ID.
  generation: number
  ctx: ExtensionContext
  phase: Phase
  planner?: ResolvedRole
  executor?: ResolvedRole
  active: boolean
  keys: string[]
}
export const orchestratorRoots = new Map<string, RouteRecord>()

function admit(route: RouteRecord | undefined, id: string | undefined) {
  if (!route) throw Error('Orchestrator: no active route for this session')
  if (typeof id === 'string') {
    if (route.retired.has(id)) throw Error('Orchestrator: request belongs to a retired session')
    // OMP also accepts custom routing IDs. Reject only known foreign owners.
    if (orchestratorRoots.size > 1 && !route.keys.includes(id)) {
      for (const other of orchestratorRoots.values()) {
        if (other.keys.includes(id)) throw Error('Orchestrator: request belongs to a different session')
      }
    }
  }
  if (!route.active || route.ctx.agent.kind !== 'main') throw Error('Orchestrator: inactive')
  if (!isOrchestrator(route.ctx.models.current()))
    throw Error('Orchestrator: select orchestrator/auto with /model')
  const planning = route.phase === 'plan'
  const role = planning ? route.planner : route.executor
  const roleKind: 'planner' | 'executor' = planning ? 'planner' : 'executor'
  if (!role) throw Error('Orchestrator: ' + roleKind + ' role unavailable. Run /orchestrator setup.')
  if (isVirtual(role.model)) throw Error('Orchestrator: refusing recursive virtual model route')
  return { route, role, roleKind } as const
}

function sharedThinking(left: Model, right: Model): Model['thinking'] {
  if (!left.reasoning || !right.reasoning || !left.thinking || !right.thinking) return
  if (isDeepStrictEqual(left.thinking, right.thinking)) return left.thinking
  const other = right.thinking.efforts
  const efforts = left.thinking.efforts.filter((level) => other.includes(level))
  // Only advertise selectable levels. The actual model handles its own wire mapping.
  if (efforts.length) return { mode: 'effort', efforts }
}

// Optional on OMP 19.8.11+, absent from the pinned SDK.
type CachePolicy = { sideTurnCache?: 'always' | 'turn-end' | 'never' }
export function sideTurnCache(model?: Model & CachePolicy) {
  // The virtual API hides the transport from OMP's built-in cache rule.
  return model?.sideTurnCache ?? (model?.api === 'antigravity-acp' ? 'turn-end' : undefined)
}

function sharedSideTurnCache(left?: Model, right?: Model) {
  const a = sideTurnCache(left), b = sideTurnCache(right)
  if (a === 'never' || b === 'never') return 'never'
  if (a === 'turn-end' || b === 'turn-end') return 'turn-end'
  return a ?? b
}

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
  const contextWindow = windows.length ? Math.min(...windows) : 200000
  const ceiling = Math.min(left?.maxContextWindow ?? left?.contextWindow ?? contextWindow,
    right?.maxContextWindow ?? right?.contextWindow ?? contextWindow)
  const entry = {
    id: 'auto',
    name: bi('Orchestrator · 自动', 'Orchestrator · auto'),
    input: inputs.length ? inputs : ['text'],
    imageCountBudget: left?.imageCountBudget && right?.imageCountBudget
      ? Math.min(left.imageCountBudget, right.imageCountBudget) : undefined,
    imageInputDecoder: left?.imageInputDecoder ?? right?.imageInputDecoder,
    snapcompactShape: isDeepStrictEqual(left?.snapcompactShape, right?.snapcompactShape)
      ? left?.snapcompactShape : undefined,
    tokenizer: left?.tokenizer === right?.tokenizer ? left?.tokenizer : undefined,
    supportsTools: left?.supportsTools === false || right?.supportsTools === false
      ? false : left?.supportsTools && right?.supportsTools,
    reasoning:
      left && right
        ? Boolean(left.reasoning && right.reasoning)
        : (left?.reasoning ?? right?.reasoning ?? true),
    thinking: left && right ? sharedThinking(left, right) : undefined,
    cost: left?.cost ?? right?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow,
    maxTokens: tokens.length ? Math.min(...tokens) : 32000,
    maxContextWindow: ceiling > contextWindow ? ceiling : undefined,
    promptCache: isDeepStrictEqual(left?.promptCache, right?.promptCache) ? left?.promptCache : undefined,
    sideTurnCache: sharedSideTurnCache(left, right),
  } satisfies ProviderModelConfig & Partial<Model> & CachePolicy
  return entry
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
          const { route, role, roleKind } = admit(owner(), options?.sessionId)
          const generation = route.generation
          const model = role.model
          const ctx = route.ctx
          // The phase decides which tools the backing model may even see.
          const phase = route.phase
          const visible = (tool: { name: string }) => allowedTool(phase, tool.name)
          const effectiveContext = {
            ...context,
            tools: context.tools?.filter(visible),
            inactiveTools: context.inactiveTools?.filter(visible),
          }
          const apiKey = await ctx.modelRegistry.getApiKey(model, ctx.sessionManager.getSessionId(), {
            signal: options?.signal,
          })
          if (!apiKey) throw Error('Orchestrator: ' + roleKind + ' authentication unavailable')
          // Authentication can finish after a handoff, session reset or role change.
          if (
            options?.signal?.aborted ||
            owner() !== route ||
            route.generation !== generation ||
            route.phase !== phase ||
            route[roleKind]?.selector !== role.selector ||
            !route.active ||
            !isOrchestrator(route.ctx.models.current())
          )
            throw Error('Orchestrator: request superseded while resolving authentication')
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
