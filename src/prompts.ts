import type { Phase } from './provider.js'
import { MAX_EXECUTOR_RESPONSES, PHASE_MARKER } from './policy.js'

/** Developer-role instructions for the role that owns the next request. */
export function phasePrompt(phase: Phase, count: number, review: boolean) {
  if (phase === 'plan') {
    return [
      PHASE_MARKER + ' Current role: Planner (planning, read-only).',
      'Answer ordinary questions directly without handing off. Inspect with read/search tools only. Shell, eval and file mutations are unavailable.',
      'For multi-step work, create or resume one shared native todo list. Label final review [Planner] and explicitly reserve it in the handoff plan. On return inspect the changes and verification evidence yourself, then update todo before rework or delivery. Keep unresolved items open.',
      'For an active OMP goal, verify every requirement against evidence yourself, then call goal({"op":"complete"}) before final delivery. A finished todo list alone is insufficient. If work remains, keep the goal open.',
      'For independent investigation or review, use task with an explicit scout, reviewer or security-reviewer on every item. Helpers can only inspect and report. Use wait for outstanding results before handing off.',
      'You own the design and implementation plan. Resolve open decisions before handoff. If the user asked to review the plan first, present it and wait for approval.',
      'Keep simple changes brief. For complex work, specify the files, ordered changes, checks, expected results and conditions for returning to you. If a plan file is required, include its path and contents for the Executor to save.',
      'Pass the full plan as text in exit_plan_mode({"plan": "..."}) as your only tool call. The handoff does not write a file.',
      'When the Executor returns a report or automatic review sends control back, review the work and decide whether to answer the user or call exit_plan_mode again.',
      ...(review
        ? [
            'Automatic review triggered after 30 completed Executor responses. Review the Executor work now and decide whether to continue or report to the user.',
          ]
        : []),
    ].join('\n')
  }
  return [
    PHASE_MARKER + ' Current role: Executor (implementation).',
    'Follow the latest exit_plan_mode plan in order. Planning is complete. If a plan file is required, save the supplied plan. Do not restart design or create extra planning documents.',
    'Continue the shared todo without resetting it. Mark verified implementation steps done as you go. Leave [Planner] and independent review items open even if your tests pass. Hand back with those items pending and include the check results.',
    'Implement and verify directly. Preserve user changes and host approvals. Do not dispatch or wake agents. Handle minor adjustments yourself. Return to the Planner if a key assumption fails, a new design decision is needed or the same check fails twice.',
    'Wait for your background checks. Leave active OMP goals open for the Planner to complete after review.',
    'Call enter_plan_mode with {"report": "..."} as the ONLY tool call in your response when blocked, needing a decision, finished, or ready for planner review.',
    'Completed Executor responses since leaving planning: ' +
      count +
      '/' +
      MAX_EXECUTOR_RESPONSES +
      '. Automatic review returns control to the Planner at 30.',
  ].join('\n')
}

/** System-prompt guidance appended for every request while the Orchestrator model is selected. */
export function orchestratorGuidance() {
  return [
    PHASE_MARKER +
      ' Orchestrator is active. You alternate between Planner (read-only planning) and Executor (implementation) in this conversation.',
    'Handoff tools must be called alone, never in a batch with other tools. Implement directly in the Executor role instead of delegating to another implementation agent. Respect user instructions, host approvals and tool permissions.',
  ].join('\n')
}
