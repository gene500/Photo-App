/**
 * Hands the page's signed usage pass (see server/usage-pass.ts) to the browser, where sendUsagePing reads it. It is plain
 * markup rendered by the server, so it is there before any map code runs.
 */
export function UsagePass({ pass }: { pass: string }) {
  return <div hidden data-usage-pass={pass} />;
}
