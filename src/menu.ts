import { bi } from './preferences.js'
type Command = readonly [name: string, zh: string, en: string]
function makeCompletions(commands: readonly Command[], prefix: string, state: Record<string, string>) {
  if (/\s/.test(prefix)) return null
  const matches = commands
    .filter(([name]) => name.startsWith(prefix.toLowerCase()))
    .map(([name, zh, en]) => ({
      value: name + ' ',
      label: name,
      description: bi(zh, en),
      hint: name.slice(prefix.length),
      state: state[name],
    }))
  return matches.length ? matches : null
}
function makeHelp(commands: readonly Command[], zh: string, en: string) {
  return [bi(zh, en), ...commands.map(([name, zh, en]) => '  ' + name.padEnd(11) + bi(zh, en))].join('\n')
}
const commands = [
  ['status', '查看编排器、模型与执行进度', 'Orchestrator models, phase and progress'],
  ['setup', '设置规划与执行模型', 'Set planner and executor models'],
  ['planner', '只选择规划模型', 'Choose the planner model'],
  ['executor', '只选择执行模型', 'Choose the executor model'],
  ['ui', '设置状态栏', 'Footer status bar'],
  ['todo', '彩色任务列表，可用 auto / manual', 'Color-coded tasks (auto / manual)'],
  ['language', '切换界面语言', 'Interface language'],
  ['usage', '查看本会话费用', 'Session costs'],
  ['cache', '当前分支规划与执行模型的缓存估计', 'Branch cache estimates for Planner and Executor'],
  ['off', '退出编排器', 'Leave Orchestrator'],
  ['forget', '清除规划与执行角色', 'Clear planner and executor roles'],
] as const
export function orchestratorCompletions(prefix: string, state: Record<string, string>) {
  return makeCompletions(commands, prefix, state)
}
export function orchestratorHelp() {
  return makeHelp(commands, '子命令（/orchestrator <名称>）', 'Commands (/orchestrator <name>)')
}
export const visibility = (shown: boolean) => (shown ? bi('显示', 'shown') : bi('隐藏', 'hidden'))
