import { describe, expect, it } from "vitest";
import { loginUrl, safeCallbackPath } from "./safe-callback";

describe("safeCallbackPath", () => {
  it("accepts same-origin paths", () => {
    expect(safeCallbackPath("/trips/abc")).toBe("/trips/abc");
    expect(safeCallbackPath("/trips?x=1#y")).toBe("/trips?x=1#y");
  });
  it.each(["//evil.com", "/\\evil.com", "https://evil.com", "javascript:alert(1)", "trips", "", "/a\nb", "/login", "/signup?x=1", null, 5, "/" + "a".repeat(600)])(
    "rejects %j",
    (v) => expect(safeCallbackPath(v)).toBeNull(),
  );
  it("builds the login url", () => {
    expect(loginUrl("/trips/a b")).toBe("/login?callbackUrl=%2Ftrips%2Fa%20b");
    expect(loginUrl("//x")).toBe("/login");
  });
});

describe("safeCallbackPath non-ASCII", () => {
  it("refuses characters above printable ASCII (redirect() would throw on U+0100 and up)", () => {
    for (const raw of ["/Ā", "/trips/é", "/a​b", "/\u{1F600}"]) expect(safeCallbackPath(raw)).toBeNull();
    expect(safeCallbackPath("/trips/%C4%80")).toBe("/trips/%C4%80");
  });
});
