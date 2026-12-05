import { beforeEach, describe, expect, it, vi } from "vitest";

const mapLoadState = vi.fn();
vi.mock("@/server/budget", () => ({ mapLoadState: () => mapLoadState() }));
vi.mock("@/server/session", () => ({ getCurrentUserId: vi.fn(async () => "user!one") }));
vi.mock("@/server/trips", () => ({ getTrip: vi.fn(async () => ({ id: "t1", name: "Trip", stops: [] })) }));
vi.mock("react-dom", () => ({ preconnect: vi.fn() }));
vi.mock("next/navigation", () => ({ notFound: vi.fn(), redirect: vi.fn() }));

import { verifyUsagePass } from "@/server/usage-pass";
import { getTrip } from "@/server/trips";
import TripPage from "./page";

type Props = { mapAllowed: boolean; mapUsageHigh: boolean; sharedMapOff: boolean };
async function editorProps(): Promise<Props> {
  const el = (await TripPage({ params: Promise.resolve({ id: "t1" }) } as never)) as { props: { children: { props?: Partial<Props> }[] } };
  // Find the editor by its map props, not by its position among the page's children.
  const editor = el.props.children.find((c) => c?.props && "mapAllowed" in c.props);
  if (!editor?.props) throw new Error("TripEditor element not found in the page output");
  return editor.props as Props;
}

describe("trip page map state", () => {
  beforeEach(() => mapLoadState.mockReset());

  it.each([
    ["ok", true, false, false],
    ["warn", true, true, false],
    ["shared-off", true, true, true],
    ["all-off", false, true, true],
  ] as const)("at %s: mapAllowed %s, banner %s, shared links off %s", async (state, allowed, high, sharedOff) => {
    mapLoadState.mockResolvedValue(state);
    expect(await editorProps()).toMatchObject({ mapAllowed: allowed, mapUsageHigh: high, sharedMapOff: sharedOff });
  });
});

describe("trip page loading", () => {
  it("reads the map state while the trip is still loading", async () => {
    mapLoadState.mockReset();
    mapLoadState.mockResolvedValue("ok");
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    vi.mocked(getTrip).mockImplementationOnce(async () => {
      await gate;
      return { id: "t1", name: "Trip", stops: [] } as never;
    });
    const page = editorProps();
    try {
      await vi.waitFor(() => expect(mapLoadState).toHaveBeenCalled(), { timeout: 2_000 });
    } finally {
      release();
      await page;
    }
  });
});

describe("trip page usage pass", () => {
  it("carries a valid signed pass for the map usage ping", async () => {
    mapLoadState.mockResolvedValue("ok");
    const el = (await TripPage({ params: Promise.resolve({ id: "t1" }) } as never)) as { props: { children: { props?: { pass?: string } }[] } };
    const pass = el.props.children.find((c) => c?.props && "pass" in c.props)?.props?.pass;
    expect(verifyUsagePass(pass)).toMatchObject({ ok: true, signedIn: true });
  });

  it("binds the pass to the viewing account by a keyed hash, never the raw user id (SEC-RB01-01)", async () => {
    mapLoadState.mockResolvedValue("ok");
    const el = (await TripPage({ params: Promise.resolve({ id: "t1" }) } as never)) as { props: { children: { props?: { pass?: string } }[] } };
    const pass = el.props.children.find((c) => c?.props && "pass" in c.props)?.props?.pass as string;
    const r = verifyUsagePass(pass);
    expect(r).toMatchObject({ ok: true, signedIn: true, userKey: expect.stringMatching(/^[A-Za-z0-9_-]{16}$/) });
    expect(pass).not.toContain("user!one");
    const again = el.props.children.find((c) => c?.props && "pass" in c.props)?.props?.pass as string;
    expect(verifyUsagePass(again)).toMatchObject({ userKey: r.ok ? r.userKey : "x" });
  });
});
