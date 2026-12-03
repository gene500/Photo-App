import type { ComponentType } from "react";
import type { MapViewProps } from "./map-types";

export type MapPanelComponent = ComponentType<MapViewProps & { onUnavailable?: () => void }>;

/** Downloads the real map's code (mapbox-gl and its styles). A failed download is not remembered, so the next call asks again. */
export const loadMapPanel = (): Promise<MapPanelComponent> => import("./MapPanel").then((m) => m.default);
