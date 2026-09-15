/**
 * Non-blocking side effects for Android gateway hot paths.
 * Never await these from /pending, /sending, /sent, /delivered, or heartbeat.
 */

export function fireAndForget(work: Promise<unknown>, label = 'sms-gateway-side-effect'): void {
  void work.catch((error: unknown) => {
    const message = error instanceof Error ? error.message : 'unknown'
    console.error(`[${label}]`, message)
  })
}
