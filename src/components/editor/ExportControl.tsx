"use client";

import { HeaderButtonLabel } from "./HeaderButtonLabel";
import { btnGhost, card } from "@/components/ui/styles";
import { appleMapsUrls, buildGpx, googleMapsUrl, gpxFileName, type ExportStop } from "@/lib/export";
import type { LngLat } from "@/lib/types";
import { DownloadDialog } from "@/components/itinerary/DownloadDialog";
import { MAP_LIMIT_NOTE, useItineraryDownload } from "@/components/itinerary/use-itinerary-download";
import { useSettings } from "@/components/settings/SettingsProvider";
import { buildItinerary, itineraryFileName, type ItineraryStopSource } from "@/lib/itinerary";
import type { TrailLine } from "@/lib/trail-lines";
import { saveBlob } from "@/lib/save-blob";
import { SHORT_SCREEN_POPOVER, usePopover } from "./use-popover";

type Props = {
  tripName: string;
  /** Trip date ("YYYY-MM-DD"); names the file when the trip name has no usable characters. */
  plannedDate?: string;
  stops: ExportStop[];
  /** Driven route line, when one is loaded; becomes the GPX track. */
  route: LngLat[] | null;
  /** When given, the menu offers "Download PDF" built from this. */
  pdf?: { departAt: Date | null; totalDistanceM: number | null; totalDurationS: number | null; stops: ItineraryStopSource[]; /** Road-end trails drawn on the PDF map. */ trails?: TrailLine[] };
};

const item = "block w-full rounded-lg px-3 py-2 text-left text-sm hover:bg-hover focus-visible:outline-2 focus-visible:outline-accent-strong";

/** "Export" button with a small menu: PDF itinerary download, GPX download and Apple / Google Maps directions. Needs 2+ stops. */
export function ExportControl({ tripName, plannedDate, stops, route, pdf }: Props) {
  const { open, setOpen, close, toggle, rootRef, triggerRef, panelRef, panelId } = usePopover();
  const { settings } = useSettings();
  const download = useItineraryDownload();
  const enough = stops.length >= 2;
  if (open && !enough) setOpen(false); // stops were removed while the menu was open
  const google = googleMapsUrl(stops);
  const apple = appleMapsUrls(stops);

  function downloadGpx() {
    const blob = new Blob([buildGpx({ name: tripName, stops, route })], { type: "application/gpx+xml" });
    saveBlob(blob, gpxFileName(tripName, plannedDate));
    close();
  }

  function downloadPdf() {
    if (!pdf) return;
    download.prepare(async () => {
      // The PDF code is only needed here; a failed load shows the dialog's retry like any other failure.
      const { createItineraryPdf, loadWeatherLines, mapTokenFromEnv } = await import("@/lib/itinerary-download");
      const weather = await loadWeatherLines({ stops: pdf.stops, unit: settings.distanceUnit });
      const input = buildItinerary({
        tripName,
        plannedDate: plannedDate ?? "",
        departAt: pdf.departAt,
        totalDistanceM: pdf.totalDistanceM,
        totalDurationS: pdf.totalDurationS,
        stops: pdf.stops,
        weather,
        note: pdf.stops.length >= 2 && pdf.stops.every((s) => s.arrival === null) ? "Arrival times are unavailable because the route has not been calculated." : null,
        timeFormat: settings.timeFormat,
        distanceUnit: settings.distanceUnit,
      });
      let note: string | undefined;
      const blob = await createItineraryPdf({ onMapLimit: () => { note = MAP_LIMIT_NOTE; }, input, geometry: route ?? [], stops: stops.map((s) => ({ lat: s.lat, lng: s.lng })), token: mapTokenFromEnv(), trails: pdf.trails ?? [] });
      return { blob, fileName: itineraryFileName(tripName, plannedDate), note };
    });
    close(); // the dialog takes over; it hands focus back to this trigger when it closes
  }

  return (
    <div ref={rootRef} className="shrink-0">
      <button
        ref={triggerRef}
        type="button"
        onClick={toggle}
        disabled={!enough}
        aria-expanded={open && enough}
        aria-controls={open && enough ? panelId : undefined}
        aria-label="Export"
        title={enough ? "Export" : "Add 2 stops to export"}
        className={`${btnGhost} disabled:opacity-50`}
      >
        <HeaderButtonLabel icon="export">Export</HeaderButtonLabel>
      </button>
      <DownloadDialog download={download} />
      {open && enough && (
        <div ref={panelRef} id={panelId} role="group" aria-label="Export trip" className={`absolute right-0 top-full z-20 mt-1 w-56 max-w-full p-1 ${SHORT_SCREEN_POPOVER} ${card}`}>
          {pdf && (
            <button type="button" onClick={downloadPdf} className={item}>Download PDF</button>
          )}
          <button type="button" onClick={downloadGpx} className={item}>Download GPX</button>
          {apple?.map((a) => (
            <a key={a.url} href={a.url} onClick={() => close()} target="_blank" rel="noopener noreferrer" className={item}>
              Open in Apple Maps{a.label && ` (${a.label})`}
            </a>
          ))}
          {google?.map((g) => (
            <a key={g.url} href={g.url} onClick={() => close()} target="_blank" rel="noopener noreferrer" className={item}>
              Open in Google Maps{g.label && ` (${g.label})`}
            </a>
          ))}
        </div>
      )}
    </div>
  );
}
