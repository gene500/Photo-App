// @vitest-environment jsdom
import { act, render, screen } from "@testing-library/react";
import { useEffect, type ComponentType } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MapViewProps } from "./map-types";

type Panel = ComponentType<MapViewProps & { onUnavailable?: () => void }>;

/** Stands in for the download of the real map's code. */
const loadMapPanel = vi.fn<() => Promise<Panel>>();
vi.mock("./load-map-panel", () => ({ loadMapPanel: () => loadMapPanel() }));

function Failing({ onUnavailable }: { onUnavailable?: () => void }) {
  useEffect(() => { onUnavailable?.(); }, [onUnavailable]);
  return <div data-testid="real-map" />;
}
const Working = () => <div data-testid="real-map" />;

const view = <MapViewHolder />;
let Loaded: typeof import("./MapView").MapView;
function MapViewHolder() {
  return <Loaded stops={[]} routeGeometry={null} onMapClick={vi.fn()} onStopClick={vi.fn()} />;
}
async function realMapBuild(token = "pk.test", fake = "") {
  vi.stubEnv("NEXT_PUBLIC_MAPBOX_TOKEN", token);
  vi.stubEnv("NEXT_PUBLIC_MAP_FAKE", fake);
  Loaded = (await import("./MapView")).MapView;
}
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

describe("MapView", () => {
  beforeEach(() => { loadMapPanel.mockReset().mockResolvedValue(Working); });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.resetModules(); });

  it("swaps in the offline preview with a notice when the real map cannot start", async () => {
    loadMapPanel.mockResolvedValue(Failing);
    await realMapBuild();
    render(view);
    expect(await screen.findByText(/map could not start/i)).toBeTruthy();
    expect(screen.getByTestId("map")).toBeTruthy(); // FakeMapPanel
    expect(screen.queryByTestId("real-map")).toBeNull();
  });

  it("shows the preview and a notice when the map code cannot be downloaded (F21-62)", async () => {
    loadMapPanel.mockRejectedValue(new Error("Loading chunk failed"));
    await realMapBuild();
    render(view);
    expect(await screen.findByText(/map could not be downloaded.*reload the page/i)).toBeTruthy();
    expect(screen.getAllByRole("status")).toHaveLength(1);
    expect(screen.getByTestId("map")).toBeTruthy();
  });

  it("asks for the map code again on the next visit after a failed download (F21-62)", async () => {
    loadMapPanel.mockRejectedValueOnce(new Error("Loading chunk failed"));
    await realMapBuild();
    const first = render(view);
    await screen.findByText(/map could not be downloaded/i);
    first.unmount();
    render(view);
    expect(await screen.findByTestId("real-map")).toBeTruthy();
    expect(loadMapPanel).toHaveBeenCalledTimes(2);
  });

  it("uses the already downloaded map straight away on a later visit", async () => {
    await realMapBuild();
    const first = render(view);
    await screen.findByTestId("real-map");
    first.unmount();
    render(view);
    expect(screen.getByTestId("real-map")).toBeTruthy();
    expect(loadMapPanel).toHaveBeenCalledTimes(1);
  });

  it("shows the preview while a download hangs, and swaps in the real map if it arrives (F21-67)", async () => {
    vi.useFakeTimers();
    let arrive!: (p: Panel) => void;
    loadMapPanel.mockReturnValue(new Promise<Panel>((resolve) => { arrive = resolve; }));
    await realMapBuild();
    render(view);
    await wait(14_000);
    expect(screen.getByText("Loading map…")).toBeTruthy();
    expect(screen.queryByRole("status")).toBeNull();
    await wait(1_000);
    expect(screen.queryByText("Loading map…")).toBeNull();
    expect(screen.getByText(/map is taking a long time to load/i)).toBeTruthy();
    expect(screen.getByTestId("map")).toBeTruthy();
    await act(async () => { arrive(Working); });
    expect(screen.getByTestId("real-map")).toBeTruthy();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("changes the slow notice to the download one if the hung request then fails (F21-67)", async () => {
    vi.useFakeTimers();
    let fail!: (e: Error) => void;
    loadMapPanel.mockReturnValue(new Promise<Panel>((_resolve, reject) => { fail = reject; }));
    await realMapBuild();
    render(view);
    await wait(15_000);
    await act(async () => { fail(new Error("timeout")); });
    expect(screen.getByText(/map could not be downloaded/i)).toBeTruthy();
    expect(screen.getAllByRole("status")).toHaveLength(1);
  });

  it("keeps focus on the page when the real map replaces a focused part of the preview (F21-67)", async () => {
    vi.useFakeTimers();
    let arrive!: (p: Panel) => void;
    loadMapPanel.mockReturnValue(new Promise<Panel>((resolve) => { arrive = resolve; }));
    await realMapBuild();
    render(
      <main tabIndex={-1}>
        <Loaded stops={[{ id: "a", order: 0, name: "Alpha", lat: 1, lng: 1 } as MapViewProps["stops"][number]]} routeGeometry={null} onMapClick={vi.fn()} onStopClick={vi.fn()} />
      </main>,
    );
    await wait(15_000);
    const marker = screen.getAllByRole("button")[0];
    act(() => marker.focus());
    expect(document.activeElement).toBe(marker);
    await act(async () => { arrive(Working); });
    expect(document.activeElement).toBe(screen.getByRole("main"));
  });

  // The notice must clear the trip panel (and, in the editor, the search field), not sit centred on the whole window (F21-65).
  it("keeps a notice to the right of the trip panel where no place is given for it", async () => {
    await realMapBuild();
    render(<Loaded mapAllowed={false} stops={[]} routeGeometry={null} onMapClick={vi.fn()} onStopClick={vi.fn()} />);
    const holder = screen.getByRole("status").parentElement!.className.split(" ");
    expect(holder).toEqual(expect.arrayContaining(["inset-x-12", "lg:left-[25.25rem]", "short-landscape:left-[calc(clamp(17.5rem,40%,23.75rem)+0.75rem)]"]));
    expect(screen.getByRole("status").className).not.toContain("left-1/2");
  });

  it("puts a notice in the place the editor gives for it, under the search field (F21-65)", async () => {
    await realMapBuild();
    const slot = document.body.appendChild(document.createElement("div"));
    const blank = { stops: [], routeGeometry: null, onMapClick: vi.fn(), onStopClick: vi.fn(), mapAllowed: false };
    const { rerender, unmount } = render(<Loaded {...blank} noticeSlot={null} />);
    expect(screen.queryByRole("status")).toBeNull(); // the place is not on the page yet
    rerender(<Loaded {...blank} noticeSlot={slot} />);
    expect(slot.contains(screen.getByRole("status"))).toBe(true);
    unmount();
    slot.remove();
  });

  it.each([
    ["fake map flag", "pk.test", "1"],
    ["no token", "", ""],
  ])("shows the paused notice, once, in a build with the %s when the map is not allowed (F20-05)", async (_name, token, fake) => {
    await realMapBuild(token, fake);
    render(<Loaded mapAllowed={false} stops={[]} routeGeometry={null} onMapClick={vi.fn()} onStopClick={vi.fn()} />);
    expect(screen.getAllByRole("status")).toHaveLength(1);
    expect(screen.getByText(/map is paused for now/i)).toBeTruthy();
    expect(screen.getByTestId("map")).toBeTruthy();
  });

  it.each([
    ["fake map flag", "pk.test", "1"],
    ["no token", "", ""],
  ])("shows no notice in a build with the %s when the map is allowed", async (_name, token, fake) => {
    await realMapBuild(token, fake);
    render(view);
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByTestId("map")).toBeTruthy();
    expect(loadMapPanel).not.toHaveBeenCalled();
  });

  it("shows the offline preview with a budget note, and never loads the real map, when the map is not allowed", async () => {
    await realMapBuild();
    render(<Loaded mapAllowed={false} stops={[]} routeGeometry={null} onMapClick={vi.fn()} onStopClick={vi.fn()} />);
    expect(screen.getByText(/map is paused for now/i)).toBeTruthy();
    expect(screen.getByTestId("map")).toBeTruthy();
    expect(screen.queryByTestId("real-map")).toBeNull();
    expect(loadMapPanel).not.toHaveBeenCalled();
  });

  // The fixed viewport belongs to the fake-map test build alone; everyone else gets a preview of their own trip (T20.03).
  const edinburgh = [{ id: "a", order: 0, name: "Alpha", lat: 55.95, lng: -3.19, access: null } as unknown as MapViewProps["stops"][number]];
  const markerLeft = () => parseFloat(screen.getByRole("button", { name: "Stop 1: Alpha" }).style.left);
  const preview = (extra: Partial<MapViewProps> = {}) => <Loaded stops={edinburgh} routeGeometry={null} onMapClick={vi.fn()} onStopClick={vi.fn()} {...extra} />;

  it.each([
    ["the map is paused", "pk.test", "", false],
    ["the map is paused in the fake-map build", "pk.test", "1", false],
    ["there is no token", "", "", true],
  ])("frames the preview on the trip when %s", async (_name, token, fake, allowed) => {
    await realMapBuild(token, fake);
    render(preview({ mapAllowed: allowed }));
    expect(markerLeft()).toBeCloseTo(50, 0);
    expect(screen.queryByRole("button", { name: "Zoom to fit all stops" })).toBeNull();
  });

  it.each([
    ["the map code cannot be downloaded", () => loadMapPanel.mockRejectedValue(new Error("Loading chunk failed")), /could not be downloaded/i],
    ["the map cannot start", () => loadMapPanel.mockResolvedValue(Failing), /could not start/i],
  ])("frames the preview on the trip when %s", async (_name, arrange, notice) => {
    arrange();
    await realMapBuild();
    render(preview());
    await screen.findByText(notice);
    expect(markerLeft()).toBeCloseTo(50, 0);
  });

  it("keeps the fixed viewport in the fake-map test build", async () => {
    await realMapBuild("pk.test", "1");
    render(preview());
    expect(markerLeft()).toBeGreaterThan(100);
    expect(screen.getByRole("button", { name: "Zoom to fit all stops" })).toBeTruthy();
  });

  it("tells the owner that a paused map is paused on shared links too, and tells a viewer only about their page (T20.03)", async () => {
    await realMapBuild();
    const owner = render(preview({ mapAllowed: false }));
    expect(screen.getByRole("status").textContent).toBe("The map is paused for now to stay within this month's free usage, so a simple preview is shown here and on shared links.");
    owner.unmount();
    render(preview({ mapAllowed: false, readOnly: true }));
    expect(screen.getByRole("status").textContent).toBe("The map is paused for now to stay within this month's free usage, so a simple preview is shown.");
  });
});
