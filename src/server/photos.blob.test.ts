import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const store = new Map<string, Uint8Array>();
vi.mock("@vercel/blob", () => ({
  BlobNotFoundError: class BlobNotFoundError extends Error {},
  put: vi.fn(async (pathname: string, body: Uint8Array) => {
    store.set(pathname, body);
    return { pathname };
  }),
  get: vi.fn(async (pathname: string) => {
    const bytes = store.get(pathname);
    return bytes ? { stream: new Response(Buffer.from(bytes)).body } : null;
  }),
  del: vi.fn(async (pathname: string) => {
    store.delete(pathname);
  }),
}));

import { BlobNotFoundError, get } from "@vercel/blob";
import { deletePhotoFile, isValidPhotoName, PHOTO_URL_PREFIX, PhotoStorageError, readPhoto, savePhoto } from "./photos";

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

describe("photos in Vercel Blob mode", () => {
  beforeEach(() => {
    vi.stubEnv("BLOB_READ_WRITE_TOKEN", "test-token");
    store.clear();
  });
  afterEach(() => vi.unstubAllEnvs());

  it("hands the Blob stream on without waiting for the whole file", async () => {
    let finish!: () => void;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(PNG_BYTES);
        finish = () => controller.close();
      },
    });
    vi.mocked(get).mockResolvedValueOnce({ stream } as never);
    const read = await readPhoto("00000000-0000-0000-0000-000000000000.png");
    expect(read!.body).toBe(stream);
    finish();
  }, 2_000);

  it("answers null when the Blob store has no such file, and throws PhotoStorageError when it fails (R7B-1)", async () => {
    expect(await readPhoto("00000000-0000-0000-0000-000000000000.png")).toBeNull();
    vi.mocked(get).mockRejectedValueOnce(new Error("down"));
    await expect(readPhoto("00000000-0000-0000-0000-000000000000.png")).rejects.toBeInstanceOf(PhotoStorageError);
    vi.mocked(get).mockRejectedValueOnce(new BlobNotFoundError());
    expect(await readPhoto("00000000-0000-0000-0000-000000000000.png")).toBeNull();
  });

  it("saves, reads back, and deletes a photo through Blob", async () => {
    const url = await savePhoto(PNG_BYTES, "image/png");
    expect(url.startsWith(PHOTO_URL_PREFIX)).toBe(true);
    const name = url.slice(PHOTO_URL_PREFIX.length);
    expect(isValidPhotoName(name)).toBe(true);
    expect(store.has(`photos/${name}`)).toBe(true);

    const read = await readPhoto(name);
    expect(read!.contentType).toBe("image/png");
    expect(new Uint8Array(await new Response(read!.body).arrayBuffer())).toEqual(PNG_BYTES);

    await deletePhotoFile(url);
    expect(store.size).toBe(0);
    expect(await readPhoto(name)).toBeNull();
  });
});
