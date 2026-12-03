import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const { NotFound } = vi.hoisted(() => ({ NotFound: class extends Error {} }));
vi.mock("@vercel/blob", () => ({ put: vi.fn(), get: vi.fn(), del: vi.fn(), head: vi.fn(), BlobNotFoundError: NotFound }));

import { head } from "@vercel/blob";
import { storedPhotoSize } from "./photos";

const NAME = "11111111-1111-4111-8111-111111111111.jpg";
const URL_ = `/api/uploads/${NAME}`;

describe("storedPhotoSize", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
    rmSync(process.env.UPLOAD_DIR!, { recursive: true, force: true });
  });

  it("reads the size of a file on disk, and 0 for one that is not there", async () => {
    mkdirSync(process.env.UPLOAD_DIR!, { recursive: true });
    writeFileSync(path.join(process.env.UPLOAD_DIR!, NAME), "12345");
    expect(await storedPhotoSize(URL_)).toBe(5);
    rmSync(path.join(process.env.UPLOAD_DIR!, NAME));
    expect(await storedPhotoSize(URL_)).toBe(0);
  });

  it("is 0 for an address that is not one of our stored photos", async () => {
    expect(await storedPhotoSize("https://example.com/x.jpg")).toBe(0);
    expect(await storedPhotoSize("/api/uploads/../x.jpg")).toBe(0);
  });

  it("asks Blob for the size", async () => {
    vi.stubEnv("BLOB_READ_WRITE_TOKEN", "test-token");
    vi.mocked(head).mockResolvedValue({ size: 4321 } as never);
    const signal = new AbortController().signal;
    expect(await storedPhotoSize(URL_, signal)).toBe(4321);
    expect(head).toHaveBeenCalledWith(`photos/${NAME}`, { abortSignal: signal });
  });

  it("is 0 when Blob says the file does not exist, and unknown for any other failure", async () => {
    vi.stubEnv("BLOB_READ_WRITE_TOKEN", "test-token");
    vi.mocked(head).mockRejectedValueOnce(new NotFound()).mockRejectedValueOnce(new Error("service unavailable"));
    expect(await storedPhotoSize(URL_)).toBe(0);
    expect(await storedPhotoSize(URL_)).toBeNull();
  });

  it("gives up as unknown when the signal ends, even if Blob never answers", async () => {
    vi.stubEnv("BLOB_READ_WRITE_TOKEN", "test-token");
    vi.mocked(head).mockReturnValue(new Promise(() => undefined) as never);
    const controller = new AbortController();
    const size = storedPhotoSize(URL_, controller.signal);
    controller.abort();
    expect(await size).toBeNull();
  });
});
