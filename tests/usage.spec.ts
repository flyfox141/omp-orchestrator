import { it, expect } from 'vitest'
import { host, roles } from './host.js'
import orchestrator from '../src/index.js'
const msg = (total?: number, model = 'lead') => ({
  type: 'message',
  message: { role: 'assistant', provider: 'magpie', model, usage: { cost: { total } } },
})
const aux = (purpose: string, total: number) => ({ type: 'model_usage', purpose, usage: { cost: { total } } })
it('sums assistant and auxiliary costs once per model without touching child journals', async () => {
  const h = host()
  orchestrator(h.pi)
  h.entries.push(msg(0.1), aux('title', 0.03), msg(0.2, 'worker'), msg(0.1), aux('title', 0.04), {
    type: 'message',
    message: { role: 'user', usage: { cost: { total: 9 } } },
  })
  await h.cmd('orchestrator', 'usage')
  const text = h.ctx.ui.notify.mock.calls.at(-1)?.[0] as string
  for (const part of [
    'Orchestrator recorded session subtotal $0.4700',
    'magpie/lead $0.2000',
    'magpie/worker $0.2000',
    'Auxiliary title $0.0700',
  ])
    expect(text).toContain(part)
  expect(text).not.toContain('incomplete')
  expect(text).not.toContain('$9')
})
it('keeps separate cache observations after handoff and expires only the old prefix', async () => {
  const h = host()
  Object.assign(roles, { planner: 'magpie/lead:high', executor: 'magpie/worker' })
  orchestrator(h.pi)
  await h.enter()
  const reply = (model: string, timestamp: number, cttl: object) => ({ type: 'message', message: {
    role: 'assistant', provider: 'magpie', model, timestamp, usage: { input: 10, cacheRead: 70, cacheWrite: 20, cttl },
  } })
  h.entries.push(reply('lead', Date.now() - 301000, { ephemeral5m: 20 }), aux('recap', 1),
    reply('worker', Date.now(), { ephemeral1h: 20 }))
  h.entries.push({ type: 'model_change', model: 'magpie/lead' }, reply('lead', Date.now(), {}),
    { type: 'model_preset', roles: { default: 'orchestrator/auto' } })
  for (const action of ['status', 'usage', 'cache']) {
    await h.cmd('orchestrator', action)
    const text = h.ctx.ui.notify.mock.calls.at(-1)?.[0]
    expect(text).toMatch(/Planner magpie\/lead.*70\.0%.*5m.*estimated expired/)
    expect(text).toMatch(/Executor magpie\/worker.*1h.*estimated warm/)
  }
  h.entries.push({ type: 'compaction' }, reply('worker', Date.now(), {}))
  await h.cmd('orchestrator', 'cache')
  expect(h.ctx.ui.notify.mock.calls.at(-1)?.[0]).toMatch(/Planner .*invalidated.*\nExecutor .*TTL unknown/)
  h.entries.push({ type: 'reset_boundary' })
  await h.cmd('orchestrator', 'cache')
  expect(h.ctx.ui.notify.mock.calls.at(-1)?.[0]).not.toContain('70.0%')
})

it('uses the recorded phase when both roles share a model', async () => {
  const h = host()
  Object.assign(roles, { planner: 'magpie/lead', executor: 'magpie/lead' })
  orchestrator(h.pi)
  const reply = (cacheRead: number) => ({ type: 'message', message: {
    role: 'assistant', provider: 'magpie', model: 'lead', usage: { input: 10, cacheRead },
  } })
  h.entries.push(reply(10), { type: 'custom', customType: 'omp-fusion-lite.orchestrator.state',
    data: { phase: 'execute', count: 0 } }, reply(90))
  await h.cmd('orchestrator', 'cache')
  expect(h.ctx.ui.notify.mock.calls.at(-1)?.[0]).toMatch(/Planner .*50\.0%.*\nExecutor .*90\.0%/)
})

it('reports unpriced assistant messages as incomplete', async () => {
  const h = host()
  orchestrator(h.pi)
  h.entries.push(msg())
  await h.cmd('orchestrator', 'usage')
  expect(h.ctx.ui.notify.mock.calls.at(-1)?.[0]).toContain('(incomplete records)')
})
