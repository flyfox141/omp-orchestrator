import type { ExtensionAPI, EphemeralTurnOptions } from '@oh-my-pi/pi-coding-agent'
import { vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
export let profile: string
export const roles: Record<string, string> = {}
const ai = vi.hoisted(() => ({
  next: undefined as undefined | { events?: unknown[]; error?: Error },
  calls: [] as Array<{ model: unknown; context: unknown; options: unknown }>,
}))
export const aiScript = ai
vi.mock('@oh-my-pi/pi-ai', () => ({
  createAssistantMessageEventStream() {
    const events: unknown[] = []
    let done = false
    let error: unknown
    let wake: (() => void) | undefined
    return {
      push(event: unknown) {
        events.push(event)
        wake?.()
        wake = undefined
      },
      end() {
        done = true
        wake?.()
        wake = undefined
      },
      fail(cause: unknown) {
        error = cause
        done = true
        wake?.()
        wake = undefined
      },
      async *[Symbol.asyncIterator]() {
        while (true) {
          while (events.length) yield events.shift()
          if (error) throw error
          if (done) return
          await new Promise<void>((resolve) => {
            wake = resolve
          })
        }
      },
    }
  },
  streamSimple(model: unknown, context: unknown, options: unknown) {
    ai.calls.push({ model, context, options })
    const script = ai.next ?? { events: [] }
    if (script.error) {
      return (async function* () {
        throw script.error
      })()
    }
    return (async function* () {
      for (const event of script.events ?? []) yield event
    })()
  },
}))
export const motion: { spinnerInterval?: number; motion?: string } = {}
vi.mock('@oh-my-pi/pi-coding-agent', () => ({
  getAgentDir: () => profile,
  settings: {
    rawValue: ({ segments }: any) => motion[segments[1] as keyof typeof motion],
    getModelRole: (id: string) => roles[id],
    getGlobalModelRole: (id: string) => roles[id],
    setModelRole: (id: string, v?: string) => {
      if (v) roles[id] = v
      else delete roles[id]
    },
    flush: async () => {},
  },
}))
let sessionCounter = 0
beforeEach(() => {
  for (const role in roles) delete roles[role]
  delete motion.spinnerInterval
  delete motion.motion
  ai.next = undefined
  ai.calls.length = 0
  profile = mkdtempSync(join(tmpdir(), 'orchestrator-profile-'))
})
afterEach(() => rmSync(profile, { recursive: true, force: true }))

export function host() {
  type Handler = (event: any, ctx: any) => any
  const hooks = new Map<string, Handler[]>()
  const commands = new Map<string, Handler>()
  const providers = new Map<string, any>()
  const tools = new Map<string, any>()
  const messageRenderers = new Map<string, (message: any, options: any, theme?: unknown) => any>()
  const sentMessages: Array<{ message: any; options: any }> = []
  const complete = new Map<
    string,
    (prefix: string) => Array<{ label: string; hint: string; state?: string }> | null
  >()
  let current: { provider: string; id: string } | undefined
  const setModel = vi.fn(async (next: { provider: string; id: string }) => {
    current = next
    return true
  })
  const orchestrator = { provider: 'orchestrator', id: 'auto', name: 'Orchestrator' }
  // A second virtual "auto" model standing in for another routing plugin (e.g. Fusion).
  const foreign = { provider: 'fusion', id: 'auto', baseUrl: 'http://127.0.0.1:9/v1' }
  const entries: unknown[] = []
  const model = { provider: 'magpie', id: 'lead' }
  const models = [model, { provider: 'magpie', id: 'worker' }]
  const running: any[] = []
  const presenters: Array<(block: any) => any> = []
  let activeTools = ['read', 'write', 'edit', 'bash', 'task', 'grep', 'glob', 'find']
  const sessionId = 'session-' + ++sessionCounter
  const allModels = () => [...models, orchestrator, foreign]
  function present(block: any) {
    for (const fn of presenters) {
      const result = fn(block)
      if (result !== undefined) return result
    }
    return undefined
  }
  const pi = {
    registerProvider: vi.fn((name: string, config: any) => {
      providers.set(name, config)
    }),
    unregisterProvider: vi.fn((name: string) => {
      providers.delete(name)
    }),
    registerTool: vi.fn((tool: any) => {
      tools.set(tool.name, tool)
    }),
    getActiveTools: () => [...activeTools],
    setActiveTools: vi.fn(async (names: string[]) => {
      activeTools = [...names]
    }),
    sendMessage: vi.fn((message: any, options: any) => {
      sentMessages.push({ message, options })
    }),
    registerTranscriptPresenter(fn: (block: any) => any) {
      presenters.push(fn)
      return () => {
        const index = presenters.indexOf(fn)
        if (index >= 0) presenters.splice(index, 1)
      }
    },
    registerMessageRenderer(type: string, renderer: (message: any, options: any, theme?: unknown) => any) {
      messageRenderers.set(type, renderer)
    },
    on(name: string, handler: Handler) {
      hooks.set(name, [...(hooks.get(name) ?? []), handler])
    },
    appendEntry(customType: string, data: unknown) {
      entries.push({ type: 'custom', customType, data })
    },
    setModel,
    registerCommand(
      name: string,
      command: { handler: Handler; getArgumentCompletions?: (prefix: string) => any },
    ) {
      if (command.getArgumentCompletions) complete.set(name, command.getArgumentCompletions)
      commands.set(name, command.handler)
    },
  } as unknown as ExtensionAPI
  const ctx = {
    mode: 'tui',
    hasUI: true,
    agent: { kind: 'main', name: 'main', id: 'Main', parentId: '' },
    localProtocolOptions: { getSessionId: () => 'test-root', getArtifactsDir: (): string | null => null },
    models: {
      current: () => current ?? model,
      list: () => allModels(),
      resolve: (id: string) =>
        allModels().find(
          (m) => m.provider + '/' + m.id === (id.startsWith('@') ? roles[id.slice(1)] : id)?.split(':')[0],
        ),
    },
    modelRegistry: {
      getApiKey: vi.fn(
        async (m: { provider: string; id: string }): Promise<string | undefined> =>
          'key/' + m.provider + '/' + m.id,
      ),
    },
    sessionManager: {
      getSessionId: () => sessionId,
      getBranch: () => entries,
      getEntries: () => entries,
      getArtifactsDir: () => null,
    },
    getAsyncJobSnapshot: () => ({ running }),
    isIdle: () => true,
    hasPendingMessages: () => false,
    ui: {
      notify: vi.fn(),
      confirm: vi.fn(async () => true),
      select: vi.fn(
        async (_title: string, _options: unknown[]): Promise<string | undefined> => 'magpie/worker',
      ),
      theme: {
        symbols: { spinnerFrames: ['󱑖', '󱑋', '󱑌', '󱑍'], activityFrames: ['⠋', '⠙', '⠹'] },
        hex: (key: string) => key === 'accent' ? '#0000ff' : key === 'syntaxNumber' ? '#ff9900' : '#666666',
        fg: (key: string, text: string) => `<${key}>${text}</${key}>`,
        bold: (text: string) => text,
        strikethrough: (text: string) => text,
      },
      getEditorText: () => '',
      custom: vi.fn(),
      setStatus: vi.fn(),
      setWidget: vi.fn(),
      refreshTranscript: vi.fn((ids: string[]) =>
        ids.map((id) =>
          present({ type: 'toolCall', toolName: 'wait', id, args: { i: 'Review work' }, isPartial: true }),
        ),
      ),
    },
    setTimeout,
    setInterval,
    clearTimer: (id: NodeJS.Timeout) => clearTimeout(id),
    runEphemeralTurn: vi.fn(async (o: EphemeralTurnOptions) => {
      const assistantMessage = { usage: { cacheRead: 100, cost: { total: 0.01 } } }
      o.onUsage?.(assistantMessage as any)
      return { replyText: 'OK', assistantMessage }
    }),
  }
  function emit(type: string, fields: object = {}) {
    return hooks
      .get(type)
      ?.map((fn) => fn({ type, ...fields }, ctx))
      .find((v) => v !== undefined)
  }
  const cmd = (name: string, args = '') => commands.get(name)?.(args, ctx)
  return {
    pi,
    ctx,
    cmd,
    emit,
    running,
    entries,
    model,
    orchestrator,
    foreign,
    sessionId,
    enter: async () => {
      await setModel(orchestrator)
      emit('before_agent_start', { systemPrompt: [] })
    },
    models,
    complete,
    setModel,
    providers,
    tools,
    messageRenderers,
    sentMessages,
    ai: aiScript,
    aiScript,
    activeTools: () => [...activeTools],
    present,
  }
}
