import { describe, expect, it } from "vitest";
import { pickMemberDrops } from "./trip-activity";

const row = (id: string, userId: string | null) => ({ id, userId });
const ids = (rows: { id: string }[]) => rows.map((r) => r.id);

describe("pickMemberDrops", () => {
  it("when every account has one row, drops the oldest overall", () => {
    const own = [row("1", "a"), row("2", "b"), row("3", "c")];
    expect(ids(pickMemberDrops(own, 1))).toEqual(["1"]);
    expect(ids(pickMemberDrops(own, 2))).toEqual(["1", "2"]);
  });

  it("drops the oldest row of the account with the most rows", () => {
    const own = [row("1", "a"), row("2", "b"), row("3", "b"), row("4", "c"), row("5", "b")];
    expect(ids(pickMemberDrops(own, 1))).toEqual(["2"]);
    expect(ids(pickMemberDrops(own, 2))).toEqual(["2", "3"]);
  });

  it("on a tie, takes the oldest row among the tied accounts", () => {
    const own = [row("1", "a"), row("2", "b"), row("3", "a"), row("4", "b")];
    expect(ids(pickMemberDrops(own, 1))).toEqual(["1"]);
    // after that a has one row and b has two, so b loses its oldest next
    expect(ids(pickMemberDrops(own, 2))).toEqual(["1", "2"]);
  });

  it("treats rows with a null userId (deleted accounts) as one group", () => {
    const own = [row("1", "a"), row("2", null), row("3", "b"), row("4", null)];
    expect(ids(pickMemberDrops(own, 1))).toEqual(["2"]);
  });

  it("never drops more than asked or than exist, and does not change its input", () => {
    const own = [row("1", "a"), row("2", "a")];
    expect(pickMemberDrops(own, 5)).toHaveLength(2);
    expect(pickMemberDrops(own, 0)).toEqual([]);
    expect(ids(own)).toEqual(["1", "2"]);
  });
});
