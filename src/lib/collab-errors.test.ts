import { describe, expect, it } from "vitest";
import { ApiError } from "./api-client";
import { collabError } from "./collab-errors";

describe("collabError", () => {
  it("speaks plainly for 403, 404, 409 and 429", () => {
    expect(collabError(new ApiError(403, "Only the trip's owner can do this"), "x")).toBe("Only the trip's owner can do this");
    expect(collabError(new ApiError(403, "Request failed (403)"), "x")).toBe("Only the trip's owner can do this.");
    expect(collabError(new ApiError(404, "Trip not found"), "x")).toMatch(/no longer available/);
    expect(collabError(new ApiError(409, "A trip can have at most 10 editors"), "x")).toBe("A trip can have at most 10 editors");
    expect(collabError(new ApiError(429, "Too many attempts. Try again later."), "x")).toBe("Too many attempts. Try again later.");
  });
  it("uses the fallback for something that is not an error", () => {
    expect(collabError("boom", "Couldn't do it")).toBe("Couldn't do it");
    expect(collabError(new Error("offline"), "x")).toBe("offline");
  });
});
