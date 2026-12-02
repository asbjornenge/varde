import type { IncomingMessage } from 'node:http'

/** A token bucket: `burst` at once, refilled at `perSecond`. */
export class Bucket {
  private tokens: number
  private at: number
  constructor(
    private burst: number,
    private perSecond: number,
    now = Date.now(),
  ) {
    this.tokens = burst
    this.at = now
  }
  take(now = Date.now()): boolean {
    this.tokens = Math.min(this.burst, this.tokens + ((now - this.at) / 1000) * this.perSecond)
    this.at = now
    if (this.tokens < 1) return false
    this.tokens--
    return true
  }
}

/** A bucket that allows `n` a minute. */
export const perMinute = (n: number) => new Bucket(n, n / 60)

/** The address a connection comes from. Behind a proxy the operator runs, the one the proxy reports. */
export function addressOf(req: IncomingMessage, trustProxy?: boolean): string {
  const forwarded = trustProxy ? String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim() : ''
  return forwarded || req.socket.remoteAddress || 'unknown'
}
