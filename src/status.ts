import { settings, type ExtensionContext } from '@oh-my-pi/pi-coding-agent'

type Theme = ExtensionContext['ui']['theme']
const alternatives = ['syntaxNumber', 'syntaxKeyword', 'syntaxType', 'syntaxString', 'customMessageLabel'] as const
const colors = new WeakMap<Theme, typeof alternatives[number]>()

// Choose a contrasting theme color once per theme, outside the spinner's hot path.
export function executorColor(theme: Theme) {
  const cached = colors.get(theme)
  if (cached) return cached
  const lead = parseInt(theme.hex('accent').slice(-6), 16)
  let best: typeof alternatives[number] = 'syntaxNumber'
  let distance = -1
  for (const key of alternatives) {
    const hex = theme.hex(key)
    if (hex === theme.hex('dim') || hex === theme.hex('success')) continue
    const value = parseInt(hex.slice(-6), 16)
    const score = [0, 8, 16].reduce((sum, n) => sum + (((lead >> n) & 255) - ((value >> n) & 255)) ** 2, 0)
    if (score > distance) {
      distance = score
      best = key
    }
  }
  colors.set(theme, best)
  return best
}
export interface RoleRun {
  running?: boolean
  since?: number
}
export interface StatusView {
  models: { planner: string; executor: string }
  roles: { planner?: RoleRun; executor?: RoleRun }
  spinner: string
  now: number
}
// OMP exports the merged settings reader, but not its two TUI setting handles.
export function animationInterval() {
  const raw = (key: string) =>
    settings.rawValue({ segments: ['tui', key], definition: {} } as unknown as Parameters<
      typeof settings.rawValue
    >[0])
  const interval = Number(raw('spinnerInterval') ?? process.env.PI_SPINNER_INTERVAL)
  if (interval === 0 || (Number.isInteger(interval) && interval >= 50)) return interval
  const motion = raw('motion') ?? process.env.PI_MOTION
  return motion === 'none' ? 0 : motion === 'reduced' ? 250 : 80
}
function elapsed(since: number, now: number) {
  const seconds = Math.max(0, Math.floor((now - since) / 1000))
  return seconds < 60
    ? seconds + 's'
    : Math.floor(seconds / 60) + 'm' + String(seconds % 60).padStart(2, '0') + 's'
}
export function renderStatus(view: StatusView, theme: Theme) {
  function model(role: 'planner' | 'executor') {
    const name = view.models[role].slice(view.models[role].lastIndexOf('/') + 1)
    const run = view.roles[role]
    const color = role === 'planner' ? 'accent' : executorColor(theme)
    if (!run?.running) return theme.fg(color, name)
    const time = run.since === undefined ? '' : theme.fg('dim', ' · ' + elapsed(run.since, view.now))
    return theme.bold(theme.fg(color, view.spinner + ' ' + name)) + time
  }
  return [model('planner'), model('executor')].join(' · ')
}
