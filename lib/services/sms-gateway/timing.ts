/** Server timing helpers for Android gateway HTTPS routes. */

import { NextResponse } from 'next/server'

export function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now()
}

export function elapsedMs(startedAt: number): number {
  return Math.max(0, Math.round(nowMs() - startedAt))
}

export function buildServerTimingHeader(parts: Record<string, number>): string {
  return Object.entries(parts)
    .filter(([, dur]) => Number.isFinite(dur))
    .map(([name, dur]) => `${name};dur=${Math.max(0, Math.round(dur))}`)
    .join(', ')
}

export function jsonWithGatewayTiming(
  body: Record<string, unknown>,
  status: number,
  timing: Record<string, number>
) {
  const response = NextResponse.json(body, { status })
  response.headers.set('Server-Timing', buildServerTimingHeader(timing))
  if (typeof timing.db === 'number') {
    response.headers.set('X-Gateway-Db-Ms', String(Math.max(0, Math.round(timing.db))))
  }
  if (typeof timing.total === 'number') {
    response.headers.set('X-Gateway-Total-Ms', String(Math.max(0, Math.round(timing.total))))
  }
  if (typeof timing.claim === 'number') {
    response.headers.set('X-Gateway-Claim-Ms', String(Math.max(0, Math.round(timing.claim))))
  }
  return response
}
