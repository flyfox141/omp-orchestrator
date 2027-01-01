/// <reference lib="es2024.promise" />
import { it, expect, afterEach, vi } from 'vitest'
import { stripVTControlCharacters as plain } from 'node:util'
import { host, roles } from './host.js'
import orchestrator from '../src/index.js'

const STATE = 'omp-fusion-lite.orchestrator.state'
const UI = 'omp-fusion-lite.orchestrator.ui'
const RECORD = 'omp-fusion-lite.orchestrator.record'
const hosts: Array<ReturnType<typeof host>> = []

afterEach(() => {
  for (const h of hosts.splice(0)) h.emit('session_shutdown')
})

function install(
  pair: {
    planner?: string
    executor?: string
    lead?: string
    sidekick?: string
  } = {},
) {
  const h = host()
  hosts.push(h)
  roles.lead = pair.lead ?? 'magpie/lead'
  roles.sidekick = pair.sidekick ?? 'magpie/worker'
  if (pair.planner !== undefined) roles.planner = pair.planner
  if (pair.executor !== undefined) roles.executor = pair.executor
  orchestrator(h.pi)
  return h
}
async function start(pair: { planner?: string; executor?: string; lead?: string; sidekick?: string } = {}) {
  const h = install({
    planner: pair.planner ?? 'magpie/lead',
    executor: pair.executor ?? 'magpie/worker',
    ...pair,
  })
  await h.setModel(h.orchestrator)
  await h.emit('before_agent_start', { systemPrompt: ['base'] })
  return h
}
function states(h: ReturnType<typeof host>) {
  return h.entries.filter((entry: any) => entry.type === 'custom' && entry.customType === STATE) as Array<{
    type: string
    customType: string
    data: { phase: string; count: number; review?: boolean }
  }>
}
async function collect(
  h: ReturnType<typeof host>,
  extra: Record<string, unknown> = {},
  context: Record<string, unknown> = { messages: [] },
) {
  const provider = h.providers.get('orchestrator')
  expect(provider).toBeDefined()
  const events: unknown[] = []
  for await (const event of provider.streamSimple({ provider: 'orchestrator', id: 'auto' }, context, {
    sessionId: h.sessionId,
    ...extra,
  }))
    events.push(event)
  return events
}
async function callTool(
  h: ReturnType<typeof host>,
  name: string,
  id: string,
  input: Record<string, unknown>,
) {
  const tool = h.tools.get(name)
  expect(tool).toBeDefined()
  return tool.execute(id, input, undefined, undefined, h.ctx)
}
async function handoff(
  h: ReturnType<typeof host>,
  name: 'exit_plan_mode' | 'enter_plan_mode',
  id: string,
  text: string,
) {
  const field = name === 'exit_plan_mode' ? 'plan' : 'report'
  h.emit('assistant_message', {
    message: {
      role: 'assistant',
      content: [{ type: 'toolCall', id, name, arguments: { [field]: text } }],
    },
  })
  expect(h.emit('tool_call', { toolCallId: id, toolName: name, input: { [field]: text } })).toBeUndefined()
  return callTool(h, name, id, { [field]: text })
}
function promptOf(result: any) {
  const developer = result.messages.at(-1)
  expect(developer.role).toBe('developer')
  return developer.content as string
}
function reviewNotices(h: ReturnType<typeof host>) {
  return h.ctx.ui.notify.mock.calls.filter(
    (call) => typeof call[0] === 'string' && call[0].includes('Automatic review') && call[1] === 'info',
  )
}

it('routes planner, executor and handback to real targets with independent effort and auth', async () => {
  const h = await start({ planner: 'magpie/lead:low', executor: 'magpie/worker:high' })
  expect(h.activeTools()).toEqual([
    'read',
    'write',
    'edit',
    'bash',
    'task',
    'grep',
    'glob',
    'find',
    'exit_plan_mode',
  ])
  expect(h.ctx.ui.notify.mock.calls.filter((call: any[]) => call[1] === 'warning')).toHaveLength(0)
  const initial = await h.emit('context', { messages: [{ role: 'user', content: 'hello' }] })
  expect(promptOf(initial)).toContain('Current role: Planner')
  expect(promptOf(initial)).toContain('one direct question')
  expect(promptOf(initial)).toMatch(/manual action.*test result.*feedback.*one direct question/)
  expect(promptOf(initial)).toContain('Never invent a question')
  expect(promptOf(initial)).toContain('one short sentence')
  expect(promptOf(initial)).toContain('A todo reminder is not user input')
  expect(promptOf(initial)).toContain('Todos may be stale')
  expect(promptOf(initial)).toContain('reuse existing evidence and plans')
  expect(promptOf(initial)).toContain('delta')
  expect(promptOf(initial)).toContain('handle a new goal separately')
  expect(initial.messages[0]).toEqual({ role: 'user', content: 'hello' })
  expect(initial.messages.at(-1)).toMatchObject({
    role: 'developer',
    synthetic: true,
  })

  const controller = new AbortController()
  const contextTools = [
    { name: 'read' },
    { name: 'todo' },
    { name: 'goal' },
    { name: 'ask' },
    { name: 'write' },
    { name: 'edit' },
    { name: 'lsp' },
    { name: 'ast_grep' },
    { name: 'task' },
    { name: 'wait' },
    { name: 'eval' },
    { name: 'exit_plan_mode' },
    { name: 'enter_plan_mode' },
  ]
  h.aiScript.next = { events: [{ type: 'text', text: 'plan' }] }
  const planned = await collect(h, { signal: controller.signal }, { messages: [], tools: contextTools })
  expect(planned).toEqual([{ type: 'text', text: 'plan' }])
  expect(
    ((h.aiScript.calls.at(-1)?.context as { tools?: Array<{ name: string }> } | undefined)?.tools ?? []).map(
      (tool) => tool.name,
    ),
  ).toEqual(['read', 'todo', 'goal', 'ask', 'ast_grep', 'task', 'wait', 'exit_plan_mode'])
  expect(h.emit('tool_call', { toolName: 'ask', input: {} })).toBeUndefined()
  expect(h.emit('tool_call', { toolName: 'todo', input: { op: 'init' } })).toBeUndefined()
  expect(h.aiScript.calls.at(-1)?.model).toBe(h.models[0])
  expect(h.aiScript.calls.at(-1)?.options).toMatchObject({
    apiKey: 'key/magpie/lead',
    reasoning: 'low',
    signal: controller.signal,
  })
  expect(h.ctx.modelRegistry.getApiKey).toHaveBeenCalledWith(h.models[0], h.sessionId, {
    signal: controller.signal,
  })

  const exitResult = await handoff(h, 'exit_plan_mode', 'exit-1', 'Edit the module and test it')
  expect(exitResult.details).toEqual({ phase: 'execute', plan: 'Edit the module and test it' })
  expect(h.activeTools()).toEqual([
    'read',
    'write',
    'edit',
    'bash',
    'task',
    'grep',
    'glob',
    'find',
    'enter_plan_mode',
  ])
  const executing = await h.emit('context', { messages: [] })
  expect(promptOf(executing)).toContain('Current role: Executor')
  expect(promptOf(executing)).not.toContain('one direct question')
  expect(promptOf(executing)).toContain('one short sentence')
  expect(promptOf(executing)).toContain('Todos may be stale')
  const append = promptOf(executing).match(/todo\((\{[^\n]+\})\)/)?.[1]
  expect(JSON.parse(append ?? 'null')).toEqual({
    op: 'append', phase: expect.stringMatching(/\S/), items: [expect.stringMatching(/\S/)],
  })
  expect(promptOf(executing)).toContain('0/30')
  expect(promptOf(executing)).toContain('do not hand back only to announce progress')

  h.aiScript.next = { events: [{ type: 'text', text: 'done' }] }
  await collect(h, {}, { messages: [], tools: contextTools })
  expect(
    ((h.aiScript.calls.at(-1)?.context as { tools?: Array<{ name: string }> } | undefined)?.tools ?? []).map(
      (tool) => tool.name,
    ),
  ).toEqual([
    'read',
    'todo',
    'goal',
    'ask',
    'write',
    'edit',
    'lsp',
    'ast_grep',
    'wait',
    'eval',
    'enter_plan_mode',
  ])
  expect(h.emit('tool_call', { toolName: 'todo', input: { op: 'done' } })).toBeUndefined()
  expect(h.aiScript.calls.at(-1)?.model).toBe(h.models[1])
  expect(h.aiScript.calls.at(-1)?.options).toMatchObject({
    apiKey: 'key/magpie/worker',
    reasoning: 'high',
  })

  const enterResult = await handoff(h, 'enter_plan_mode', 'enter-1', 'Edited and tested')
  expect(enterResult.details).toEqual({ phase: 'plan', report: 'Edited and tested' })
  expect(h.activeTools()).toEqual([
    'read',
    'write',
    'edit',
    'bash',
    'task',
    'grep',
    'glob',
    'find',
    'exit_plan_mode',
  ])
  expect(promptOf(await h.emit('context', { messages: [] }))).toContain('Current role: Planner')
  h.aiScript.next = { events: [] }
  await collect(h)
  expect(h.aiScript.calls.at(-1)?.model).toBe(h.models[0])
  expect(h.aiScript.calls.at(-1)?.options).toMatchObject({
    apiKey: 'key/magpie/lead',
    reasoning: 'low',
  })
})

it('checks whole Planner batches and blocks Executor dispatch including eval and agent wakeups', async () => {
  const h = await start()
  const call = (toolName: string, input = {}) => h.emit('tool_call', { toolName, input, toolCallId: 'a' })
  const spawn = (agent: string, invocationKind = 'task') =>
    h.emit('before_subagent_spawn', { agent, invocationKind })
  const helpers = ['scout', 'reviewer', 'security-reviewer']
  for (const agent of helpers) {
    expect(call('task', { agent })).toBeUndefined()
    expect(spawn(agent)).toBeUndefined()
  }
  expect(call('wait')).toBeUndefined()
  expect(call('task', { tasks: helpers.map((agent) => ({ agent })) })).toBeUndefined()
  for (const item of [
    {},
    { agent: 'task' },
    { agent: 'sonic' },
    { agent: 'fusion-sidekick' },
    { agent: 'scout', tools: ['write'] },
  ])
    expect(call('task', { tasks: [{ agent: 'scout' }, item] })).toMatchObject({ block: true })
  expect(spawn('task')).toMatchObject({ block: true })
  expect(spawn('scout', 'eval')).toMatchObject({ block: true })
  await handoff(h, 'exit_plan_mode', 'exit', 'edit')
  expect(call('task', { agent: 'scout' })).toMatchObject({ block: true })
  expect(call('wait')).toBeUndefined()
  expect(call('write', { path: 'agent://Scout' })).toMatchObject({ block: true })
  expect(call('write', { path: 'file.ts' })).toBeUndefined()
  for (const agent of helpers) expect(spawn(agent)).toMatchObject({ block: true })
  expect(spawn('task', 'eval')).toMatchObject({ block: true })
  await handoff(h, 'enter_plan_mode', 'enter', 'done')
  expect(spawn('reviewer')).toBeUndefined()
  // Another plugin's virtual model is an ordinary model to the Orchestrator: it stays off.
  await h.setModel(h.foreign)
  await h.emit('before_agent_start', { systemPrompt: [] })
  expect(spawn('task')).toBeUndefined()
  expect(call('write', { path: 'agent://Scout' })).toBeUndefined()
  expect(h.activeTools()).not.toContain('exit_plan_mode')
})

it('reserves goal completion for Planner review without blocking queries or other models', async () => {
  const h = await start()
  const goal = (op: string) => h.emit('tool_call', { toolName: 'goal', input: { op } })
  expect(goal('get')).toBeUndefined()
  await handoff(h, 'exit_plan_mode', 'exit', 'implement')
  expect(goal('get')).toBeUndefined()
  expect(goal('complete')).toMatchObject({ block: true })
  await handoff(h, 'enter_plan_mode', 'enter', 'verified')
  expect(goal('complete')).toBeUndefined()
  await h.setModel(h.foreign)
  expect(goal('complete')).toBeUndefined()
})

it('limits Planner helpers to inspection and yield, and leaves unrelated child sessions alone', async () => {
  const h = await start()
  const reviewer = () => {
    const child = install()
    Object.assign(child.ctx.agent, { kind: 'sub', name: 'reviewer', id: 'Review' })
    child.emit('session_start')
    return (toolName: string) => child.emit('tool_call', { toolName, input: {} })
  }
  const call = reviewer()
  expect(call('read')).toBeUndefined()
  expect(call('yield')).toBeUndefined()
  for (const name of ['task', 'bash', 'lsp', 'write', 'edit', 'todo', 'goal', 'ask', 'wait'])
    expect(call(name)).toMatchObject({ block: true })
  // A helper spawned before the route went away keeps its restrictions for the life of the child.
  await h.cmd('orchestrator', 'off')
  expect(call('bash')).toMatchObject({ block: true })
  expect(reviewer()('bash')).toBeUndefined()
  // Children that are not Planner helpers belong to their own host: only handoff tools are refused.
  const other = install()
  Object.assign(other.ctx.agent, { kind: 'sub', name: 'task', id: 'Worker' })
  other.emit('session_start')
  expect(other.emit('tool_call', { toolName: 'bash', input: {} })).toBeUndefined()
  expect(other.emit('tool_call', { toolName: 'exit_plan_mode', input: { plan: 'x' } })).toMatchObject({
    block: true,
  })
  expect(other.emit('before_subagent_spawn', { agent: 'scout', invocationKind: 'task' })).toBeUndefined()
})

it('blocks mixed handoff batches, wrong roles, invalid payloads and duplicate calls', async () => {
  const h = await start()
  h.emit('assistant_message', {
    message: {
      role: 'assistant',
      content: [
        { type: 'toolCall', id: 'edit-1', name: 'edit', arguments: {} },
        { type: 'toolCall', id: 'exit-1', name: 'exit_plan_mode', arguments: { plan: 'x' } },
      ],
    },
  })
  expect(h.emit('tool_call', { toolCallId: 'edit-1', toolName: 'edit', input: { path: 'x' } })).toMatchObject(
    { block: true },
  )
  expect(
    h.emit('tool_call', {
      toolCallId: 'exit-1',
      toolName: 'exit_plan_mode',
      input: { plan: 'x' },
    }),
  ).toMatchObject({ block: true })
  expect(h.activeTools()).toContain('exit_plan_mode')
  expect(states(h)).toHaveLength(0)

  h.emit('assistant_message', {
    message: {
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'read-1', name: 'read', arguments: { path: 'x' } }],
    },
  })
  expect(
    h.emit('tool_call', { toolCallId: 'read-1', toolName: 'read', input: { path: 'x' } }),
  ).toBeUndefined()
  h.emit('assistant_message', {
    message: {
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'lsp-1', name: 'lsp', arguments: {} }],
    },
  })
  expect(h.emit('tool_call', { toolCallId: 'lsp-1', toolName: 'lsp', input: {} })).toMatchObject({
    block: true,
  })

  h.emit('assistant_message', {
    message: {
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'enter-1', name: 'enter_plan_mode', arguments: { report: 'x' } }],
    },
  })
  expect(
    h.emit('tool_call', {
      toolCallId: 'enter-1',
      toolName: 'enter_plan_mode',
      input: { report: 'x' },
    }),
  ).toMatchObject({ block: true, reason: expect.stringContaining('enter_plan_mode') })
  await expect(callTool(h, 'enter_plan_mode', 'enter-direct', { report: 'x' })).rejects.toThrow(
    'only valid during execution',
  )

  h.emit('assistant_message', {
    message: {
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'exit-empty', name: 'exit_plan_mode', arguments: {} }],
    },
  })
  expect(
    h.emit('tool_call', {
      toolCallId: 'exit-empty',
      toolName: 'exit_plan_mode',
      input: { plan: '  ' },
    }),
  ).toMatchObject({ block: true, reason: expect.stringContaining('non-empty') })
  await expect(callTool(h, 'exit_plan_mode', 'exit-empty-direct', { plan: '' })).rejects.toThrow('non-empty')

  h.emit('assistant_message', {
    message: {
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'dup-1', name: 'exit_plan_mode', arguments: { plan: 'p' } }],
    },
  })
  expect(
    h.emit('tool_call', { toolCallId: 'dup-1', toolName: 'exit_plan_mode', input: { plan: 'p' } }),
  ).toBeUndefined()
  expect(
    h.emit('tool_call', { toolCallId: 'dup-1', toolName: 'exit_plan_mode', input: { plan: 'p' } }),
  ).toMatchObject({ block: true })
  expect(states(h)).toHaveLength(0)
})

it('rejects virtual targets, unavailable roles, missing auth and stale off routes', async () => {
  const h = install({
    planner: 'orchestrator/auto',
    executor: 'fusion/auto',
    lead: 'magpie/lead',
    sidekick: 'magpie/worker',
  })
  await h.setModel(h.orchestrator)
  await h.emit('before_agent_start', { systemPrompt: [] })
  expect(h.ctx.ui.notify.mock.calls.at(-1)?.[0]).toContain('setup')
  h.ctx.ui.select.mockResolvedValueOnce(undefined)
  await h.cmd('orchestrator', 'setup')
  const options = h.ctx.ui.select.mock.calls.at(-1)?.[1] as Array<{ label: string }>
  expect(options.map((item) => item.label)).toEqual(['magpie/lead', 'magpie/worker'])
  h.emit('assistant_message', {
    message: {
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'exit-1', name: 'exit_plan_mode', arguments: { plan: 'p' } }],
    },
  })
  expect(
    h.emit('tool_call', { toolCallId: 'exit-1', toolName: 'exit_plan_mode', input: { plan: 'p' } }),
  ).toMatchObject({ block: true, reason: expect.stringContaining('Executor role unavailable') })
  h.aiScript.next = { events: [] }
  await expect(collect(h)).rejects.toThrow('planner role unavailable')

  const good = await start()
  good.ctx.modelRegistry.getApiKey.mockResolvedValueOnce(undefined)
  good.aiScript.next = { events: [] }
  await expect(collect(good)).rejects.toThrow('planner authentication unavailable')

  await good.cmd('orchestrator', 'off')
  await expect(collect(good)).rejects.toThrow('no active route')
})

it.each(['message_end', 'turn_end'])(
  'excludes the Planner handoff from the 30 replies via %s',
  async (end) => {
    const h = await start()
    const finish = (name: string) => {
      const message = { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', name }] }
      if (end === 'message_end') h.emit('message_end', { message })
      h.emit('turn_end', { message })
    }
    h.emit('turn_start')
    await handoff(h, 'exit_plan_mode', 'exit', 'run')
    finish('exit_plan_mode')
    expect(states(h).at(-1)?.data).toEqual({ phase: 'execute', count: 0 })
    for (let count = 1; count <= 29; count++) {
      h.emit('turn_start')
      finish('read')
      expect(states(h).at(-1)?.data).toEqual({ phase: 'execute', count })
    }
    expect(h.sentMessages).toHaveLength(0)
    h.emit('turn_start')
    finish('read')
    expect(states(h).at(-1)?.data).toEqual({ phase: 'execute', count: 30 })
    expect(h.sentMessages).toHaveLength(0)
    expect(reviewNotices(h)).toHaveLength(0)
    await h.emit('context', { messages: [] })
    expect(states(h).at(-1)?.data).toEqual({ phase: 'plan', count: 0, review: true })
    expect(h.sentMessages).toHaveLength(0)
    expect(reviewNotices(h)).toHaveLength(1)
  },
)

it('triggers automatic planner review at 30 responses but not at 29 or on failures', async () => {
  const h = await start()
  await handoff(h, 'exit_plan_mode', 'exit-1', 'run')
  h.emit('message_end', { message: { role: 'assistant', stopReason: 'error' } })
  h.emit('message_end', { message: { role: 'assistant', stopReason: 'aborted' } })
  expect(states(h).at(-1)?.data).toEqual({ phase: 'execute', count: 0 })
  for (let index = 1; index <= 29; index++)
    h.emit('message_end', { message: { role: 'assistant', stopReason: 'stop' } })
  expect(states(h).at(-1)?.data).toEqual({ phase: 'execute', count: 29 })
  expect(h.sentMessages).toHaveLength(0)
  h.emit('message_end', { message: { role: 'assistant', stopReason: 'stop' } })
  expect(states(h).at(-1)?.data).toEqual({ phase: 'plan', count: 0, review: true })
  expect(h.activeTools()).toContain('exit_plan_mode')
  expect(h.activeTools()).not.toContain('enter_plan_mode')
  expect(h.sentMessages).toHaveLength(1)
  expect(h.sentMessages[0].message).toMatchObject({
    customType: RECORD,
    display: true,
    excludeFromContext: false,
    details: { phase: 'plan', review: true },
  })
  expect(h.sentMessages[0].message.content).toContain('Automatic review')
  expect(h.sentMessages[0].options).toMatchObject({ triggerTurn: true, deliverAs: 'nextTurn' })
  expect(promptOf(await h.emit('context', { messages: [] }))).toContain('Automatic review')
  h.aiScript.next = { events: [] }
  await collect(h)
  expect(h.aiScript.calls.at(-1)?.model).toBe(h.models[0])

  await handoff(h, 'exit_plan_mode', 'exit-2', 'next')
  expect(states(h).at(-1)?.data).toEqual({ phase: 'execute', count: 0 })
  h.emit('message_end', { message: { role: 'assistant', stopReason: 'stop' } })
  const result = await h.emit('before_agent_start', { systemPrompt: ['base'], prompt: 'new request' })
  expect(result.message).toBeUndefined()
  expect(states(h).at(-1)?.data).toEqual({ phase: 'plan', count: 0 })
  const fresh = await h.emit('context', { messages: [] })
  expect(promptOf(fresh)).toContain('Current role: Planner')
  expect(promptOf(fresh)).not.toContain('Automatic review')
  expect(h.activeTools()).toContain('exit_plan_mode')
  h.aiScript.next = { events: [] }
  await collect(h)
  expect(h.aiScript.calls.at(-1)?.model).toBe(h.models[0])
  expect(h.sentMessages).toHaveLength(1)
})

it('restores executor phase and progress on a branch only while Orchestrator is selected', async () => {
  const original = await start()
  await handoff(original, 'exit_plan_mode', 'exit-1', 'go')
  original.emit('message_end', { message: { role: 'assistant', stopReason: 'stop' } })
  original.emit('message_end', { message: { role: 'assistant', stopReason: 'stop' } })
  const saved = [...original.entries]

  const restored = install()
  restored.entries.push(...saved)
  await restored.setModel(restored.orchestrator)
  await restored.emit('session_start')
  expect(restored.activeTools()).toContain('write')
  expect(restored.activeTools()).toContain('enter_plan_mode')
  expect(promptOf(await restored.emit('context', { messages: [] }))).toContain('2/30')
  restored.aiScript.next = { events: [] }
  await collect(restored)
  expect(restored.aiScript.calls.at(-1)?.model).toBe(restored.models[1])

  const normal = install()
  normal.entries.push(...saved)
  await normal.setModel(normal.model)
  await normal.emit('session_start')
  expect(normal.activeTools()).not.toContain('exit_plan_mode')
  expect(normal.activeTools()).not.toContain('enter_plan_mode')
  expect(await normal.emit('context', { messages: [] })).toBeUndefined()
})

it.each(['plan', 'execute'])('retires %s instructions once on ordinary Goal resume', async (phase) => {
  const h = await start()
  if (phase === 'execute') await handoff(h, 'exit_plan_mode', 'exit', 'implement')
  const plan = { role: 'toolResult', toolName: 'exit_plan_mode', content: [] }
  const { messages } = await h.emit('context', { messages: [plan] })
  await h.setModel(h.model)
  await h.emit('before_agent_start', { reason: 'revive', systemPrompt: [] })
  const resumed = await h.emit('context', { messages })
  expect(resumed.messages).toEqual([plan, expect.objectContaining({ role: 'developer', synthetic: true })])
  expect(promptOf(resumed)).toContain('exit_plan_mode')
  expect(promptOf(resumed)).toContain('enter_plan_mode')
  expect(h.activeTools()).not.toContain('exit_plan_mode')
  expect(h.activeTools()).not.toContain('enter_plan_mode')
  expect(await h.emit('context', { messages: [plan] })).toBeUndefined()
})

it('retires Fusion delegation once while preserving the report and current Planner role', async () => {
  const h = await start()
  const report = { role: 'toolResult', toolName: 'task', content: [] }
  await h.setModel(h.foreign)
  expect(await h.emit('context', { messages: [report] })).toBeUndefined()
  await h.setModel(h.orchestrator)
  const first = await h.emit('context', { messages: [report] })
  expect(first.messages).toEqual([report, expect.objectContaining({ role: 'developer', synthetic: true })])
  expect(promptOf(first)).toContain('Current role: Planner')
  expect(promptOf(first)).toMatch(/Do not call sidekick_todo or wake the former Sidekick/)
  expect(promptOf(first)).toMatch(/approved plans.*evidence.*review.*approval/)
  const next = promptOf(await h.emit('context', first))
  expect(next).toContain('Current role: Planner')
  expect(next).not.toContain('sidekick_todo')
})

it.each(['session_clear', 'session_switch', 'fusion'])('drops exit guidance on %s', async (event) => {
  const h = await start()
  await h.emit('context', { messages: [] })
  if (event === 'fusion') {
    await h.setModel(h.foreign)
    expect(await h.emit('context', { messages: [] })).toBeUndefined()
  } else await h.emit(event)
  await h.setModel(h.model)
  expect(await h.emit('context', { messages: [] })).toBeUndefined()
})

it('off switches to the planner model, restores tools and stays inert until orchestrator/auto is reselected', async () => {
  const h = await start({ planner: 'magpie/lead:low', executor: 'magpie/worker:high' })
  await handoff(h, 'exit_plan_mode', 'exit-1', 'go')
  h.emit('turn_start')
  expect(plain(h.ctx.ui.setStatus.mock.calls.at(-1)?.[1] ?? '')).toContain('executor')
  await h.cmd('orchestrator', 'off')
  expect(h.setModel).toHaveBeenCalledWith(h.models[0])
  expect(h.ctx.models.current()).toEqual(h.models[0])
  expect(h.activeTools()).toEqual(['read', 'write', 'edit', 'bash', 'task', 'grep', 'glob', 'find'])
  expect(h.ctx.ui.setStatus.mock.calls.at(-1)?.[1]).toBeUndefined()
  expect(await h.emit('context', { messages: [] })).toBeUndefined()
  await expect(collect(h)).rejects.toThrow('no active route')

  // Another plugin's virtual model is selected: the Orchestrator neither routes nor guides it.
  await h.setModel(h.foreign)
  expect(await h.emit('before_agent_start', { systemPrompt: [] })).toBeUndefined()
  expect(await h.emit('context', { messages: [] })).toBeUndefined()
  expect(h.emit('turn_start')).toBeUndefined()
  expect(h.ctx.ui.setStatus.mock.calls.at(-1)?.[1]).toBeUndefined()
  expect(h.activeTools()).not.toContain('exit_plan_mode')
  expect(h.activeTools()).not.toContain('enter_plan_mode')
  expect(h.providers.has('fusion')).toBe(false)
  await expect(collect(h)).rejects.toThrow('no active route')
  expect(h.aiScript.calls).toHaveLength(0)

  // Reselecting orchestrator/auto restores routing. Context owns the switch notice.
  await h.setModel(h.orchestrator)
  const result = await h.emit('before_agent_start', { systemPrompt: ['base'] })
  expect(result.systemPrompt[0]).toBe('base')
  expect(result.systemPrompt[1]).toContain('Orchestrator is active')
  expect(result.systemPrompt[1]).toContain('unique phase names')
  expect(result.systemPrompt[1]).toContain('group all tasks for each phase in one items array')
  expect(result.message).toBeUndefined()
  expect(states(h).at(-1)?.data).toEqual({ phase: 'plan', count: 0 })
  expect(h.activeTools()).toContain('exit_plan_mode')
  expect(h.activeTools()).not.toContain('enter_plan_mode')
  h.aiScript.next = { events: [{ type: 'text', text: 'planner' }] }
  expect(await collect(h, { sessionId: 'custom-routing-id' })).toEqual([{ type: 'text', text: 'planner' }])
  expect(h.aiScript.calls.at(-1)?.model).toBe(h.models[0])
  expect(h.aiScript.calls.at(-1)?.options).toMatchObject({ apiKey: 'key/magpie/lead', reasoning: 'low' })
  expect(promptOf(await h.emit('context', { messages: [] }))).toContain('Current role: Planner')
})

it('cancels menus cleanly and applies role changes without resetting active progress', async () => {
  const h = install()
  await h.setModel(h.orchestrator)
  await h.emit('before_agent_start', { systemPrompt: [] })
  h.ctx.ui.select.mockResolvedValueOnce('magpie/worker').mockResolvedValueOnce(undefined)
  await h.cmd('orchestrator', 'setup')
  expect(roles.planner).toBeUndefined()
  expect(roles.executor).toBeUndefined()
  expect(states(h)).toHaveLength(0)

  h.ctx.ui.select.mockResolvedValueOnce('magpie/worker').mockResolvedValueOnce('magpie/lead')
  await h.cmd('orchestrator', 'setup')
  expect(roles.planner).toBe('magpie/worker')
  expect(roles.executor).toBe('magpie/lead')

  let resolvePick!: (value: string | undefined) => void
  h.ctx.ui.select.mockImplementationOnce(
    () =>
      new Promise<string | undefined>((resolve) => {
        resolvePick = resolve
      }),
  )
  const pending = h.cmd('orchestrator', 'setup')
  await Promise.resolve()
  await h.cmd('orchestrator', 'off')
  resolvePick('magpie/lead')
  await pending
  expect(roles.planner).toBe('magpie/worker')
  expect(roles.executor).toBe('magpie/lead')

  const active = await start()
  await handoff(active, 'exit_plan_mode', 'exit-1', 'go')
  for (let index = 1; index <= 5; index++)
    active.emit('message_end', { message: { role: 'assistant', stopReason: 'stop' } })
  active.ctx.ui.select.mockResolvedValueOnce('magpie/lead')
  await active.cmd('orchestrator', 'executor')
  expect(roles.executor).toBe('magpie/lead')
  expect(states(active).at(-1)?.data).toEqual({ phase: 'execute', count: 5 })
  active.aiScript.next = { events: [] }
  await collect(active)
  expect(active.aiScript.calls.at(-1)?.model).toBe(active.models[0])
})

it('draws initial planner and executor roles from the existing pair with their effort', async () => {
  const h = install({ lead: 'magpie/lead:max', sidekick: 'magpie/worker:minimal' })
  await h.setModel(h.orchestrator)
  await h.emit('before_agent_start', { systemPrompt: [] })
  h.aiScript.next = { events: [] }
  await collect(h)
  expect(h.aiScript.calls.at(-1)?.model).toBe(h.models[0])
  expect(h.aiScript.calls.at(-1)?.options).toMatchObject({ reasoning: 'max' })
  await handoff(h, 'exit_plan_mode', 'exit-1', 'go')
  h.aiScript.next = { events: [] }
  await collect(h)
  expect(h.aiScript.calls.at(-1)?.model).toBe(h.models[1])
  expect(h.aiScript.calls.at(-1)?.options).toMatchObject({ reasoning: 'minimal' })
})

it('falls back planner to lead then task and executor to sidekick then smol, preferring explicit roles', async () => {
  Object.assign(roles, { task: 'magpie/lead:auto', smol: 'magpie/worker:low' })
  const h = install({
    lead: 'magpie/worker:medium',
    sidekick: 'magpie/lead:high',
    planner: 'magpie/lead:xhigh',
  })
  await h.cmd('orchestrator', 'status')
  const text = h.ctx.ui.notify.mock.calls.at(-1)?.[0] as string
  expect(text).toContain('Planner magpie/lead:xhigh')
  expect(text).toContain('Executor magpie/lead:high')

  // Without explicit orchestrator roles the lead/sidekick pair is consulted, with its effort.
  delete roles.planner
  delete roles.sidekick
  await h.cmd('orchestrator', 'status')
  expect(h.ctx.ui.notify.mock.calls.at(-1)?.[0]).toContain('Executor magpie/worker:low')
  expect(h.ctx.ui.notify.mock.calls.at(-1)?.[0]).toContain('Planner magpie/worker:medium')

  // Without the pair only task and smol remain.
  delete roles.lead
  await h.cmd('orchestrator', 'status')
  expect(h.ctx.ui.notify.mock.calls.at(-1)?.[0]).toContain('Planner magpie/lead:auto')

  delete roles.task
  delete roles.smol
  await h.cmd('orchestrator', 'status')
  const missing = h.ctx.ui.notify.mock.calls.at(-1)?.[0] as string
  expect(missing).toContain('Planner —')
  expect(missing).toContain('Executor —')
  expect(missing).toContain('Orchestrator off')
  await h.cmd('orchestrator', 'forget')
  expect(roles).toEqual({})
})

it('cancels pending handoffs across session transitions and new response batches', async () => {
  const h = await start()
  h.emit('assistant_message', {
    message: {
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'stale-1', name: 'exit_plan_mode', arguments: { plan: 'p' } }],
    },
  })
  expect(
    h.emit('tool_call', { toolCallId: 'stale-1', toolName: 'exit_plan_mode', input: { plan: 'p' } }),
  ).toBeUndefined()
  h.emit('session_switch')
  await expect(callTool(h, 'exit_plan_mode', 'stale-1', { plan: 'p' })).rejects.toThrow('cancelled')

  h.emit('assistant_message', {
    message: {
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'stale-2', name: 'exit_plan_mode', arguments: { plan: 'p' } }],
    },
  })
  expect(
    h.emit('tool_call', { toolCallId: 'stale-2', toolName: 'exit_plan_mode', input: { plan: 'p' } }),
  ).toBeUndefined()
  h.emit('assistant_message', {
    message: {
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'read-2', name: 'read', arguments: { path: 'x' } }],
    },
  })
  await expect(callTool(h, 'exit_plan_mode', 'stale-2', { plan: 'p' })).rejects.toThrow('cancelled')
})

function todoResult(done: string[], op = 'done') {
  const tasks = ['Design', 'Build', 'Review'].map(content => ({
    content, status: done.includes(content) ? 'completed' : 'in_progress',
  }))
  return { role: 'toolResult', toolName: 'todo', isError: false, details: {
    op, phases: [{ name: 'Work', tasks }], completedTasks: done.slice(-1).map(content => ({ phase: 'Work', content })),
  } }
}

it('matches role colors after handoff without assigning the auto-advanced review', async () => {
  const h = await start()
  const footer = h.ctx.ui.setStatus.mock.calls.at(-1)?.[1]
  expect(footer).toContain('<accent>lead')
  expect(footer).toContain('<syntaxNumber>worker')
  h.entries.push({ type: 'message', message: todoResult(['Design']) },
    { type: 'custom', customType: STATE, data: { phase: 'execute', count: 0 } },
    { type: 'message', message: todoResult(['Design', 'Build']) },
    { type: 'message', message: { ...todoResult(['Review']), isError: true } })
  await h.cmd('orchestrator', 'todo')
  const close = vi.fn()
  const factory = h.ctx.ui.custom.mock.calls[0][0]
  const view = factory({ size: () => ({ rows: 12 }) }, h.ctx.ui.theme, {}, close)
  const rows = view.render(80).join('\n')
  expect(rows).toContain('<accent>Design')
  expect(rows).toContain('<syntaxNumber>Build')
  expect(rows).toContain('<dim>Review')
  view.handleInput('\x1b')
  expect(close).toHaveBeenCalled()
  h.entries.push({ type: 'reset_boundary' })
  await h.cmd('orchestrator', 'todo')
  const restored = h.ctx.ui.custom.mock.calls[1][0]({ size: () => ({ rows: 12 }) }, h.ctx.ui.theme, {}, close)
  expect(restored.render(80)).toEqual(view.render(80))
  h.entries.push({ type: 'custom', customType: 'user_todo_edit', data: { phases: [] } })
  await h.cmd('orchestrator', 'todo')
  expect(h.ctx.ui.custom).toHaveBeenCalledTimes(2)
})

it('opens the TODO view only on the manual command, even in sessions that saved auto mode', async () => {
  vi.useFakeTimers()
  try {
    const h = await start()
    const message = todoResult(['Design'])
    const uiEntries = () => h.entries.filter((e: any) => e.type === 'custom' && e.customType === UI)
    h.entries.push({ type: 'custom', customType: UI, data: { statusBar: true, todoAuto: true } },
      { type: 'message', message })
    h.emit('session_switch')
    const settle = async () => {
      h.emit('tool_result', message)
      h.emit('agent_end', { messages: [{ role: 'assistant', content: [{ type: 'text', text: 'Ready.' }] }] })
      await vi.advanceTimersByTimeAsync(200)
    }
    await settle()
    expect(h.ctx.ui.custom).not.toHaveBeenCalled()
    const before = uiEntries().length
    await h.cmd('orchestrator', 'todo auto')
    const last = h.ctx.ui.notify.mock.calls.at(-1)
    expect(last?.[1]).toBe('warning')
    expect(last?.[0]).toContain('todo auto')
    expect(uiEntries()).toHaveLength(before)
    await settle()
    expect(h.ctx.ui.custom).not.toHaveBeenCalled()
    await h.cmd('orchestrator', 'todo')
    expect(h.ctx.ui.custom).toHaveBeenCalledTimes(1)
  } finally {
    vi.useRealTimers()
  }
})

it('closes the TODO view on raw and Kitty keys, ignoring releases, and shows q in hints', async () => {
  const h = await start()
  const message = {
    role: 'toolResult',
    toolName: 'todo',
    isError: false,
    details: {
      op: 'done',
      phases: [
        {
          name: 'Work',
          tasks: Array.from({ length: 20 }, (_, index) => ({
            content: 'Task ' + index,
            status: 'pending',
          })),
        },
      ],
    },
  }
  h.entries.push({ type: 'message', message })
  await h.cmd('orchestrator', 'todo')
  const factory = h.ctx.ui.custom.mock.calls.at(-1)?.[0]
  expect(factory).toBeDefined()
  const open = (keybindings: object = {}) => {
    const close = vi.fn()
    const view = factory(
      { size: () => ({ rows: 12 }), requestRender: vi.fn() },
      h.ctx.ui.theme,
      keybindings,
      close,
    )
    return { view, close }
  }
  for (const key of [
    '\x1b[27u',
    '\x1b[27;1u',
    '\x1b[27;1:1u',
    '\x1b[27;1:2u',
    '\x1b',
    'q',
    '\r',
    '\n',
    '\x1b[113u',
    '\x1b[13u',
  ]) {
    const { view, close } = open()
    view.handleInput(key)
    expect(close, JSON.stringify(key)).toHaveBeenCalledTimes(1)
  }
  for (const key of ['\x1b[27;1:3u', '\x1b[113;1:3u', '\x1b[13;1:3u']) {
    const { view, close } = open()
    view.handleInput(key)
    expect(close, JSON.stringify(key)).not.toHaveBeenCalled()
  }
  const before = open().view.render(80).join('\n')
  expect(before).toContain('q/Esc/Enter Close')
  expect(before).not.toContain('滚动')
  const moved = open()
  moved.view.handleInput('\x1b[B')
  expect(moved.view.render(80).join('\n')).not.toBe(before)
  moved.view.handleInput('\x1b[A')
  expect(moved.view.render(80).join('\n')).toBe(before)
  const encoded = open()
  encoded.view.handleInput('\x1b[1;1:2B')
  expect(encoded.view.render(80).join('\n')).not.toBe(before)
  encoded.view.handleInput('\x1b[1;1A')
  expect(encoded.view.render(80).join('\n')).toBe(before)
  const released = open()
  released.view.handleInput('\x1b[1;1:3B')
  expect(released.view.render(80).join('\n')).toBe(before)
  const letters = open()
  letters.view.handleInput('j')
  expect(letters.view.render(80).join('\n')).not.toBe(before)
  letters.view.handleInput('k')
  expect(letters.view.render(80).join('\n')).toBe(before)
  await h.cmd('orchestrator', 'language zh')
  await h.cmd('orchestrator', 'todo')
  const zhFactory = h.ctx.ui.custom.mock.calls.at(-1)?.[0]
  const zhView = zhFactory(
    { size: () => ({ rows: 12 }), requestRender: vi.fn() },
    h.ctx.ui.theme,
    {},
    vi.fn(),
  )
  expect(zhView.render(80).join('\n')).toContain('q/Esc/Enter 关闭')
})

it('shows current-branch handoff counts in status and usage without changing cache output', async () => {
  const h = await start()
  const result = (toolName: string, isError = false) => ({
    type: 'message',
    message: { role: 'toolResult', toolName, isError, content: [] },
  })
  h.entries.push(
    result('exit_plan_mode'),
    result('enter_plan_mode'),
    { type: 'custom', customType: STATE, data: { phase: 'plan', count: 0, review: true } },
    result('exit_plan_mode', true),
    result('enter_plan_mode', true),
    // A reset/new request records a plan state without a handoff result.
    { type: 'custom', customType: STATE, data: { phase: 'plan', count: 0 } },
    { type: 'custom', customType: STATE, data: { phase: 'execute', count: 2 } },
  )
  await h.cmd('orchestrator', 'status')
  const status = h.ctx.ui.notify.mock.calls.at(-1)?.[0] as string
  expect(status).toContain(
    'Handoff counts: exit_plan_mode 1 · enter_plan_mode 1 · automatic review 1',
  )
  expect(status).not.toMatch(/\p{Script=Han}/u)
  await h.cmd('orchestrator', 'usage')
  expect(h.ctx.ui.notify.mock.calls.at(-1)?.[0]).toContain(
    'Handoff counts: exit_plan_mode 1 · enter_plan_mode 1 · automatic review 1',
  )
  await h.cmd('orchestrator', 'cache')
  const cache = h.ctx.ui.notify.mock.calls.at(-1)?.[0] as string
  expect(cache).toBe('No cache observations on this branch.')
  expect(cache).not.toContain('Handoff counts')

  await h.cmd('orchestrator', 'language zh')
  await h.cmd('orchestrator', 'status')
  const zh = h.ctx.ui.notify.mock.calls.at(-1)?.[0] as string
  expect(zh).toContain('交接统计：exit_plan_mode 1 · enter_plan_mode 1 · 自动审查 1')

  h.entries.push({ type: 'reset_boundary' })
  await h.cmd('orchestrator', 'status')
  expect(h.ctx.ui.notify.mock.calls.at(-1)?.[0]).toContain(
    '交接统计：exit_plan_mode 0 · enter_plan_mode 0 · 自动审查 0',
  )
  // Failed/duplicate calls and ordinary-mode history do not count.
  h.entries.push(
    { type: 'model_change', model: 'magpie/lead' },
    result('exit_plan_mode'),
    result('enter_plan_mode', true),
    { type: 'custom', customType: STATE, data: { phase: 'plan', count: 0, review: true } },
  )
  await h.cmd('orchestrator', 'status')
  expect(h.ctx.ui.notify.mock.calls.at(-1)?.[0]).toContain(
    '交接统计：exit_plan_mode 0 · enter_plan_mode 0 · 自动审查 0',
  )
  h.entries.push({ type: 'model_change', model: 'orchestrator/auto' }, result('enter_plan_mode'))
  await h.cmd('orchestrator', 'status')
  expect(h.ctx.ui.notify.mock.calls.at(-1)?.[0]).toContain(
    '交接统计：exit_plan_mode 0 · enter_plan_mode 1 · 自动审查 0',
  )
})

it('compacts only native Orchestrator todo reminders and preserves the full reminder for the model', async () => {
  const h = await start()
  const todos = [
    { content: 'Run device test', status: 'in_progress' },
    { content: 'Review evidence', status: 'pending' },
  ]
  const event = { type: 'todo_reminder', todos, attempt: 2, maxAttempts: 5 }
  const block = { type: 'event', id: 'todo_reminder:1', event }
  const { compact } = h.present(block)
  expect(compact.rows).toEqual([])
  expect(compact.label).toMatch(/2 open.*2\/5.*\/orchestrator todo/)
  expect(compact.label).not.toContain('Run device test')
  expect(h.present({ ...block, event: { type: 'ttsr_triggered', rules: [] } })).toBeUndefined()
  const text = 'You stopped with 2 incomplete todo item(s):\nRun device test\nReview evidence'
  const reminder = { role: 'developer', content: [{ type: 'text', text }] }
  const result = await h.emit('context', { messages: [reminder] })
  expect(result.messages[0].content).toEqual([{ type: 'text', text }])
  await h.cmd('orchestrator', 'language zh')
  expect(h.present(block).compact.label).toMatch(/剩余 2 项.*提醒 2\/5/)
  await handoff(h, 'exit_plan_mode', 'exit', 'Run device test')
  expect(h.present({ ...block, event: { ...event, todos: todos.slice(1) } }).compact.label).toContain('剩余 1 项')
  for (const model of [h.foreign, h.model]) {
    await h.setModel(model)
    expect(h.present(block)).toBeUndefined()
  }
})

it('shows bilingual status, transcript records and footer preferences', async () => {
  const h = await start({ planner: 'magpie/lead:low', executor: 'magpie/worker:high' })
  await h.cmd('orchestrator', 'status')
  const status = h.ctx.ui.notify.mock.calls.at(-1)?.[0] as string
  expect(status).toContain('Orchestrator on')
  expect(status).toContain('magpie/lead:low')
  expect(status).toContain('magpie/worker:high')
  expect(status).not.toMatch(/\p{Script=Han}/u)
  expect(h.complete.get('orchestrator')?.('se')?.[0]).toMatchObject({ label: 'setup', hint: 'tup' })
  expect(h.complete.get('orchestrator')?.('status')?.[0].state).toBe('on')

  const record = h.present({ type: 'message', id: 'm-1', message: { customType: RECORD } })
  expect(record).toEqual({ compact: { label: 'Enter plan mode', rows: [] } })
  const exit = h.present({
    type: 'toolCall',
    toolName: 'exit_plan_mode',
    id: 't-1',
    args: { plan: 'Implement the plan' },
  })
  expect(exit).toEqual({ compact: { label: 'Exit plan mode', rows: [] } })
  expect(
    h.present({
      type: 'toolCall',
      toolName: 'enter_plan_mode',
      id: 't-2',
      isError: true,
      args: { report: 'failed' },
      result: { content: [{ type: 'text', text: 'Planner role unavailable' }], details: {} },
    }),
  ).toEqual({
    compact: {
      label: 'Enter plan mode',
      rows: [[{ t: 'Planner role unavailable', s: 'error' }]],
    },
  })

  h.emit('turn_start')
  expect(plain(h.ctx.ui.setStatus.mock.calls.at(-1)?.[1] ?? '')).toContain('planner')
  await h.cmd('orchestrator', 'language zh')
  expect(h.ctx.ui.notify.mock.calls.at(-1)?.[0]).toMatch(/\p{Script=Han}/u)
  expect(h.ctx.ui.refreshTranscript).toHaveBeenCalled()
  expect(plain(h.ctx.ui.setStatus.mock.calls.at(-1)?.[1] ?? '')).toContain('规划')
  await h.cmd('orchestrator', 'status')
  const zh = h.ctx.ui.notify.mock.calls.at(-1)?.[0] as string
  expect(zh).toMatch(/\p{Script=Han}/u)
  expect(zh).toContain('规划')
  await h.cmd('orchestrator', 'language en')
  expect(h.ctx.ui.notify.mock.calls.at(-1)?.[0]).not.toMatch(/\p{Script=Han}/u)

  h.ctx.ui.select.mockResolvedValueOnce('off')
  await h.cmd('orchestrator', 'ui')
  expect(h.ctx.ui.setStatus.mock.calls.at(-1)?.[1]).toBeUndefined()
  expect(h.entries.find((entry: any) => entry.customType === UI)).toMatchObject({
    type: 'custom',
    data: { statusBar: false },
  })
  const saved = [...h.entries]
  const restored = install()
  restored.entries.push(...saved)
  await restored.setModel(restored.orchestrator)
  await restored.emit('session_start')
  restored.emit('turn_start')
  expect(restored.ctx.ui.setStatus.mock.calls.at(-1)?.[1]).toBeUndefined()
})

it('renders compact localized records and handoffs without internal protocol text', async () => {
  const h = await start({ planner: 'magpie/lead:low', executor: 'magpie/worker:high' })
  const renderer = h.messageRenderers.get(RECORD)
  expect(renderer).toBeDefined()
  const recordMessage = { customType: RECORD, role: 'custom', content: 'Automatic review' }
  const theme = { fg: (color: string, text: string) => (color === 'dim' ? `\x1b[2m${text}\x1b[22m` : text) }
  const dot = theme.fg('dim', '•')
  const compactRecord = renderer!(recordMessage, { expanded: false }, theme)
  expect(compactRecord.render(80)).toEqual([`${dot} Enter plan mode`])
  expect(compactRecord.isTranscriptBlockCompact?.()).toBe(true)
  const expandedRecord = renderer!(recordMessage, { expanded: true }, theme)
  expect(expandedRecord.render(80)).toEqual([`${dot} Enter plan mode`, 'Automatic review'])
  expect(expandedRecord.render(80).join(' ')).not.toMatch(
    /omp-fusion-lite|exit_plan_mode|enter_plan_mode|Plan accepted|Control returned/,
  )

  const exitTool = h.tools.get('exit_plan_mode')
  const enterTool = h.tools.get('enter_plan_mode')
  const compactExit = exitTool.renderCall(
    { plan: 'Line one\nLine two' },
    { expanded: false, isPartial: false },
    theme,
  )
  expect(compactExit.render(80)).toEqual([`${dot} Exit plan mode`])
  expect(compactExit.render(6)).toEqual([`${dot} Exit`, ' plan ', 'mode'])
  expect(compactExit.isTranscriptBlockCompact?.()).toBe(true)
  expect(
    exitTool
      .renderCall({ plan: 'Line one\nLine two' }, { expanded: true, isPartial: false }, theme)
      .render(80),
  ).toEqual([`${dot} Exit plan mode`, 'Line one', 'Line two'])
  expect(
    exitTool.renderResult(
      {
        content: [
          {
            type: 'text',
            text: 'Plan accepted. Execution mode is active for the next request. Implement the plan; call enter_plan_mode with a concise report when done, blocked, or ready for review.',
          },
        ],
        details: { phase: 'execute', plan: 'Line one\nLine two' },
      },
      { expanded: true, isPartial: false },
      theme,
    ),
  ).toBeUndefined()
  expect(
    exitTool
      .renderResult(
        {
          content: [{ type: 'text', text: 'Executor role unavailable. Run /orchestrator setup.' }],
          isError: true,
        },
        { expanded: false, isPartial: false },
        theme,
      )
      .render(80),
  ).toEqual(['Executor role unavailable. Run /orchestrator setup.'])

  expect(
    enterTool
      .renderCall({ report: 'Need a decision' }, { expanded: false, isPartial: false }, theme)
      .render(80),
  ).toEqual([`${dot} Enter plan mode`])
  expect(
    enterTool
      .renderCall({ report: 'Need a decision' }, { expanded: true, isPartial: false }, theme)
      .render(80),
  ).toEqual([`${dot} Enter plan mode`, 'Need a decision'])
  expect(
    enterTool.renderResult(
      {
        content: [{ type: 'text', text: 'Control returned to the Planner for the next request.' }],
        details: { phase: 'plan', report: 'Need a decision' },
      },
      { expanded: true, isPartial: false },
      theme,
    ),
  ).toBeUndefined()

  expect(
    h.present({
      type: 'toolCall',
      toolName: 'exit_plan_mode',
      id: 'present-error',
      isError: true,
      args: { plan: 'x' },
      result: { content: [{ type: 'text', text: 'Mixed handoff batch blocked.' }], details: {} },
    }),
  ).toEqual({
    compact: {
      label: 'Exit plan mode',
      rows: [[{ t: 'Mixed handoff batch blocked.', s: 'error' }]],
    },
  })

  await h.cmd('orchestrator', 'language zh')
  expect(renderer!(recordMessage, { expanded: false }, theme).render(80)).toEqual([
    `${dot} 进入计划模式 · Planner`,
  ])
  expect(exitTool.renderCall({ plan: 'x' }, { expanded: false, isPartial: false }, theme).render(80)).toEqual(
    [`${dot} 退出计划模式 · Executor`],
  )
  expect(
    enterTool.renderCall({ report: 'x' }, { expanded: false, isPartial: false }, theme).render(80),
  ).toEqual([`${dot} 进入计划模式 · Planner`])
  expect(h.present({ type: 'message', id: 'zh-record', message: recordMessage })).toEqual({
    compact: { label: '进入计划模式 · Planner', rows: [] },
  })
  expect(
    h.present({ type: 'toolCall', toolName: 'exit_plan_mode', id: 'zh-exit', args: { plan: 'x' } }),
  ).toEqual({ compact: { label: '退出计划模式 · Executor', rows: [] } })
  await h.cmd('orchestrator', 'language en')
})

it('refreshes alias targets and effort at request boundaries without resetting phase progress', async () => {
  const h = install({ planner: '@plan', executor: '@exec' })
  roles.plan = 'magpie/lead'
  roles.exec = 'magpie/worker'
  h.models.push({ provider: 'magpie', id: 'lead2' }, { provider: 'magpie', id: 'worker2' })
  await h.setModel(h.orchestrator)
  await h.emit('before_agent_start', { systemPrompt: [] })
  roles.plan = 'magpie/lead2'
  await h.emit('context', { messages: [] })
  h.aiScript.next = { events: [] }
  await collect(h)
  expect(h.aiScript.calls.at(-1)?.model).toBe(h.models[2])

  await handoff(h, 'exit_plan_mode', 'exit-1', 'go')
  h.emit('message_end', { message: { role: 'assistant', stopReason: 'stop' } })
  h.emit('message_end', { message: { role: 'assistant', stopReason: 'stop' } })
  expect(states(h).at(-1)?.data).toEqual({ phase: 'execute', count: 2 })
  roles.exec = 'magpie/worker2'
  await h.emit('context', { messages: [] })
  expect(states(h).at(-1)?.data).toEqual({ phase: 'execute', count: 2 })
  expect(promptOf(await h.emit('context', { messages: [] }))).toContain('2/30')
  h.aiScript.next = { events: [] }
  await collect(h)
  expect(h.aiScript.calls.at(-1)?.model).toBe(h.models[3])

  roles.executor = 'magpie/worker:high'
  await h.emit('context', { messages: [] })
  expect(states(h).at(-1)?.data).toEqual({ phase: 'execute', count: 2 })
  h.aiScript.next = { events: [] }
  await collect(h)
  expect(h.aiScript.calls.at(-1)?.model).toBe(h.models[1])
  expect(h.aiScript.calls.at(-1)?.options).toMatchObject({ reasoning: 'high' })
})

it('rejects a pending credential lookup when context refresh changes an alias target', async () => {
  const h = install({ planner: '@plan', executor: '@exec' })
  roles.plan = 'magpie/lead'
  roles.exec = 'magpie/worker'
  h.models.push({ provider: 'magpie', id: 'lead2' })
  await h.setModel(h.orchestrator)
  await h.emit('before_agent_start', { systemPrompt: [] })
  const auth = Promise.withResolvers<string>()
  h.ctx.modelRegistry.getApiKey.mockReturnValueOnce(auth.promise)
  const pending = collect(h)
  roles.plan = 'magpie/lead2'
  await h.emit('context', { messages: [] })
  auth.resolve('key/magpie/lead')
  await expect(pending).rejects.toThrow('Orchestrator')
})

it('avoids redundant role resolution and tool rewrites on unchanged polls', async () => {
  const h = await start()
  const resolve = vi.spyOn(h.ctx.models, 'resolve')
  const setActive = h.pi.setActiveTools as unknown as ReturnType<typeof vi.fn>
  setActive.mockClear()
  h.emit('turn_start')
  await h.emit('context', { messages: [] })
  h.emit('message_end', { message: { role: 'assistant', stopReason: 'stop' } })
  expect(resolve).not.toHaveBeenCalled()
  expect(setActive).not.toHaveBeenCalled()
})

it('only reconciles owned handoff tools and preserves host tool changes and off state', async () => {
  const h = await start()
  await h.pi.setActiveTools(['read', 'grep'])
  h.emit('turn_start')
  expect(h.activeTools()).toEqual(['read', 'grep', 'exit_plan_mode'])
  await handoff(h, 'exit_plan_mode', 'exit-1', 'go')
  expect(h.activeTools()).toEqual(['read', 'grep', 'enter_plan_mode'])
  h.emit('turn_start')
  expect(h.activeTools()).toEqual(['read', 'grep', 'enter_plan_mode'])
  await h.cmd('orchestrator', 'off')
  expect(h.activeTools()).toEqual(['read', 'grep'])
})

it('refreshes shared capabilities even when the base limits stay equal', async () => {
  const h = await start()
  const selected = () => ({ ...h.orchestrator, ...h.providers.get('orchestrator').models[0] })
  h.ctx.models.list = () => [...h.models, selected()]
  const common = {
    reasoning: true, input: ['text', 'image'], tokenizer: 'o200k', snapcompactShape: { variant: '8on22-bw' },
  }
  Object.assign(h.models[0], common, {
    contextWindow: 200000, maxContextWindow: 1000000, imageCountBudget: 45,
    thinking: { mode: 'anthropic-adaptive', efforts: ['low', 'medium', 'high'], defaultLevel: 'medium' },
  })
  Object.assign(h.models[1], common, {
    contextWindow: 400000, imageCountBudget: 12, supportsTools: false,
    thinking: { mode: 'effort', efforts: ['low', 'high', 'max'] },
  })
  const refresh = () => h.emit('before_agent_start', { systemPrompt: [] })
  await refresh()
  expect(h.ctx.models.current()).toMatchObject({
    ...common, maxContextWindow: 400000, imageCountBudget: 12, supportsTools: false,
    thinking: { efforts: ['low', 'high'] },
  })
  expect(selected().thinking.defaultLevel).toBeUndefined()
  Object.assign(h.models[1], { imageCountBudget: 8 })
  await refresh()
  expect(h.ctx.models.current()).toMatchObject({ imageCountBudget: 8 })
  Object.assign(h.models[1], { imageCountBudget: undefined, tokenizer: 'deepseek-v3', snapcompactShape: undefined,
    thinking: { mode: 'effort', efforts: ['max'] } })
  await refresh()
  for (const key of ['imageCountBudget', 'tokenizer', 'snapcompactShape', 'thinking'])
    expect(selected()[key]).toBeUndefined()
  h.setModel.mockClear()
  await refresh()
  expect(h.setModel).not.toHaveBeenCalled()
})

it('refreshes the selected model with the stricter side-turn cache policy of either role', async () => {
  const h = await start()
  const selected = () => ({ ...h.orchestrator, ...h.providers.get('orchestrator').models[0] })
  h.ctx.models.list = () => [...h.models, selected()]
  await h.setModel(selected())
  const refresh = () => h.emit('before_agent_start', { systemPrompt: [] })
  Object.assign(h.models[1], { api: 'antigravity-acp' })
  await refresh()
  expect(h.ctx.models.current()).toMatchObject({ sideTurnCache: 'turn-end' })
  Object.assign(h.models[0], { sideTurnCache: 'never' })
  await refresh()
  expect(h.ctx.models.current()).toMatchObject({ sideTurnCache: 'never' })
  Object.assign(h.models[0], { sideTurnCache: 'turn-end' })
  Object.assign(h.models[1], { sideTurnCache: 'never' })
  await refresh()
  expect(selected().sideTurnCache).toBe('never')
  Object.assign(h.models[0], { sideTurnCache: undefined })
  Object.assign(h.models[1], { sideTurnCache: 'always' })
  await refresh()
  expect(h.ctx.models.current()).toMatchObject({ sideTurnCache: 'always' })
  Object.assign(h.models[1], { api: 'openai-completions', sideTurnCache: undefined })
  await refresh()
  expect(selected().sideTurnCache).toBeUndefined()
})
it('refreshes selected orchestrator metadata but does not override a manual model choice', async () => {
  const h = await start({ planner: 'magpie/lead:low', executor: 'magpie/worker:high' })
  const oldOrchestrator = { provider: 'orchestrator', id: 'auto', contextWindow: 1000, maxTokens: 100 }
  const nextOrchestrator = { provider: 'orchestrator', id: 'auto', contextWindow: 2000, maxTokens: 200 }
  h.ctx.models.current = () => oldOrchestrator
  h.ctx.models.list = () => [...h.models, nextOrchestrator, h.foreign]
  h.setModel.mockClear()
  await h.emit('before_agent_start', { systemPrompt: [] })
  expect(h.setModel).toHaveBeenCalledWith(nextOrchestrator)

  h.setModel.mockClear()
  h.ctx.models.current = () => h.model
  await h.emit('before_agent_start', { systemPrompt: [] })
  expect(h.setModel).not.toHaveBeenCalled()
})

it.each([
  [272000, 400000, 272000],
  [1000000, 400000, 400000],
  [1000000, 1048576, 1000000],
])(
  'preserves %i / %i model limits through Scout shutdown and the next request',
  async (left, right, expected) => {
    const h = await start()
    Object.assign(h.models[0], { contextWindow: left, maxTokens: 128000 })
    Object.assign(h.models[1], { contextWindow: right, maxTokens: 384000 })
    const selected = () => ({ ...h.orchestrator, ...h.providers.get('orchestrator').models[0] })
    h.ctx.models.list = () => [...h.models, selected()]
    await h.emit('before_agent_start', { systemPrompt: [] })
    expect(h.ctx.models.current()).toMatchObject({ contextWindow: expected, maxTokens: 128000 })
    const scout = host()
    Object.assign(scout.ctx.agent, { kind: 'sub', name: 'scout', id: 'Scout' })
    scout.pi.registerProvider = h.pi.registerProvider
    scout.pi.unregisterProvider = h.pi.unregisterProvider
    orchestrator(scout.pi)
    expect(selected()).toMatchObject({ contextWindow: expected, maxTokens: 128000 })
    scout.emit('session_start')
    scout.emit('session_shutdown')
    await h.emit('before_agent_start', { systemPrompt: [] })
    expect(h.ctx.models.current()).toMatchObject({ contextWindow: expected, maxTokens: 128000 })
    roles.executor = 'magpie/lead'
    await h.emit('before_agent_start', { systemPrompt: [] })
    expect(h.ctx.models.current()).toMatchObject({ contextWindow: left, maxTokens: 128000 })
    h.emit('session_shutdown')
  },
)

it('keeps Orchestrator available at the configured size when switching from Fusion after a Sidekick', async () => {
  const h = install()
  Object.assign(h.models[0], { contextWindow: 1000000 })
  Object.assign(h.models[1], { contextWindow: 400000 })
  await h.setModel(h.foreign)
  await h.emit('session_start')
  const child = host()
  Object.assign(child.ctx.agent, { kind: 'sub', name: 'fusion-sidekick', id: 'Sidekick' })
  child.pi.registerProvider = h.pi.registerProvider
  child.pi.unregisterProvider = h.pi.unregisterProvider
  orchestrator(child.pi)
  child.emit('session_start')
  child.emit('session_shutdown')
  const selected = { ...h.orchestrator, ...h.providers.get('orchestrator').models[0] }
  await h.setModel(selected)
  expect(h.ctx.models.current()).toMatchObject({ contextWindow: 400000 })
})

it('uses the matching parent window when two roots are active', async () => {
  const a = await start()
  Object.assign(a.models[0], { contextWindow: 272000 })
  const b = install()
  b.ctx.localProtocolOptions.getSessionId = () => 'other-root'
  Object.assign(b.models[0], { contextWindow: 1000000 })
  await b.enter()
  for (const h of [a, b]) {
    const child = install()
    child.ctx.localProtocolOptions.getSessionId = h.ctx.localProtocolOptions.getSessionId
    Object.assign(child.ctx.agent, { kind: 'sub', name: 'scout', id: 'Scout' })
    child.emit('session_start')
    expect(child.providers.get('orchestrator').models[0].contextWindow).toBe(h === a ? 272000 : 1000000)
  }
})

it('serves the next main request while two Reviewers are still starting', async () => {
  const h = await start()
  const reviewers = ['Inspect', 'Select'].map((id) => {
    const child = host()
    Object.assign(child.ctx.agent, { kind: 'sub', name: 'reviewer', id })
    child.pi.registerProvider = h.pi.registerProvider
    child.pi.unregisterProvider = h.pi.unregisterProvider
    orchestrator(child.pi)
    return child
  })
  await collect(h)
  expect(h.aiScript.calls.at(-1)?.model).toBe(h.models[0])
  reviewers[1].emit('session_start')
  await collect(h)
  expect(h.aiScript.calls.at(-1)?.model).toBe(h.models[0])
  reviewers[0].emit('session_start')
  await handoff(h, 'exit_plan_mode', 'exit', 'go')
  for (const reviewer of reviewers) reviewer.emit('session_shutdown')
  await collect(h)
  expect(h.aiScript.calls.at(-1)?.model).toBe(h.models[1])
})

it('rejects a provider request belonging to a different active root', async () => {
  const a = await start()
  const b = install()
  b.ctx.localProtocolOptions.getSessionId = () => 'other-root'
  await b.enter()
  await expect(collect(a, { sessionId: b.sessionId })).rejects.toThrow('different session')
  expect(a.aiScript.calls).toHaveLength(0)
})

it('keeps the parent route when a Scout registers the shared provider and then shuts down', async () => {
  const h = await start()
  const child = install()
  Object.assign(child.ctx.agent, { kind: 'sub', name: 'scout', id: 'Scout' })
  child.emit('session_start')
  child.emit('session_shutdown')
  await collect(child, { sessionId: h.sessionId })
  expect(h.aiScript.calls.at(-1)?.model).toBe(h.models[0])
  await handoff(h, 'exit_plan_mode', 'exit', 'edit')
  await collect(child, { sessionId: h.sessionId })
  expect(h.aiScript.calls.at(-1)?.model).toBe(h.models[1])
  await h.cmd('orchestrator', 'off')
  await expect(collect(child, { sessionId: h.sessionId })).rejects.toThrow('no active route')
})

it('follows the Scout’s parent across native Plan approval and root changes', async () => {
  const h = await start()
  await h.setModel(h.model)
  await h.emit('before_agent_start', { systemPrompt: [] })
  const scout = host()
  Object.assign(scout.ctx.agent, { kind: 'sub', name: 'scout', id: 'Scout' })
  scout.pi.registerProvider = h.pi.registerProvider
  scout.pi.unregisterProvider = h.pi.unregisterProvider
  orchestrator(scout.pi)
  scout.emit('session_start')
  scout.emit('session_shutdown')

  await h.setModel(h.orchestrator)
  h.ctx.sessionManager.getSessionId = () => 'approved'
  h.ctx.localProtocolOptions.getSessionId = () => 'approved-root'
  h.emit('session_switch', { reason: 'new' })
  await h.emit('before_agent_start', { systemPrompt: [] })
  await collect(h, { sessionId: 'approved' })
  expect(h.aiScript.calls.at(-1)?.model).toBe(h.models[0])
  await handoff(h, 'exit_plan_mode', 'exit', 'implement')
  await collect(h, { sessionId: 'approved' })
  expect(h.aiScript.calls.at(-1)?.model).toBe(h.models[1])
  await expect(collect(h)).rejects.toThrow('retired session')
  h.emit('session_shutdown')
  await expect(collect(h, { sessionId: 'approved' })).rejects.toThrow('no active route')
})

it('uses the owning active route across provider session ids and rejects retired session ids', async () => {
  const h = await start()
  h.aiScript.next = { events: [{ type: 'text', text: 'planner' }] }
  expect(await collect(h, { sessionId: 'custom-routing-id' })).toEqual([{ type: 'text', text: 'planner' }])
  expect(h.aiScript.calls.at(-1)?.model).toBe(h.models[0])

  h.ctx.sessionManager.getSessionId = () => 'session-next'
  h.emit('session_switch')
  h.aiScript.next = { events: [] }
  await expect(collect(h, { sessionId: h.sessionId })).rejects.toThrow('retired session')
  h.aiScript.next = { events: [] }
  await collect(h, { sessionId: 'custom-routing-id' })
  expect(h.aiScript.calls.at(-1)?.model).toBe(h.models[0])
})

it('keeps response-30 tool preflight and explicit handback working', async () => {
  const h = await start()
  await handoff(h, 'exit_plan_mode', 'exit-1', 'go')
  const completed = () => h.emit('message_end', { message: { role: 'assistant', stopReason: 'stop' } })
  for (let index = 1; index <= 29; index++) completed()
  expect(states(h).at(-1)?.data).toEqual({ phase: 'execute', count: 29 })

  const reply30 = {
    role: 'assistant',
    stopReason: 'toolUse',
    content: [
      { type: 'toolCall', id: 'write-30', name: 'write', arguments: {} },
      { type: 'toolCall', id: 'bash-30', name: 'bash', arguments: {} },
    ],
  }
  h.emit('assistant_message', { message: reply30 })
  expect(h.emit('tool_call', { toolCallId: 'write-30', toolName: 'write', input: {} })).toBeUndefined()
  h.emit('message_end', { message: reply30 })
  expect(states(h).at(-1)?.data).toEqual({ phase: 'execute', count: 30 })
  expect(h.sentMessages).toHaveLength(0)
  expect(h.emit('tool_call', { toolCallId: 'bash-30', toolName: 'bash', input: {} })).toBeUndefined()
  expect(h.activeTools()).toContain('exit_plan_mode')
  expect(h.activeTools()).not.toContain('enter_plan_mode')
  h.emit('turn_end', { message: reply30 })
  expect(states(h).at(-1)?.data).toEqual({ phase: 'execute', count: 30 })
  expect(h.sentMessages).toHaveLength(0)
  expect(reviewNotices(h)).toHaveLength(0)
  await h.emit('context', { messages: [] })
  expect(states(h).at(-1)?.data).toEqual({ phase: 'plan', count: 0, review: true })
  expect(h.sentMessages).toHaveLength(0)
  expect(reviewNotices(h)).toHaveLength(1)

  await handoff(h, 'exit_plan_mode', 'exit-2', 'again')
  for (let index = 1; index <= 29; index++) completed()
  h.emit('assistant_message', {
    message: {
      role: 'assistant',
      content: [
        {
          type: 'toolCall',
          id: 'enter-30',
          name: 'enter_plan_mode',
          arguments: { report: 'finished' },
        },
      ],
    },
  })
  expect(
    h.emit('tool_call', {
      toolCallId: 'enter-30',
      toolName: 'enter_plan_mode',
      input: { report: 'finished' },
    }),
  ).toBeUndefined()
  h.emit('message_end', {
    message: {
      role: 'assistant',
      stopReason: 'stop',
      content: [
        {
          type: 'toolCall',
          id: 'enter-30',
          name: 'enter_plan_mode',
          arguments: { report: 'finished' },
        },
      ],
    },
  })
  expect(h.sentMessages).toHaveLength(0)
  expect(states(h).at(-1)?.data).toEqual({ phase: 'execute', count: 29 })
  const returned = await callTool(h, 'enter_plan_mode', 'enter-30', { report: 'finished' })
  expect(returned.details).toEqual({ phase: 'plan', report: 'finished' })
  expect(states(h).at(-1)?.data).toEqual({ phase: 'plan', count: 0 })
  expect(h.sentMessages).toHaveLength(0)
  h.emit('turn_end', { message: { role: 'assistant', stopReason: 'toolUse', content: [] } })
  expect(states(h).at(-1)?.data).toEqual({ phase: 'plan', count: 0 })
  expect(h.sentMessages).toHaveLength(0)
  expect(reviewNotices(h)).toHaveLength(1)
})

it.each(['context', 'before_agent_start', 'off'])(
  'settles a deferred automatic review once via %s without interrupting the tool batch',
  async (event) => {
    const h = await start()
    await handoff(h, 'exit_plan_mode', 'exit-1', 'go')
    for (let index = 1; index <= 29; index++)
      h.emit('message_end', { message: { role: 'assistant', stopReason: 'stop' } })
    const reply = {
      role: 'assistant',
      stopReason: 'toolUse',
      content: [{ type: 'toolCall', id: 'read-30', name: 'read', arguments: {} }],
    }
    h.emit('assistant_message', { message: reply })
    expect(h.emit('tool_call', { toolCallId: 'read-30', toolName: 'read', input: {} })).toBeUndefined()
    h.emit('message_end', { message: reply })
    expect(states(h).at(-1)?.data).toEqual({ phase: 'execute', count: 30 })
    expect(h.sentMessages).toHaveLength(0)
    expect(reviewNotices(h)).toHaveLength(0)
    h.emit('turn_end', { message: reply })
    expect(states(h).at(-1)?.data).toEqual({ phase: 'execute', count: 30 })
    expect(reviewNotices(h)).toHaveLength(0)

    if (event === 'context') {
      const result = await h.emit('context', { messages: [] })
      expect(promptOf(result)).toContain('Current role: Planner')
      expect(promptOf(result)).toContain('Automatic review')
      expect(h.activeTools()).toContain('exit_plan_mode')
      expect(h.activeTools()).not.toContain('enter_plan_mode')
      expect(states(h).at(-1)?.data).toEqual({ phase: 'plan', count: 0, review: true })
      expect(h.sentMessages).toHaveLength(0)
      expect(reviewNotices(h)).toHaveLength(1)
      const again = await h.emit('context', { messages: [] })
      expect(promptOf(again)).toContain('Current role: Planner')
      expect(states(h).at(-1)?.data).toEqual({ phase: 'plan', count: 0, review: true })
      expect(h.sentMessages).toHaveLength(0)
      expect(reviewNotices(h)).toHaveLength(1)
      return
    }
    if (event === 'before_agent_start') {
      await h.emit('before_agent_start', { systemPrompt: ['base'], prompt: 'next' })
      expect(states(h).at(-1)?.data).toEqual({ phase: 'plan', count: 0 })
      h.emit('turn_end', { message: reply })
      expect(states(h).at(-1)?.data).toEqual({ phase: 'plan', count: 0 })
      expect(h.sentMessages).toHaveLength(0)
      expect(reviewNotices(h)).toHaveLength(0)
      expect(states(h).some((entry) => entry.data.review === true)).toBe(false)
      return
    }
    await h.setModel(h.model)
    h.emit('turn_end', { message: reply })
    expect(h.sentMessages).toHaveLength(0)
    expect(reviewNotices(h)).toHaveLength(0)
    expect(states(h).at(-1)?.data).toEqual({ phase: 'plan', count: 0 })
    expect(states(h).some((entry) => entry.data.review === true)).toBe(false)
  },
)

it.each(['session_switch', 'session_shutdown', 'session_clear', 'handoff', 'off', 'role', 'abort'])(
  'rejects a pending credential lookup after %s',
  async (event) => {
    const h = await start()
    const controller = new AbortController()
    const auth = Promise.withResolvers<string>()
    h.ctx.modelRegistry.getApiKey.mockReturnValueOnce(auth.promise)
    const pending = collect(h, { signal: controller.signal })
    if (event === 'handoff') await handoff(h, 'exit_plan_mode', 'exit', 'go')
    else if (event === 'off') await h.cmd('orchestrator', 'off')
    else if (event === 'abort') controller.abort()
    else if (event === 'role') {
      roles.planner = 'magpie/worker'
      await h.emit('before_agent_start', { systemPrompt: [] })
    } else h.emit(event)
    auth.resolve('key/magpie/lead')
    await expect(pending).rejects.toThrow('Orchestrator')
    expect(h.aiScript.calls).toHaveLength(0)
  },
)

it('forgets the saved phase before a native reset boundary but keeps UI preferences', async () => {
  const original = await start()
  await handoff(original, 'exit_plan_mode', 'exit-1', 'go')
  original.emit('message_end', { message: { role: 'assistant', stopReason: 'stop' } })
  original.ctx.ui.select.mockResolvedValueOnce('off')
  await original.cmd('orchestrator', 'ui')
  // A native /clear keeps the journal and records a boundary after the old entries.
  const saved = [...original.entries, { type: 'reset_boundary', id: 'boundary' }]
  const restored = install()
  restored.entries.push(...saved)
  await restored.setModel(restored.orchestrator)
  await restored.emit('session_start')
  expect(restored.activeTools()).toContain('exit_plan_mode')
  expect(restored.activeTools()).not.toContain('enter_plan_mode')
  expect(promptOf(await restored.emit('context', { messages: [] }))).toContain('Current role: Planner')
  // The footer preference predates the boundary too, but it is a durable setting, not session state.
  restored.emit('turn_start')
  expect(restored.ctx.ui.setStatus.mock.calls.at(-1)?.[1]).toBeUndefined()
})
