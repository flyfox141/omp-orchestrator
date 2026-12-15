import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent'
import { registerOrchestrator } from './orchestrator.js'

export default function orchestrator(pi: ExtensionAPI): void {
  registerOrchestrator(pi)
}
