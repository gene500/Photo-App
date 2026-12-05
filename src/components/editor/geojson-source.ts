import type { FeatureCollection } from "geojson";
import type mapboxgl from "mapbox-gl";

// What each live source was last given. Keyed by the source object, so a style reload (which makes new sources) starts afresh.
const sent = new WeakMap<object, string>();

/**
 * Adds the GeoJSON source or updates its data, skipping the update (a re-serialise and re-tile in Mapbox's worker) when the
 * source already holds exactly this data and its layer exists. A missing layer or a new source always gets the data.
 */
export function ensureGeoJsonSource(map: mapboxgl.Map, id: string, layerId: string, data: FeatureCollection, extra: { attribution?: string } = {}) {
  const signature = JSON.stringify(data);
  let source = map.getSource(id) as mapboxgl.GeoJSONSource | undefined;
  if (!source) {
    map.addSource(id, { type: "geojson", data, ...extra });
    source = map.getSource(id) as mapboxgl.GeoJSONSource | undefined;
  } else if (!map.getLayer(layerId) || sent.get(source) !== signature) {
    source.setData(data);
  }
  if (source) sent.set(source, signature);
}
