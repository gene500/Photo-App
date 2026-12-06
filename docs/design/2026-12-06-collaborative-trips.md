# Collaborative trips (A115-A117), design

Owner decisions (2026-12-06): editors can add and delete stops; invites work by email and by link; photos are ignored for now (photo routes stay owner-only); members see each other's name and email.

## Roles
- **owner** (`Trip.userId`, unchanged): everything, plus delete trip, share link, invites, removing members.
- **editor**: read the trip; add, edit, delete, reorder and optimize stops; edit shot list and stop fields; edit trip name, date and start time. Cannot delete the trip, change the share link, invite, or remove others. Can leave.
- No viewer role (the read-only share link already exists).

## Data
- `TripMember(id, tripId, userId, role "editor", createdAt, invitedById)`; unique `(tripId, userId)`; cascade with the trip and with the user. At most 10 members per trip.
- `TripInvite(id, tripId, tokenHash, email?, createdById, createdAt, expiresAt, maxUses, uses)`; `email` set = only the signed-in account with that email (case-insensitive) can accept; by id from the trips list only an account that signed in with Google (its email is Google-verified), while any other account with that email must use the link token (security review, fixed); `email` null = anyone with the link, up to `maxUses` (default 5) before `expiresAt` (default 7 days). The token is 32 random bytes shown once; only its hash is stored. No email is sent (no mail provider): the owner shares the link themselves, and an email invite also appears under "Invitations" on a Google-signed-in invited account's trips list (trip name and inviter's display name only). Removing a member cancels the trip's open invitations.
- `User.name String?` (display name, settings page; shown as the email's part before "@" when empty). Members see each other's name and email.

## Rules
- One helper (`src/server/trip-access.ts`) resolves `{role}` for (userId, tripId); every trip, stop, optimize and related route and server function uses it instead of `where: { userId }`. No access = 404, same as today.
- Owned-trip limit (`MAX_TRIPS_PER_USER`) counts owned trips only.
- Per-account limits (weather, Overpass, NPS, Mapbox) count against the account that acts.
- Owner deletes account: their trips (and memberships) are deleted. Member deletes account: only memberships go.
- Photos: routes unchanged (uploader only).
- Stale saves: the existing stale-write guards (trip `updatedAt`, stop order) answer "changed by someone else, reload".

## Tasks
- **A115** access control and invites (server only): schema and migration, trip-access helper, converting routes, invite routes (create, list, revoke, accept, decline, remove member, leave), tests.
- **A116** editing safety: stale-save handling for editors, background refresh every few seconds while the editor is open, "last edited by" on stops, small activity list.
- **A117** screens and rules: members and invite dialogs, Invitations on the trips list, name in settings, privacy and terms wording, account deletion, quotas.
- Then SEC (also scanners, fuzzing, full access matrix and build-output scan, see HANDOFF; owner, one time, 2026-12-06: 10 passes for common issues, 15 for less common ones, 15 attack passes of different kinds, with dedicated review of access control, invite tokens and unverified emails) and FINAL.
