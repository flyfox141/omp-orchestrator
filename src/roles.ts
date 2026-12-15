import { settings, type ExtensionContext } from '@oh-my-pi/pi-coding-agent'
import type { Model } from '@oh-my-pi/pi-ai'
import { isVirtual } from './provider.js'

const names = ['planner', 'executor'] as const
export type OrchestratorPair = Partial<Record<(typeof names)[number], string | undefined>>
export interface ResolvedRole {
  model: Model
  id: string
  effort?: string
  selector: string
}
const suffix = /:(auto|inherit|off|minimal|low|medium|high|xhigh|max)$/
export function readOrchestratorRoles() {
  return {
    planner:
      settings.getModelRole('planner') ?? settings.getModelRole('lead') ?? settings.getModelRole('task'),
    executor:
      settings.getModelRole('executor') ?? settings.getModelRole('sidekick') ?? settings.getModelRole('smol'),
  }
}
export function resolveRole(ctx: ExtensionContext, spec?: string): ResolvedRole | undefined {
  if (!spec) return
  const model = ctx.models.resolve(spec)
  if (!model || isVirtual(model)) return
  const id = model.provider + '/' + model.id
  const effort = spec === id ? undefined : suffix.exec(spec)?.[1]
  return { model, id, effort, selector: effort ? id + ':' + effort : id }
}
export async function writeOrchestratorRoles(pair: OrchestratorPair) {
  for (const name of names) if (name in pair) settings.setModelRole(name, pair[name])
  await settings.flush()
}
