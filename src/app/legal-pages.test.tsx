import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import PrivacyPage from "@/app/privacy/page";
import TermsPage from "@/app/terms/page";

describe("legal pages", () => {
  it("renders the privacy policy with its key disclosures", () => {
    const html = renderToStaticMarkup(<PrivacyPage />);
    expect(html).toContain("Privacy Policy");
    expect(html).toContain("name and coordinates of that place");
    for (const term of ["Mapbox", "Open-Meteo", "Vercel Blob", "Sign out on all devices"]) expect(html).toContain(term);
    expect(html).toContain('href="/terms"');
  });

  it("discloses location use, Google sign-in, hike data sources, session storage and the suggestion cache", () => {
    const html = renderToStaticMarkup(<PrivacyPage />);
    for (const text of [
      "Start from my location",
      "only when it is within 500 km",
      "do not save it to your account, cache it, or write it to our logs",
      "Sign in with Google",
      "National Park Service",
      "session storage",
      "Photo-spot suggestions",
      "may show them again for up to about six and a half hours. A daily clean-up then deletes them, so they are normally gone within about a day and a half",
      "is kept in our database for 31 days, longer than any copy of the cookie can last",
      "removal is retried once a day for about a week; if that still fails the file stays until it is removed by hand",
      "no stop is added",
      "stored on your device only; a couple of values, the route focus for Optimize and the default time at a stop, are sent with the request that uses them",
    ]) expect(html).toContain(text);
  });

  it("says route links and routing use the stop or its parking spot, and that offline copies include parking spots", () => {
    const html = renderToStaticMarkup(<PrivacyPage />);
    expect(html).toContain("send the coordinates of your stops, or of their parking spots where a stop has one,");
    expect(html).not.toContain("send your stops&#x27; coordinates");
    expect(html).toContain("coordinates of stops or their parking spots for directions and route optimization");
    expect(html).toContain("offline copies of your trips (including their parking spots and trail lines; the most recent 20)");
  });

  it("says a stop may have a road end with a trail line, and what Mapbox and OpenStreetMap receive for it", () => {
    const html = renderToStaticMarkup(<PrivacyPage />);
    for (const text of ["the nearest road end for a stop far from any road", "the short trail line to the stop", "parking spots and road-end trail lines", "when OpenStreetMap has no mapped trail, the stop and its nearest road end for walking directions", "the area around that stop"]) expect(html).toContain(text);
    const terms = renderToStaticMarkup(<TermsPage />);
    expect(terms).toContain("the trail line drawn from a road end");
    expect(terms).toContain("trail data from OpenStreetMap contributors, Mapbox and the National Park Service");
  });

  it("legal pages are dated December 4, 2026", () => {
    expect(renderToStaticMarkup(<PrivacyPage />)).toContain("Last updated December 4, 2026");
    expect(renderToStaticMarkup(<TermsPage />)).toContain("Last updated December 4, 2026");
  });

  it("describes each account's share of the free services, the upload counter and the map image limits (F24)", () => {
    const html = renderToStaticMarkup(<PrivacyPage />);
    for (const text of ["each account&#x27;s share of the free weather, map-data and park services", "photo uploads", "last 24 hours", "100 map starts and 30 map images a day per share link", "30 map starts and 20 map images a day per signed-in account"]) expect(html).toContain(text);
    const terms = renderToStaticMarkup(<TermsPage />);
    expect(terms).toContain("new uploads are paused");
    expect(terms).toContain("for all users together and for each account");
  });

  it("describes the monthly map-image counts, what a share link past its map starts shows, and the owner's storage (F26)", () => {
    const html = renderToStaticMarkup(<PrivacyPage />);
    for (const text of ["(up to 300) and from each such network address (up to 1,000)", "told in the share panel", "while the month&#x27;s total of map starts is also running high"]) expect(html).toContain(text);
    const terms = renderToStaticMarkup(<TermsPage />);
    expect(terms).toContain("new uploads are paused for every account except the app owner&#x27;s");
    expect(terms).toContain("opening hours and park alerts");
    expect(terms).not.toContain("simply left out");
  });

  it("discloses what Mapbox keeps in the browser and sends, and no longer calls it anonymous (F22-D 1)", () => {
    const html = renderToStaticMarkup(<PrivacyPage />);
    for (const text of ["mapbox.eventData", "mapbox-tiles", "switched off the library&#x27;s optional performance reports", "Signing out does not remove them"]) expect(html).toContain(text);
    expect(html).not.toContain("anonymous");
  });

  it("says Google name and picture are not kept, and lists everything a share link shows without visited ticks (F22-D 2, 3)", () => {
    const html = renderToStaticMarkup(<PrivacyPage />);
    expect(html).toContain("the app does not keep them");
    for (const text of ["name, date and start time", "arrival times, light preference, priority, time planned there", "shot checklist including which items are ticked", "or which stops you have ticked visited", "If you only open a share link"]) expect(html).toContain(text);
    expect(html).not.toContain("so someone with the link can follow your progress");
  });

  it("covers the browser cache, server memory, server location, photo records and metadata, and the changes sentence (F22-D 5-8)", () => {
    const html = renderToStaticMarkup(<PrivacyPage />);
    for (const text of [
      "ordinary cache may keep some answers",
      "drive times between stops (with the stops&#x27; coordinates) for up to 12 hours",
      "region pdx1) run in the United States",
      "we also keep its file size, linked to your account, to enforce a limit of 2 GB",
      "may still carry those details; delete such a photo and upload it again",
      "When this policy changes, the date above changes.",
    ]) expect(html).toContain(text);
    expect(html).not.toContain("Material changes will be noted in the app");
  });

  it("describes the abuse-protection counters, the monthly address count, the usage pass and the sign-up code hash (A95-A98)", () => {
    const html = renderToStaticMarkup(<PrivacyPage />);
    for (const text of [
      "keyed one-way hash that changes every month",
      "not recorded for the app owner&#x27;s account or for people who only open a share link",
      "one-way code for that sign-in",
      "300 a day per IP address, and 40 per pass in 12 hours (5 for a pass from a shared trip page), and to 100 map starts and 30 map images a day per share link and 30 map starts and 20 map images a day per signed-in account",
      "a shared trip page&#x27;s pass carries only a one-way code of its link, and a signed-in page&#x27;s pass only a one-way code of your account",
      "is held only in the page (not in a cookie or in storage)",
      "kept for about 6 hours",
    ]) expect(html).toContain(text);
    expect(html).not.toContain("at most an hour) ends");
    expect(html).not.toContain("nothing about you or the trip");
  });

  it("renders the terms and links back to the privacy policy", () => {
    const html = renderToStaticMarkup(<TermsPage />);
    expect(html).toContain("Terms of Service");
    expect(html).toContain('href="/privacy"');
    expect(html).toContain("limited to 2 GB per account");
    expect(html).toContain("monthly limits for each account and each network");
    for (const text of ["Google&#x27;s own terms", "National Park Service", "Open-Meteo", "Using your location for Optimize is optional"]) expect(html).toContain(text);
  });

  it("both pages start with a skip link to the main content", () => {
    for (const page of [<PrivacyPage key="p" />, <TermsPage key="t" />]) {
      const html = renderToStaticMarkup(page);
      expect(html).toContain('href="#main-content"');
      expect(html).toContain('id="main-content"');
    }
  });
});
