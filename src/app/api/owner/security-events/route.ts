import { isOwner } from "@/server/budget";
import { prisma } from "@/server/db";
import { handle, HttpError, refuseCrossSite, requireUserId } from "@/server/http";
import { enforceLimit } from "@/server/rate-limit";
import { SECURITY_EVENT_KINDS } from "@/server/security-events";

const DAY = 24 * 60 * 60 * 1000;

/**
 * Suspicious-activity notes for the app owner: the newest 100 events and how many of each kind in the last 24 hours and
 * 7 days. Everyone who is signed in but is not the owner gets a 404 with the plain {"error":"Not found"} body (the same as an unknown /api path); signed out is 401. This does not hide that the route exists (Next's own 404 for a missing route looks different, and the code is public); it only keeps non-owners from learning anything else.
 */
export const GET = handle(async (req: Request) => {
  refuseCrossSite(req);
  const userId = await requireUserId();
  // The owner check comes first, so a non-owner is never counted against this route's own limit and sees only the 404.
  if (!(await isOwner(userId))) throw new HttpError(404, "Not found");
  enforceLimit("owner-security-events", userId);
  const now = Date.now();
  const [events, recent] = await Promise.all([
    prisma.securityEvent.findMany({ orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 100, select: { id: true, kind: true, detail: true, createdAt: true } }),
    prisma.securityEvent.findMany({ where: { createdAt: { gte: new Date(now - 7 * DAY) } }, select: { kind: true, createdAt: true } }),
  ]);
  const zero = () => Object.fromEntries(SECURITY_EVENT_KINDS.map((k) => [k, 0])) as Record<(typeof SECURITY_EVENT_KINDS)[number], number>;
  const last24h = zero();
  const last7d = zero();
  for (const r of recent) {
    if (!(r.kind in last7d)) continue;
    last7d[r.kind as keyof typeof last7d]++;
    if (r.createdAt.getTime() >= now - DAY) last24h[r.kind as keyof typeof last24h]++;
  }
  return Response.json(
    { events: events.map((e) => ({ id: e.id, kind: e.kind, detail: e.detail, at: e.createdAt.toISOString() })), counts: { last24h, last7d } },
    { headers: { "Cache-Control": "private, no-store" } },
  );
});
