import { bi } from './preferences.js'
import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent'

interface UsageEntry {
  type?: string
  purpose?: string
  provider?: string
  model?: string
  usage?: { cost?: { total?: number } }
  message?: {
    role?: string
    provider?: string
    model?: string
    usage?: { cost?: { total?: number } }
  }
}

// Session journals only. Child journals are scanned nowhere: the Planner's helpers are read-only
// and the Executor implements directly, so no agent outside this session bills the user.
export async function orchestratorUsage(ctx: ExtensionContext) {
  let total = 0
  let incomplete = false
  const models = new Map<string, number>()
  for (const raw of ctx.sessionManager.getEntries()) {
    const entry = raw as UsageEntry
    const auxiliary = entry.type === 'model_usage'
    if (!auxiliary && !(entry.type === 'message' && entry.message?.role === 'assistant')) continue
    const message = auxiliary ? entry : entry.message
    const cost = message?.usage?.cost?.total
    if (typeof cost !== 'number' || !Number.isFinite(cost)) {
      incomplete = true
      continue
    }
    total += cost
    const name = auxiliary
      ? bi('辅助 ', 'Auxiliary ') + (entry.purpose ?? bi('其他', 'other'))
      : [message?.provider, message?.model].filter(Boolean).join('/') || bi('模型', 'model')
    models.set(name, (models.get(name) ?? 0) + cost)
  }
  return [
    bi('编排器会话记录小计 $', 'Orchestrator recorded session subtotal $') +
      total.toFixed(4) +
      (incomplete ? bi('（记录不完整）', ' (incomplete records)') : ''),
    ...[...models].map(([name, cost]) => name + ' $' + cost.toFixed(4)),
    bi('含各分支已记录费用', 'Includes all recorded branches.'),
  ].join('\n')
}
