import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent'

export function sessionRoot(ctx: ExtensionContext) {
  // Cold revival preserves the shared artifact directory, not the child's session ID.
  return (
    ctx.localProtocolOptions?.getArtifactsDir?.() ??
    ctx.localProtocolOptions?.getSessionId?.() ??
    ctx.sessionManager.getSessionId()
  )
}

// Every identifier a provider may use for this route's session. Children share the root.
export function routeKeys(ctx: ExtensionContext) {
  const keys = new Set<string>()
  const sessionId = ctx.sessionManager.getSessionId?.()
  if (sessionId) keys.add(sessionId)
  const localId = ctx.localProtocolOptions?.getSessionId?.()
  if (localId) keys.add(localId)
  if (!keys.size) keys.add(sessionRoot(ctx))
  return [...keys]
}
