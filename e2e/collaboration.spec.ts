import { expect, test, type Browser, type Page } from "@playwright/test";
import { signUp } from "./helpers";

// A117. NOT RUN when written (the author could not start servers or browsers): read it against the app before trusting it.
// Assumes the desktop project (People is a header popover), fake externals, and signUp()'s fixed test password
// ("correct-horse-battery", which is not the fake breached password "breached-password-for-tests").

/** A second, separate browser (own cookies) with a fresh account, on the trips list. Returns the page, the context's close and the email. */
async function person(browser: Browser, prefix: string) {
  const context = await browser.newContext();
  const page = await context.newPage();
  const email = await signUp(page, prefix);
  return { page, email, close: () => context.close(), name: email.split("@")[0]! };
}

/** The owner's trip with one stop, made through the API (the page is opened by the caller). */
async function ownerTrip(page: Page, stopName: string) {
  const res = await page.request.post("/api/trips", { data: { name: "Shared coast", plannedDate: "2026-07-01" } });
  expect(res.status()).toBe(201);
  const tripId = (await res.json()).trip.id as string;
  const added = await page.request.post(`/api/trips/${tripId}/stops`, { data: { name: stopName, lat: 36.5, lng: -120.5, source: "manual" } });
  expect(added.status()).toBe(201);
  return { tripId, stopId: (await added.json()).stop.id as string };
}

const openPeople = async (page: Page) => {
  await page.getByRole("button", { name: "People", exact: true }).click();
  const panel = page.getByRole("group", { name: "People on this trip" });
  await expect(panel).toBeVisible();
  return panel;
};

test("owner invites by email, the other account accepts, edits a stop, and the owner sees it", async ({ page, browser }) => {
  await signUp(page, "e2e-collab-owner");
  const { tripId, stopId } = await ownerTrip(page, "Alpha view");
  const editor = await person(browser, "e2e-collab-ed");
  try {
    await page.goto(`/trips/${tripId}`);
    await expect(page.getByTestId("stop-row")).toHaveCount(1);
    let panel = await openPeople(page);
    await panel.getByLabel("Invite by email").fill(editor.email);
    await panel.getByRole("button", { name: "Invite", exact: true }).click();
    await expect(panel.getByText(`Invited ${editor.email}.`)).toBeVisible();
    await expect(panel.getByRole("button", { name: `Revoke invitation for ${editor.email}` })).toBeVisible();

    // A password account's email is not verified, so it is shown no email invitation and cannot take it by id (only a Google account can).
    await editor.page.goto("/trips");
    await expect(editor.page.getByRole("region", { name: "Invitations" })).toHaveCount(0);
    expect(((await (await editor.page.request.get("/api/invites")).json()) as { invitations: unknown[] }).invitations).toEqual([]);
    // It joins with a link instead.
    const link = await page.request.post(`/api/trips/${tripId}/invites`, { data: {} });
    expect(link.status()).toBe(201);
    const linkToken = (await link.json()).token as string;
    const joined = await editor.page.request.post("/api/invites/accept", { data: { token: linkToken } });
    expect(joined.status()).toBe(200);
    await editor.page.goto(`/trips/${tripId}`);
    await expect(editor.page.getByTestId("stop-row")).toHaveCount(1);

    // An editor sees the people and Leave, but not Share, nor any invite or remove controls.
    await expect(editor.page.getByRole("button", { name: "Share", exact: true })).toHaveCount(0);
    const editorPanel = await openPeople(editor.page);
    await expect(editorPanel.getByText("Owner", { exact: true })).toBeVisible();
    await expect(editorPanel.getByText(editor.email)).toBeVisible();
    await expect(editorPanel.getByLabel("Invite by email")).toHaveCount(0);
    await expect(editorPanel.getByRole("button", { name: "Create invite link" })).toHaveCount(0);
    await expect(editorPanel.getByRole("button", { name: /^Remove / })).toHaveCount(0);
    await expect(editorPanel.getByRole("button", { name: "Leave this trip" })).toBeVisible();
    await editor.page.keyboard.press("Escape");
    await expect(editorPanel).toHaveCount(0);
    // The trips list marks it as shared and offers no Delete for it.
    await editor.page.goto("/trips");
    await expect(editor.page.getByTestId("shared-badge")).toContainText("Shared with you");
    await expect(editor.page.getByRole("button", { name: /^Delete / })).toHaveCount(0);

    // The editor renames the stop (an editor may change stops).
    const patched = await editor.page.request.patch(`/api/stops/${stopId}`, { data: { name: "Renamed by editor" } });
    expect(patched.status()).toBe(200);

    // The owner's page was opened before anyone joined, so it did not poll: a reload shows the change, the name and the list.
    await page.reload();
    await expect(page.getByTestId("stop-row").filter({ hasText: "Renamed by editor" })).toBeVisible();
    await page.getByTestId("stop-row").getByRole("button", { name: "1. Renamed by editor" }).click();
    await expect(page.getByRole("dialog", { name: "Edit Renamed by editor" }).getByTestId("last-changed-by")).toContainText(`Last changed by ${editor.name}`);
    await page.getByRole("dialog", { name: "Edit Renamed by editor" }).getByRole("button", { name: "Close" }).click();
    panel = await openPeople(page);
    await expect(panel.getByText(editor.email)).toBeVisible();
    await expect(panel.getByRole("button", { name: /^Remove / })).toBeVisible(); // the owner can remove
    await panel.getByRole("button", { name: "Recent changes" }).click();
    await expect(panel.getByRole("list", { name: "Recent changes" })).toContainText(`${editor.name} changed`);

    // The owner removes the editor: the trip is not found for them any more.
    await panel.getByRole("button", { name: `Remove ${editor.name}` }).click();
    await panel.getByRole("button", { name: `Yes, remove ${editor.name}` }).click();
    await expect(panel.getByText(`${editor.name} was removed.`)).toBeVisible();
    const gone = await editor.page.goto(`/trips/${tripId}`);
    expect(gone?.status()).toBe(404);
    // The old link cannot bring them back: removal is not undone by a link that was already used.
    const again = await editor.page.request.post("/api/invites/accept", { data: { token: linkToken } });
    expect(again.status()).not.toBe(200);
    expect((await editor.page.request.get(`/api/trips/${tripId}`)).status()).toBe(404);
  } finally {
    await editor.close();
  }
});

test("an invite link: shown once with a warning, joins a second account, and stops working once revoked", async ({ page, browser }) => {
  await signUp(page, "e2e-collab-link-owner");
  const { tripId } = await ownerTrip(page, "Link stop");
  const joiner = await person(browser, "e2e-collab-joiner");
  const late = await person(browser, "e2e-collab-late");
  const visitor = await browser.newContext();
  try {
    await page.goto(`/trips/${tripId}`);
    const panel = await openPeople(page);
    await panel.getByRole("button", { name: "Create invite link" }).click();
    await expect(panel.getByText(/Anyone with this link can join this trip until it expires or runs out/)).toBeVisible();
    const url = await panel.getByLabel("Invite link", { exact: true }).inputValue();
    expect(url).toMatch(/\/invite\/[A-Za-z0-9_-]{43}$/);
    await expect(panel.getByText(/Link, 0 of 5 used/)).toBeVisible();
    await panel.getByRole("button", { name: "Done" }).click();
    await expect(panel.getByLabel("Invite link", { exact: true })).toHaveCount(0); // never shown again

    // Signed out: sent to log in, with the invite as the place to come back to.
    const anon = await visitor.newPage();
    await anon.goto(url);
    await expect(anon).toHaveURL(/\/login\?callbackUrl=%2Finvite%2F/);

    // Signed in: nothing about the trip until Join is pressed, then the trip opens.
    await joiner.page.goto(url);
    await expect(joiner.page.getByRole("heading", { name: "Join this trip" })).toBeVisible();
    await expect(joiner.page.getByText("Shared coast")).toHaveCount(0);
    await joiner.page.getByRole("button", { name: "Join this trip" }).click();
    await expect(joiner.page).toHaveURL(new RegExp(`/trips/${tripId}$`));

    // The owner revokes the link: the next account gets the one friendly message, with no reason.
    await panel.getByRole("button", { name: "Revoke invite link" }).click();
    await expect(panel.getByText("Invitation revoked.")).toBeVisible();
    await late.page.goto(url);
    await late.page.getByRole("button", { name: "Join this trip" }).click();
    const lateAlert = late.page.getByRole("alert").filter({ hasText: "This invitation can't be used" });
    await expect(lateAlert).toBeVisible();
    await expect(lateAlert).not.toContainText(/expired|revoked|used up/i);
  } finally {
    await joiner.close();
    await late.close();
    await visitor.close();
  }
});

test("a stranger gets not-found for someone else's trip, and an editor cannot use the owner's controls", async ({ page, browser }) => {
  await signUp(page, "e2e-collab-private-owner");
  const { tripId } = await ownerTrip(page, "Private stop");
  const stranger = await person(browser, "e2e-collab-stranger");
  try {
    const res = await stranger.page.goto(`/trips/${tripId}`);
    expect(res?.status()).toBe(404);
    for (const path of [`/api/trips/${tripId}`, `/api/trips/${tripId}/activity`, `/api/trips/${tripId}/invites`]) {
      expect((await stranger.page.request.get(path)).status()).toBe(404);
    }
    expect((await stranger.page.request.post(`/api/trips/${tripId}/invites`, { data: {} })).status()).toBe(404);
    // A made-up invite page token: one message, no clue whether anything exists.
    await stranger.page.goto(`/invite/${"A".repeat(43)}`);
    await stranger.page.getByRole("button", { name: "Join this trip" }).click();
    await expect(stranger.page.getByRole("alert").filter({ hasText: "This invitation can't be used" })).toBeVisible();
  } finally {
    await stranger.close();
  }
});
