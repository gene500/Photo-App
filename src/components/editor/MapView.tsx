"use client";
import { useEffect, useRef, useState } from "react";
import { FakeMapPanel } from "./FakeMapPanel";
import { loadMapPanel, type MapPanelComponent } from "./load-map-panel";
import { MapNotice } from "./MapNotice";
import type { MapViewProps } from "./map-types";

/** How long "Loading map" shows before the preview takes its place; the download carries on behind it. */
const SLOW_MAP_MS = 15_000;

// The downloaded map code is kept for later visits. A failure is not, so the next visit asks for it again.
let downloaded: MapPanelComponent | null = null;

// Inlined at build time (NEXT_PUBLIC_*). Without a token the app stays usable via the offline preview.
const FAKE_MAP =
  process.env.NEXT_PUBLIC_MAP_FAKE === "1" || !process.env.NEXT_PUBLIC_MAPBOX_TOKEN;

export function MapView(props: MapViewProps) {
  // Set when the real map cannot start (no WebGL): the offline preview takes over so the stops stay usable.
  const [unavailable, setUnavailable] = useState(false);
  const [Panel, setPanel] = useState<MapPanelComponent | null>(() => downloaded);
  const [download, setDownload] = useState<"slow" | "failed" | null>(null);
  const previewRef = useRef<HTMLDivElement>(null);
  const wanted = !FAKE_MAP && props.mapAllowed !== false;

  useEffect(() => {
    if (!wanted || Panel) return;
    let live = true;
    const slow = setTimeout(() => setDownload("slow"), SLOW_MAP_MS);
    loadMapPanel().then(
      (loaded) => {
        clearTimeout(slow);
        downloaded = loaded;
        if (!live) return;
        // The preview is about to be replaced: focus inside it would otherwise be lost.
        if (previewRef.current?.contains(document.activeElement)) previewRef.current.closest("main")?.focus();
        setPanel(() => loaded);
      },
      () => {
        clearTimeout(slow);
        if (live) setDownload("failed");
      },
    );
    return () => {
      live = false;
      clearTimeout(slow);
    };
  }, [wanted, Panel]);

  // A paused budget shows the notice in every build; the plain preview alone is for builds that never had a real map.
  // Only the fake-map test build gets the preview's fixed view; every other use of the preview is framed on the trip.
  if (FAKE_MAP && props.mapAllowed !== false) return <FakeMapPanel {...props} testViewport={process.env.NEXT_PUBLIC_MAP_FAKE === "1"} />;
  const notice =
    props.mapAllowed === false ? `The map is paused for now to stay within this month's free usage, so a simple preview is shown${props.readOnly ? "" : " here and on shared links"}.`
    : unavailable ? "The map could not start on this device, so a simple preview is shown."
    : Panel ? null
    : download === "failed" ? "The map could not be downloaded, so a simple preview is shown. Reload the page to try again."
    : download === "slow" ? "The map is taking a long time to load, so a simple preview is shown for now."
    : null;
  if (notice) {
    return (
      <div ref={previewRef} className="relative h-full w-full">
        <FakeMapPanel {...props} />
        <MapNotice slot={props.noticeSlot}>{notice}</MapNotice>
      </div>
    );
  }
  if (!Panel) return <div className="flex h-full items-center justify-center text-sm text-muted">Loading map…</div>;
  return <Panel {...props} onUnavailable={() => setUnavailable(true)} />;
}
