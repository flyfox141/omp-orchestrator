import { settings } from '@oh-my-pi/pi-coding-agent'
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
const BOLD = '\x1b[1m',
  DIM = '\x1b[2m',
  GREEN = '\x1b[32m',
  RESET = '\x1b[0m'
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
export function renderStatus(view: StatusView) {
  function model(role: 'planner' | 'executor') {
    const name = view.models[role].split('/').at(-1)
    const run = view.roles[role]
    if (!run?.running) return DIM + name + RESET
    const frame = view.spinner
    const time = run.since === undefined ? '' : ' ' + DIM + '· ' + elapsed(run.since, view.now) + RESET
    return GREEN + BOLD + frame + RESET + ' ' + GREEN + BOLD + name + RESET + time
  }
  return [model('planner'), model('executor')].join(' · ')
}
