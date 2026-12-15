import { it, expect } from 'vitest'
import { host } from './host.js'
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
it('reports unpriced assistant messages as incomplete', async () => {
  const h = host()
  orchestrator(h.pi)
  h.entries.push(msg())
  await h.cmd('orchestrator', 'usage')
  expect(h.ctx.ui.notify.mock.calls.at(-1)?.[0]).toContain('(incomplete records)')
})
