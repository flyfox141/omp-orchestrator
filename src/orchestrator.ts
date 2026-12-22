import { isDeepStrictEqual } from 'node:util'
import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent'
import { settings } from '@oh-my-pi/pi-coding-agent'
import { bi, load, save } from './preferences.js'
import { orchestratorCompletions, orchestratorHelp, visibility } from './menu.js'
import {
  allowedTool,
  childSpawnDenial,
  childToolDenial,
  completedAssistant,
  deniedDispatch,
  ENTER,
  EXIT,
  HANDOFF,
  hasToolCall,
  helperTask,
  isHelper,
  MAX_EXECUTOR_RESPONSES,
  PHASE_MARKER,
  rolePayload,
  spawnDenial,
  wakesAgent,
} from './policy.js'
import {
  identityOf,
  isOrchestrator,
  isVirtual,
  orchestratorRoots,
  registerRouteProvider,
  type Phase,
  type RouteRecord,
} from './provider.js'
import { orchestratorGuidance, phasePrompt } from './prompts.js'
import { RECORD, registerHandoffTools, type TranscriptMemory } from './rendering.js'
import {
  readOrchestratorRoles,
  resolveRole,
  writeOrchestratorRoles,
  type OrchestratorPair,
  type ResolvedRole,
} from './roles.js'
import { routeKeys, sessionRoot } from './session.js'
import { animationInterval, renderStatus } from './status.js'
import { orchestratorUsage } from './usage.js'
import { CacheObservation } from './cache.js'
import { todoView } from './todo.js'

// Entry types keep their historical names so sessions written by omp-fusion-lite restore unchanged.
const STATE = 'omp-fusion-lite.orchestrator.state'
const UI = 'omp-fusion-lite.orchestrator.ui'
const aliasSpec = /^(?:@|pi\/|\*)/
interface SavedState {
  phase: Phase
  count: number
  review?: boolean
}
interface Allowance {
  kind: string
  version: number
  key: string
}
interface Preferences {
  statusBar: boolean
  todoAuto?: boolean
}

// The model picker needs the pair even while another mode owns the conversation.
// Keep metadata separate from active routes, which also grant helper permissions.
type RegisteredPair = Pick<RouteRecord, 'planner' | 'executor'> & { route?: RouteRecord }
const registeredPairs = new Map<string, RegisteredPair>()

export function registerOrchestrator(pi: ExtensionAPI): void {
  load()
  let specs: OrchestratorPair = {}
  let planner: ResolvedRole | undefined, executor: ResolvedRole | undefined
  let active = false
  let phase: Phase = 'plan'
  let count = 0
  let review = false
  let version = 0
  let pickVersion = 0
  let missingNotified = false
  let rolesResolved = false
  let roleRevision: unknown
  let ownedTool: string | undefined
  let watch: ReturnType<ExtensionContext['setInterval']> | undefined
  let latestCtx: ExtensionContext | undefined
  let footerTimer: ReturnType<ExtensionContext['setInterval']> | undefined
  let footerCtx: ExtensionContext | undefined
  let footerText: string | undefined
  let footerCadence: number | undefined
  let footerRevision: number | undefined
  let runningSince: number | undefined
  let countedTurn = false
  // A handoff tool may switch the live route before its author's message ends.
  let turnPhase: Phase | undefined
  let ui: Preferences = { statusBar: true }
  const todos = todoView(pi, STATE, () => active && ui.todoAuto === true)
  const allowances = new Map<string, Allowance>()
  const cancelled = new Set<string>()
  const batches = new Map<string, { size: number; handoff: boolean }>()
  const transcript: TranscriptMemory = registerHandoffTools(pi, executeHandoff)
  const retired = new Set<string>()
  let ownedKeys: string[] = []
  function cancelPending() {
    for (const id of allowances.keys()) {
      cancelled.add(id)
      if (cancelled.size > 200) cancelled.delete(cancelled.values().next().value!)
    }
    allowances.clear()
  }

  let root: string | undefined
  const pair: RegisteredPair = {}
  let owner = pair
  let pairRoot: string | undefined
  function forgetPair() {
    if (pairRoot && registeredPairs.get(pairRoot) === pair) registeredPairs.delete(pairRoot)
    pairRoot = undefined
  }
  let readOnlyChild = false
  function detachRoute() {
    if (root && orchestratorRoots.get(root) === pair.route) orchestratorRoots.delete(root)
    root = undefined
    pair.route = undefined
  }
  function publishRoute(ctx: ExtensionContext) {
    if (!active) {
      detachRoute()
      return
    }
    const nextRoot = sessionRoot(ctx)
    if (root !== nextRoot) detachRoute()
    root = nextRoot
    const keys = routeKeys(ctx)
    for (const key of ownedKeys) if (!keys.includes(key)) retired.add(key)
    for (const key of keys) retired.delete(key)
    ownedKeys = keys
    if (!pair.route) {
      pair.route = { ctx, phase, planner, executor, active: true, keys, retired, generation: version }
      orchestratorRoots.set(root, pair.route)
    } else Object.assign(pair.route, { ctx, phase, planner, executor, keys, generation: version })
  }

  // A Scout's provider can outlive the Scout. Follow its parent across Plan approval,
  // which changes the artifact root even when the model pair stays the same.
  const publishModel = registerRouteProvider(pi, () => owner.route)
  const capabilities = [
    'contextWindow', 'maxTokens', 'maxContextWindow', 'input', 'imageCountBudget', 'imageInputDecoder',
    'snapcompactShape', 'tokenizer', 'supportsTools', 'reasoning', 'thinking', 'promptCache', 'cost',
  ] as const
  function refreshSelection(ctx: ExtensionContext) {
    if (!active) return
    const target = ctx.models.list().find(isOrchestrator)
    const current = ctx.models.current()
    if (
      target &&
      current &&
      isOrchestrator(current) &&
      capabilities.some((key) => !isDeepStrictEqual(current[key], target[key]))
    )
      void pi.setModel(target).catch(() => ctx.ui.notify('/model orchestrator/auto', 'warning'))
  }

  function appendState() {
    const data: SavedState = review ? { phase, count, review: true } : { phase, count }
    pi.appendEntry(STATE, data)
  }
  async function applyOwnedTools(ctx: ExtensionContext) {
    const current = pi.getActiveTools()
    const wanted = active
      ? phase === 'plan' || count >= MAX_EXECUTOR_RESPONSES
        ? EXIT
        : ENTER
      : undefined
    const others = current.filter((name) => HANDOFF[name] && name !== wanted)
    const hasWanted = wanted === undefined || current.includes(wanted)
    if (hasWanted && others.length === 0) {
      ownedTool = wanted
      return
    }
    const next = current.filter((name) => !HANDOFF[name])
    if (wanted) next.push(wanted)
    try {
      await pi.setActiveTools(next)
      ownedTool = wanted
    } catch {
      ctx.ui.notify(
        bi('无法更新编排器工具权限', 'Could not update Orchestrator tool availability.'),
        'warning',
      )
    }
  }
  function stopFooterTimer() {
    if (footerTimer !== undefined && footerCtx) footerCtx.clearTimer(footerTimer)
    footerTimer = undefined
  }
  function clearFooter() {
    stopFooterTimer()
    if (footerText !== undefined && footerCtx) footerCtx.ui.setStatus('orchestrator', undefined)
    footerText = undefined
    footerCtx = undefined
  }
  function refreshFooter(ctx: ExtensionContext) {
    if (ctx.agent.kind !== 'main' || ctx.mode !== 'tui') return
    if (!active || !ui.statusBar) {
      clearFooter()
      return
    }
    footerCtx = ctx
    if (footerCadence === undefined || footerRevision !== settings.revision) {
      footerRevision = settings.revision
      const next = animationInterval()
      if (footerTimer !== undefined && footerCadence !== next) stopFooterTimer()
      footerCadence = next
    }
    const now = Date.now()
    const tick = footerCadence ? Math.floor(now / footerCadence) : 0
    const frames = ctx.ui.theme.symbols.activityFrames
    const spinner = frames[tick % frames.length]
    const phaseLabel =
      phase === 'plan'
        ? bi('规划', 'planner')
        : bi('执行 ', 'executor ') + count + '/' + MAX_EXECUTOR_RESPONSES
    const text =
      renderStatus({
        models: {
          planner: planner?.id ?? specs.planner ?? bi('未配置', 'unset'),
          executor: executor?.id ?? specs.executor ?? bi('未配置', 'unset'),
        },
        roles: {
          planner: { running: phase === 'plan' && runningSince !== undefined, since: runningSince },
          executor: {
            running: phase === 'execute' && runningSince !== undefined,
            since: runningSince,
          },
        },
        spinner,
        now,
      }, ctx.ui.theme) +
      ' · ' +
      phaseLabel
    if (text !== footerText) ctx.ui.setStatus('orchestrator', text)
    footerText = text
    if (runningSince !== undefined) {
      footerTimer ??= ctx.setInterval(() => refreshFooter(ctx), footerCadence || 200)
    } else stopFooterTimer()
  }

  function sync(ctx: ExtensionContext, updateTools = true, persistReset = true, refreshRoles = true) {
    if (ctx.agent.kind !== 'main') {
      if (pair.route) detachRoute()
      active = false
      return
    }
    latestCtx = ctx
    const enabled = isOrchestrator(ctx.models.current())
    const nextSpecs = readOrchestratorRoles()
    const revision = settings.revision
    if (
      refreshRoles ||
      !rolesResolved ||
      revision !== roleRevision ||
      nextSpecs.planner !== specs.planner ||
      nextSpecs.executor !== specs.executor
    ) {
      specs = nextSpecs
      planner = resolveRole(ctx, specs.planner)
      executor = resolveRole(ctx, specs.executor)
      const key = sessionRoot(ctx)
      if (pairRoot !== key) forgetPair()
      pairRoot = key
      pair.planner = planner
      pair.executor = executor
      registeredPairs.set(key, pair)
      rolesResolved = true
      roleRevision = revision
    }
    if (!enabled) {
      if (active) {
        cancelPending()
        pickVersion++
        active = false
        todos.reset()
        phase = 'plan'
        count = 0
        review = false
        runningSince = undefined
        countedTurn = false
        missingNotified = false
        if (persistReset) appendState()
        void applyOwnedTools(ctx)
        detachRoute()
        clearFooter()
      } else if (ownedTool !== undefined) void applyOwnedTools(ctx)
      if (refreshRoles) publishModel(planner, executor)
      return
    }
    if (!active) active = true
    const missing = !planner || !executor
    if (missing && !missingNotified) {
      missingNotified = true
      ctx.ui.notify(
        bi(
          '请用 /orchestrator setup 设置规划与执行模型',
          'Choose planner and executor models with /orchestrator setup.',
        ),
        'warning',
      )
    } else if (!missing) missingNotified = false
    publishRoute(ctx)
    const changedMetadata = publishModel(planner, executor)
    if (refreshRoles || changedMetadata) refreshSelection(ctx)
    if (updateTools) void applyOwnedTools(ctx)
    refreshFooter(ctx)
  }

  function resetForNewRequest() {
    const changed = phase !== 'plan' || count !== 0 || review
    phase = 'plan'
    count = 0
    review = false
    runningSince = undefined
    countedTurn = false
    if (changed) appendState()
  }

  function pendingEnter(ctx: ExtensionContext) {
    const key = sessionRoot(ctx)
    for (const pending of allowances.values())
      if (pending.kind === ENTER && pending.version === version && pending.key === key) return true
    return false
  }
  function beginReview(ctx: ExtensionContext) {
    phase = 'plan'
    count = 0
    review = true
    appendState()
    publishRoute(ctx)
    void applyOwnedTools(ctx)
    refreshFooter(ctx)
  }
  // A response with tool calls keeps its tools running under the Executor phase; the switch
  // waits for the next request, so an interrupt or a new user message can cancel it. It is
  // notified instead of injected so the Planner is not asked for another turn.
  function reviewIfDue(ctx: ExtensionContext) {
    if (!active || phase !== 'execute' || count < MAX_EXECUTOR_RESPONSES) return
    if (!isOrchestrator(ctx.models.current())) return
    beginReview(ctx)
    ctx.ui.notify(
      bi(
        '自动审查：执行器已完成 30 次响应，控制权返回规划者。',
        'Automatic review: executor completed 30 responses; control returned to planner.',
      ),
      'info',
    )
  }
  function completeExecutorResponse(ctx: ExtensionContext, hasToolCalls: boolean) {
    if (!active || phase !== 'execute' || pendingEnter(ctx)) return
    count++
    if (count >= MAX_EXECUTOR_RESPONSES && !hasToolCalls) {
      beginReview(ctx)
      pi.sendMessage(
        {
          customType: RECORD,
          content: bi(
            '自动审查：执行器已完成 30 次响应，控制权返回规划者。',
            'Automatic review: executor completed 30 responses; control returned to planner.',
          ),
          display: true,
          excludeFromContext: false,
          details: { phase: 'plan', review: true },
        },
        { triggerTurn: true, deliverAs: 'nextTurn' },
      )
      return
    }
    appendState()
    if (count >= MAX_EXECUTOR_RESPONSES) void applyOwnedTools(ctx)
    refreshFooter(ctx)
  }

  // Check the destination first at both authorization and execution. Roles can change between them.
  function unavailableRole(kind: string) {
    const missingPlanner = !planner || isVirtual(planner.model)
    const missingExecutor = !executor || isVirtual(executor.model)
    if (missingPlanner && missingExecutor) return kind === EXIT ? 'executor' : 'planner'
    if (missingPlanner) return 'planner'
    if (missingExecutor) return 'executor'
  }

  async function executeHandoff(kind: string, toolCallId: string, params: unknown, ctx: ExtensionContext) {
    const payload = rolePayload(kind, params)
    if (!payload) throw Error(kind + ' requires a non-empty ' + (kind === EXIT ? 'plan' : 'report') + '.')
    if (ctx.agent.kind !== 'main') throw Error('Orchestrator handoff is only available in the main session.')
    if (cancelled.delete(toolCallId))
      throw Error('Orchestrator: handoff cancelled by a session or batch transition.')
    sync(ctx, false)
    if (!active || !isOrchestrator(ctx.models.current())) throw Error('Orchestrator: not active')
    const key = sessionRoot(ctx)
    const allowance = allowances.get(toolCallId)
    if (allowance) {
      allowances.delete(toolCallId)
      if (allowance.kind !== kind || allowance.version !== version || allowance.key !== key)
        throw Error('Orchestrator: handoff cancelled by a session transition.')
    } else if (kind === EXIT ? phase !== 'plan' : phase !== 'execute') {
      throw Error(
        kind === EXIT
          ? 'Orchestrator: exit_plan_mode is only valid in planning.'
          : 'Orchestrator: enter_plan_mode is only valid during execution.',
      )
    }
    const missing = unavailableRole(kind)
    if (missing) throw Error(`Orchestrator: ${missing} role unavailable. Run /orchestrator setup.`)

    const executing = kind === EXIT
    phase = executing ? 'execute' : 'plan'
    count = 0
    review = false
    appendState()
    publishRoute(ctx)
    await applyOwnedTools(ctx)
    refreshFooter(ctx)

    const text = executing
      ? 'Plan accepted. Execution mode is active for the next request. Implement the plan; ' +
        'call enter_plan_mode with a concise report when done, blocked, or ready for review.'
      : 'Control returned to the Planner for the next request. The report has been recorded.'
    return {
      content: [{ type: 'text' as const, text }],
      details: executing ? { phase: 'execute', plan: payload } : { phase: 'plan', report: payload },
    }
  }

  pi.on('assistant_message', ({ message }, ctx) => {
    if (ctx.agent.kind !== 'main') return
    cancelPending()
    batches.clear()
    const calls = message.content.flatMap((block) =>
      block.type === 'toolCall' ? [{ id: block.id, name: block.name }] : [],
    )
    const handoff = calls.some((call) => HANDOFF[call.name])
    for (const call of calls) batches.set(call.id, { size: calls.length, handoff })
  })

  pi.on('before_subagent_spawn', (event, ctx) => {
    if (ctx.agent.kind !== 'main') return childSpawnDenial(readOnlyChild)
    if (!isOrchestrator(ctx.models.current())) return
    return spawnDenial(event, active, phase)
  })

  pi.on('tool_call', (event, ctx) => {
    const name = event.toolName
    if (ctx.agent.kind !== 'main') return childToolDenial(name, event.input, readOnlyChild)
    sync(ctx, false, true, false)
    if (!active || !isOrchestrator(ctx.models.current())) {
      if (HANDOFF[name])
        return {
          block: true,
          reason: bi(
            '请选择 orchestrator/auto 后使用编排器交接工具',
            'Select orchestrator/auto before using Orchestrator handoff tools.',
          ),
        }
      return
    }
    const batch = batches.get(event.toolCallId)
    if (batch && batch.size > 1 && (batch.handoff || HANDOFF[name]))
      return {
        block: true,
        reason: bi(
          '交接工具必须单独调用；混合工具批次已拒绝',
          'Handoff tools must be called alone; mixed tool batches are blocked.',
        ),
      }
    if (HANDOFF[name]) {
      if (name === EXIT && phase !== 'plan')
        return {
          block: true,
          reason: bi('exit_plan_mode 只能在规划阶段调用', 'exit_plan_mode is only valid in planning.'),
        }
      if (name === ENTER && phase !== 'execute')
        return {
          block: true,
          reason: bi('enter_plan_mode 只能在执行阶段调用', 'enter_plan_mode is only valid during execution.'),
        }
      const payload = rolePayload(name, event.input)
      if (!payload)
        return {
          block: true,
          reason: bi(
            name + ' 需要非空的 ' + (name === EXIT ? 'plan' : 'report'),
            name + ' requires a non-empty ' + (name === EXIT ? 'plan' : 'report') + '.',
          ),
        }
      const missing = unavailableRole(name)
      if (missing)
        return {
          block: true,
          reason:
            missing === 'executor'
              ? bi(
                  '执行模型不可用，请用 /orchestrator setup 设置',
                  'Executor role unavailable. Run /orchestrator setup.',
                )
              : bi(
                  '规划模型不可用，请用 /orchestrator setup 设置',
                  'Planner role unavailable. Run /orchestrator setup.',
                ),
        }
      const key = sessionRoot(ctx)
      if (allowances.has(event.toolCallId))
        return {
          block: true,
          reason: bi('重复交接调用已拒绝', 'Duplicate handoff call blocked.'),
        }
      for (const pending of allowances.values())
        if (pending.version === version && pending.key === key)
          return {
            block: true,
            reason: bi('已有交接调用待执行', 'Another handoff transition is already pending.'),
          }
      allowances.set(event.toolCallId, { kind: name, version, key })
      return
    }
    if (name === 'task' && (phase !== 'plan' || !helperTask(event.input))) return deniedDispatch()
    if (phase === 'execute' && wakesAgent(name, event.input)) return deniedDispatch()
    if (phase === 'execute' && name === 'goal' && event.input.op === 'complete')
      return {
        block: true,
        reason: bi(
          '请用 enter_plan_mode 交回验证结果，由 Planner 验收并完成目标。',
          'Return evidence via enter_plan_mode for the Planner to review and complete the goal.',
        ),
      }
    if (!allowedTool(phase, name))
      return {
        block: true,
        reason: bi(
          '规划者只读，可读取、搜索或派发只读助手；请生成计划并调用 exit_plan_mode',
          'Planner is read-only. Inspect or delegate read-only work, then call exit_plan_mode.',
        ),
      }
    return
  })

  pi.on('before_agent_start', (event, ctx) => {
    if (ctx.agent.kind !== 'main') return
    sync(ctx, false)
    if (!active || event.reason === 'revive') return
    cancelPending()
    resetForNewRequest()
    publishRoute(ctx)
    refreshFooter(ctx)
    const base = Array.isArray(event.systemPrompt) ? event.systemPrompt : []
    return applyOwnedTools(ctx).then(() => ({ systemPrompt: [...base, orchestratorGuidance()] }))
  })

  // Track actual requests, not menu selections. Goal resume can skip before_agent_start.
  let lastRequestOrchestrated = false
  pi.on('context', (event, ctx) => {
    if (ctx.agent.kind !== 'main') return
    reviewIfDue(ctx)
    const roleSpec = phase === 'plan' ? specs.planner : specs.executor
    sync(ctx, false, true, isOrchestrator(ctx.models.current()) && aliasSpec.test(roleSpec ?? ''))
    const exiting = lastRequestOrchestrated && !active && !isVirtual(ctx.models.current())
    lastRequestOrchestrated = active
    if (!active && !exiting) return
    const messages = event.messages.filter((message) => {
      if (
        message.role === 'developer' &&
        typeof message.content === 'string' &&
        message.content.startsWith(PHASE_MARKER)
      )
        return false
      if (message.role === 'custom' && 'customType' in message && message.customType === RECORD) return false
      return true
    })
    messages.push({
      role: 'developer',
      content: active
        ? phasePrompt(phase, count, review)
        : 'Orchestrator mode has ended. Continue the current task directly using the available tools. ' +
          'Prior Planner and Executor instructions no longer apply. Do not call exit_plan_mode or enter_plan_mode.',
      attribution: 'agent',
      synthetic: true,
      timestamp: Date.now(),
    })
    return { messages }
  })

  pi.on('message_end', ({ message }, ctx) => {
    if (ctx.agent.kind !== 'main') return
    sync(ctx, false, true, false)
    if (!active) return
    if (message.role !== 'assistant') return
    countedTurn = true
    if (!completedAssistant(message) || turnPhase === 'plan' || phase !== 'execute') return
    completeExecutorResponse(ctx, hasToolCall(message))
  })

  pi.on('turn_start', (_, ctx) => {
    if (ctx.agent.kind !== 'main') return
    sync(ctx, true, true, false)
    countedTurn = false
    turnPhase = active ? phase : undefined
    if (!active) return
    runningSince = Date.now()
    refreshFooter(ctx)
  })

  pi.on('turn_end', ({ message }, ctx) => {
    if (ctx.agent.kind !== 'main') return
    sync(ctx, false, true, false)
    if (!active) return
    if (!countedTurn && completedAssistant(message) && turnPhase !== 'plan' && phase === 'execute')
      completeExecutorResponse(ctx, hasToolCall(message))
    turnPhase = undefined
    countedTurn = false
    runningSince = undefined
    refreshFooter(ctx)
  })

  function restore(event: { type: string }, ctx: ExtensionContext) {
    if (ctx.agent.kind !== 'main') {
      const childRoot = sessionRoot(ctx)
      const parent = registeredPairs.get(childRoot)
      owner = parent ?? pair
      if (parent) publishModel(parent.planner, parent.executor)
      readOnlyChild ||= isHelper(ctx.agent, orchestratorRoots, childRoot)
      return
    }
    lastRequestOrchestrated = false
    owner = pair
    version++
    pickVersion++
    cancelPending()
    batches.clear()
    runningSince = undefined
    countedTurn = false
    todos.reset()
    let savedUi: Preferences | undefined
    let savedState: SavedState | undefined
    for (const entry of ctx.sessionManager.getBranch()) {
      // A native /clear keeps the journal and marks the reset: phase state recorded before the
      // boundary describes a conversation that no longer exists. UI preferences are durable.
      if (entry.type === 'reset_boundary') savedState = undefined
      if (entry.type !== 'custom') continue
      if (entry.customType === UI) {
        const data = entry.data as Partial<Preferences> | undefined
        savedUi = { statusBar: data?.statusBar !== false, todoAuto: data?.todoAuto }
      }
      if (entry.customType === STATE) {
        const data = entry.data as { phase?: unknown; count?: unknown; review?: unknown } | undefined
        if (
          data &&
          (data.phase === 'plan' || data.phase === 'execute') &&
          typeof data.count === 'number' &&
          Number.isFinite(data.count) &&
          data.count >= 0
        )
          savedState = {
            phase: data.phase,
            count: Math.floor(data.count),
            review: data.review === true,
          }
      }
    }
    ui = savedUi ?? { statusBar: true }
    if (isOrchestrator(ctx.models.current()) && savedState) {
      phase = savedState.phase
      count = savedState.count
      review = savedState.review === true
    } else {
      phase = 'plan'
      count = 0
      review = false
    }
    const nextKeys = routeKeys(ctx)
    for (const key of ownedKeys) if (!nextKeys.includes(key)) retired.add(key)
    sync(ctx, true, false)
    if (ctx.mode === 'tui' && event.type === 'session_start')
      watch ??= ctx.setInterval(() => {
        if (latestCtx) sync(latestCtx, true, true, false)
      }, 400)
  }
  pi.on('session_start', restore)
  pi.on('session_switch', restore)
  pi.on('session_branch', restore)
  pi.on('session_tree', restore)
  pi.on('session_clear', (_, ctx) => {
    if (ctx.agent.kind !== 'main') return
    todos.reset()
    lastRequestOrchestrated = false
    version++
    pickVersion++
    cancelPending()
    batches.clear()
    phase = 'plan'
    count = 0
    review = false
    runningSince = undefined
    countedTurn = false
    sync(ctx, true)
  })
  pi.on('session_shutdown', (_, ctx) => {
    todos.reset()
    version++
    pickVersion++
    cancelPending()
    batches.clear()
    transcript.clear()
    runningSince = undefined
    countedTurn = false
    active = false
    if (watch !== undefined) ctx.clearTimer(watch)
    watch = undefined
    latestCtx = undefined
    forgetPair()
    clearFooter()
    if (ownedTool !== undefined) void applyOwnedTools(ctx)
    for (const key of ownedKeys) retired.add(key)
    ownedKeys = []
    detachRoute()
  })

  async function updateRoles(ctx: ExtensionContext, pair: OrchestratorPair) {
    try {
      await writeOrchestratorRoles(pair)
      sync(ctx, true)
      return true
    } catch {
      ctx.ui.notify(
        bi('无法保存 OMP 角色，请检查 config.yml', 'Could not save OMP roles. Check config.yml.'),
        'error',
      )
      return false
    }
  }
  function roleSelector(ctx: ExtensionContext, spec: string | undefined, choice: string) {
    const resolved = resolveRole(ctx, spec)
    return resolved?.id === choice ? resolved.selector : choice
  }
  function modelChoices(ctx: ExtensionContext) {
    const models = ctx.models.list().filter((model) => !isVirtual(model))
    return models
      .map((model) => ({ label: identityOf(model), description: model.name ?? '' }))
      .sort((a, b) => a.label.localeCompare(b.label))
  }
  function shortModel(spec?: string) {
    return spec?.split(':')[0]?.split('/').at(-1) ?? 'off'
  }

  function cacheSummary(ctx: ExtensionContext) {
    const plan = new CacheObservation(), execute = new CacheObservation()
    let routed = true
    let executing = false
    const handoffs = { exit: 0, enter: 0, review: 0 }
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type === 'model_change' && (!entry.role || entry.role === 'default'))
        routed = entry.model.split(':')[0] === 'orchestrator/auto'
      if (entry.type === 'model_preset' && entry.roles?.default)
        routed = entry.roles.default.split(':')[0] === 'orchestrator/auto'
      if (entry.type === 'reset_boundary') {
        executing = false
        handoffs.exit = handoffs.enter = handoffs.review = 0
      }
      if (entry.type === 'custom' && entry.customType === STATE) {
        const data = entry.data as SavedState | undefined
        executing = data?.phase === 'execute'
        if (routed && data?.review === true) handoffs.review++
      }
      if (entry.type === 'message') {
        const message = entry.message
        if (routed && message.role === 'toolResult' && !message.isError) {
          if (message.toolName === EXIT) handoffs.exit++
          else if (message.toolName === ENTER) handoffs.enter++
        }
        if (!routed || message.role !== 'assistant') continue
        const id = message.provider + '/' + message.model
        if (id === planner?.id && (id !== executor?.id || !executing)) plan.observe(entry)
        else if (id === executor?.id) execute.observe(entry)
      } else {
        plan.observe(entry)
        execute.observe(entry)
      }
    }
    return {
      cache: [plan.line('Planner'), execute.line('Executor')].filter(Boolean).join('\n'),
      handoff:
        bi('交接统计：', 'Handoff counts: ') +
        'exit_plan_mode ' +
        handoffs.exit +
        ' · enter_plan_mode ' +
        handoffs.enter +
        ' · ' +
        bi('自动审查 ', 'automatic review ') +
        handoffs.review,
    }
  }

  pi.registerCommand('orchestrator', {
    description: bi(
      'Orchestrator：规划者与执行者自动交接。模型、状态与设置',
      'Orchestrator: automatic planner/executor handoffs. Models, status and settings',
    ),
    getArgumentCompletions: (prefix) =>
      orchestratorCompletions(prefix, {
        status: active ? 'on' : 'off',
        planner: shortModel(planner?.selector ?? specs.planner),
        executor: shortModel(executor?.selector ?? specs.executor),
        language: bi('中文', 'English'),
        ui: visibility(ui.statusBar),
      }),
    async handler(args, ctx) {
      if (ctx.agent.kind !== 'main') return
      const action = args.trim()
      sync(ctx, true)
      if (action === 'todo' || action.startsWith('todo ')) {
        if (!active || ctx.mode !== 'tui') return ctx.ui.notify('/model orchestrator/auto', 'warning')
        if (action === 'todo') return todos.show(ctx)
        const mode = action.slice(5).trim()
        if (mode !== 'auto' && mode !== 'manual') return ctx.ui.notify('/orchestrator todo [auto | manual]', 'warning')
        todos.reset()
        ui = { ...ui, todoAuto: mode === 'auto' }
        pi.appendEntry(UI, ui)
        return ctx.ui.notify('TODO · ' + mode, 'info')
      }
      const summary = ['status', 'usage', 'cache'].includes(action) ? cacheSummary(ctx) : undefined
      if (action === 'cache')
        return ctx.ui.notify(summary?.cache || bi('当前分支暂无缓存记录', 'No cache observations on this branch.'), 'info')
      const suffix = summary ? '\n' + [summary.cache, summary.handoff].filter(Boolean).join('\n') : ''
      if (!action || action === 'status') {
        const current = ctx.models.current()
        return ctx.ui.notify(
          [
            'Orchestrator ' + (active ? 'on' : 'off') + ' · ' + (current ? identityOf(current) : '—'),
            'Planner ' + (planner?.selector ?? specs.planner ?? '—'),
            'Executor ' + (executor?.selector ?? specs.executor ?? '—'),
            bi('阶段 ', 'Phase ') +
              (phase === 'plan' ? bi('规划', 'plan') : bi('执行', 'execute')) +
              (phase === 'execute' ? ' · ' + count + '/' + MAX_EXECUTOR_RESPONSES : ''),
            bi('状态栏', 'Status bar') + ' ' + visibility(ui.statusBar),
            bi('会话费用 /orchestrator usage', 'Session costs: /orchestrator usage'),
          ].join(' · ') + (!action ? '\n\n' + orchestratorHelp() : suffix),
          'info',
        )
      }
      if (action === 'language' || action.startsWith('language ')) {
        const choose = action === 'language'
        const picked = choose
          ? await ctx.ui.select('Language / 语言', [
              { label: 'en', description: 'English' },
              { label: 'zh', description: '简体中文' },
            ])
          : action.slice(9).trim()
        if (!picked) return
        if (picked !== 'en' && picked !== 'zh')
          return ctx.ui.notify('/orchestrator language [en | zh]', 'warning')
        try {
          save({ language: picked })
        } catch {
          return ctx.ui.notify(
            bi(
              '无法保存 orchestrator.json，请检查文件格式和权限',
              'Cannot save orchestrator.json. Check the file format and permissions.',
            ),
            'error',
          )
        }
        publishModel(planner, executor)
        refreshFooter(ctx)
        const ids = transcript.ids()
        if (ids.length) ctx.ui.refreshTranscript(ids)
        return ctx.ui.notify(bi('已切换为中文', 'Language set to English.'), 'info')
      }
      if (action === 'usage') return ctx.ui.notify((await orchestratorUsage(ctx)) + suffix, 'info')
      if (action === 'ui') {
        const versionAtPick = ++pickVersion
        const choice = await ctx.ui.select(
          bi('状态栏（现在是', 'Footer status bar (currently ') + visibility(ui.statusBar) + bi('）', ')'),
          [
            { label: 'on', description: bi('显示', 'Show') },
            { label: 'off', description: bi('隐藏', 'Hide') },
          ],
        )
        if (!choice || versionAtPick !== pickVersion) return
        if (choice !== 'on' && choice !== 'off') return ctx.ui.notify('/orchestrator ui', 'warning')
        ui = { ...ui, statusBar: choice === 'on' }
        pi.appendEntry(UI, ui)
        refreshFooter(ctx)
        return ctx.ui.notify(bi('状态栏', 'Status bar: ') + visibility(ui.statusBar), 'info')
      }
      if (action === 'off') {
        pickVersion++
        if (active) {
          const target = planner?.model ?? executor?.model
          if (!target || !(await pi.setModel(target)))
            return ctx.ui.notify(
              bi('请用 /model 选择普通模型', 'Choose a regular model with /model.'),
              'warning',
            )
        }
        sync(ctx, true)
        return ctx.ui.notify(bi('Orchestrator 已关闭', 'Orchestrator off'), 'info')
      }
      if (action === 'forget') {
        if (!(await updateRoles(ctx, { planner: undefined, executor: undefined }))) return
        return ctx.ui.notify(
          bi(
            '已清除编排器角色，回退到 lead→task / sidekick→smol',
            'Orchestrator roles removed. Fallback: lead → task / sidekick → smol.',
          ),
          'info',
        )
      }
      if (action === 'setup' || action === 'planner' || action === 'executor') {
        const choices = modelChoices(ctx)
        if (!choices.length) return ctx.ui.notify(bi('没有可选模型', 'No models available.'), 'warning')
        const versionAtPick = ++pickVersion
        const current = readOrchestratorRoles()
        let nextPlanner: string | undefined
        let nextExecutor: string | undefined
        if (action === 'setup' || action === 'planner') {
          const choice = await ctx.ui.select(bi('选择规划模型', 'Select the planner model'), choices)
          if (versionAtPick !== pickVersion || !choice) return
          if (!resolveRole(ctx, choice))
            return ctx.ui.notify(bi('规划模型不可用', 'Planner model unavailable.'), 'warning')
          nextPlanner = roleSelector(ctx, current.planner, choice)
        }
        if (action === 'setup' || action === 'executor') {
          const choice = await ctx.ui.select(bi('选择执行模型', 'Select the executor model'), choices)
          if (versionAtPick !== pickVersion || !choice) return
          if (!resolveRole(ctx, choice))
            return ctx.ui.notify(bi('执行模型不可用', 'Executor model unavailable.'), 'warning')
          nextExecutor = roleSelector(ctx, current.executor, choice)
        }
        const pair: OrchestratorPair = {}
        if (nextPlanner !== undefined) pair.planner = nextPlanner
        if (nextExecutor !== undefined) pair.executor = nextExecutor
        if (!(await updateRoles(ctx, pair))) return
        return ctx.ui.notify(
          [
            active
              ? 'Orchestrator on'
              : bi('用 /model 选择 orchestrator/auto', 'Select orchestrator/auto in /model'),
            'Planner ' + (specs.planner ?? '—'),
            'Executor ' + (specs.executor ?? '—'),
          ].join(' · '),
          'info',
        )
      }
      return ctx.ui.notify(
        bi('没有 /orchestrator ', 'Unknown command: /orchestrator ') +
          action +
          bi(' 这个子命令。\n', '\n') +
          orchestratorHelp(),
        'warning',
      )
    },
  })

  // Until session_start identifies the owner, a new instance has no route.
  // Leave the shared provider serving the parent while children initialize.
  if (!registeredPairs.size) publishModel()
}
