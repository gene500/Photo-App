import { hitShared } from "./shared-limit";

/**
 * Whether the app as a whole may still send a request (or `units` of them) to a free service; asking counts them. Call it
 * right before a real request, never for a cached answer. False once the ceiling is reached, and when the shared count
 * cannot be reached: the caller then behaves as when the service is down.
 */
export async function providerCallAllowed(name: "openmeteo-app" | "overpass-app" | "nps-app", units = 1): Promise<boolean> {
  return (await hitShared(name, "all", Date.now(), { failClosed: true, units })).ok;
}
