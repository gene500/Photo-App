// Kept apart from http.ts (which imports the session, next-auth and Prisma) so the proxy and the rate limiter can throw it without pulling those into their bundle.
export class HttpError extends Error {
  readonly status: number;
  /** Seconds for a Retry-After header (429 responses). */
  readonly retryAfter?: number;
  /** A short code the client can act on, sent with the message. */
  readonly reason?: string;
  /** True for a 429 that is an app-wide ceiling or monthly allowance, not one account's own limit: it is not counted as that account's abuse. */
  readonly appWide: boolean;
  constructor(status: number, message: string, retryAfter?: number, reason?: string, appWide = false) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.retryAfter = retryAfter;
    this.reason = reason;
    this.appWide = appWide;
  }
}
