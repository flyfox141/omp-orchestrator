import { it, expect } from 'vitest'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { host, profile } from './host.js'
import orchestrator from '../src/index.js'
const path = () => join(profile, 'orchestrator.json')
function fresh() {
  const h = host()
  orchestrator(h.pi)
  return h
}
it('uses English by default and persists the language to orchestrator.json across restarts', async () => {
  const a = fresh()
  await a.cmd('orchestrator')
  expect(a.ctx.ui.notify.mock.calls.at(-1)?.[0]).not.toMatch(/\p{Script=Han}/u)
  expect(a.ctx.ui.select).not.toHaveBeenCalled()
  await a.cmd('orchestrator', 'language zh')
  expect(JSON.parse(readFileSync(path(), 'utf8'))).toEqual({ language: 'zh' })
  await a.cmd('orchestrator')
  expect(a.ctx.ui.notify.mock.calls.at(-1)?.[0]).toContain('子命令（/orchestrator')
  const b = fresh()
  await b.cmd('orchestrator', 'status')
  expect(b.ctx.ui.notify.mock.calls.at(-1)?.[0]).toContain('阶段 规划')
  await b.cmd('orchestrator', 'language en')
  expect(readFileSync(path(), 'utf8')).toBe(JSON.stringify({ language: 'en' }, null, 2) + '\n')
  await b.cmd('orchestrator', 'status')
  expect(b.ctx.ui.notify.mock.calls.at(-1)?.[0]).not.toMatch(/\p{Script=Han}/u)
})
it('rejects unknown languages and reports an unwritable preferences file', async () => {
  const h = fresh()
  await h.cmd('orchestrator', 'language fr')
  expect(h.ctx.ui.notify.mock.calls.at(-1)).toEqual(['/orchestrator language [en | zh]', 'warning'])
  writeFileSync(path(), '{')
  const damaged = fresh()
  await damaged.cmd('orchestrator', 'language zh')
  expect(damaged.ctx.ui.notify.mock.calls.at(-1)?.[0]).toContain('orchestrator.json')
  expect(damaged.ctx.ui.notify.mock.calls.at(-1)?.[1]).toBe('error')
  expect(readFileSync(path(), 'utf8')).toBe('{')
})
