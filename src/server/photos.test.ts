import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { tinyPng } from "../../tests/helpers/images";
import {
  deletePhotoFile, isValidPhotoName, PHOTO_URL_PREFIX, PhotoStorageError, readPhoto, savePhoto, sniffImageType, validatePhoto,
} from "./photos";

const PNG_BYTES = tinyPng();
const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0]);
const WEBP_BYTES = new TextEncoder().encode("RIFF\0\0\0\0WEBPVP8 ");

describe("photos", () => {
  afterEach(() => rmSync(process.env.UPLOAD_DIR!, { recursive: true, force: true }));

  it("sniffs JPEG, PNG and WebP magic bytes", () => {
    expect(sniffImageType(JPEG_BYTES)).toBe("image/jpeg");
    expect(sniffImageType(PNG_BYTES)).toBe("image/png");
    expect(sniffImageType(WEBP_BYTES)).toBe("image/webp");
    expect(sniffImageType(new TextEncoder().encode("hello world!"))).toBeNull();
  });

  it("rejects files whose bytes do not match the declared type", () => {
    expect(validatePhoto({ type: "image/png", size: 12 }, JPEG_BYTES)).toEqual({
      ok: false,
      error: "File contents don't match an allowed image type",
    });
    expect(validatePhoto({ type: "image/png", size: PNG_BYTES.length }, PNG_BYTES)).toEqual({ ok: true, type: "image/png", bytes: PNG_BYTES });
    expect(validatePhoto({ type: "image/png", size: 8 }, PNG_BYTES.slice(0, 8))).toMatchObject({ ok: false });
  });

  it("accepts a file with an empty browser-reported type when the contents are an image, still refuses other contents", () => {
    expect(validatePhoto({ type: "", size: PNG_BYTES.length }, PNG_BYTES)).toEqual({ ok: true, type: "image/png", bytes: PNG_BYTES });
    expect(validatePhoto({ type: "", size: 12 }, new TextEncoder().encode("hello world!"))).toMatchObject({ ok: false, error: "Photo must be a JPEG, PNG, or WebP image" });
  });

  it("reads the bytes when the browser reports application/octet-stream: an image passes, anything else is still refused", () => {
    expect(validatePhoto({ type: "application/octet-stream", size: PNG_BYTES.length }, PNG_BYTES)).toEqual({ ok: true, type: "image/png", bytes: PNG_BYTES });
    expect(validatePhoto({ type: "application/octet-stream", size: 12 }, new TextEncoder().encode("hello world!"))).toMatchObject({ ok: false, error: "Photo must be a JPEG, PNG, or WebP image" });
    // A declared image type is still not trusted on its own.
    expect(validatePhoto({ type: "image/jpeg", size: PNG_BYTES.length }, PNG_BYTES)).toMatchObject({ ok: false });
  });

  it("saves, reads back, and deletes a photo", async () => {
    const url = await savePhoto(PNG_BYTES, "image/png");
    expect(url.startsWith(PHOTO_URL_PREFIX)).toBe(true);
    const name = url.slice(PHOTO_URL_PREFIX.length);
    expect(isValidPhotoName(name)).toBe(true);
    const read = await readPhoto(name);
    expect(read!.contentType).toBe("image/png");
    expect(new Uint8Array(await new Response(read!.body).arrayBuffer())).toEqual(PNG_BYTES);
    await deletePhotoFile(url);
    expect(existsSync(path.join(process.env.UPLOAD_DIR!, name))).toBe(false);
  });

  it("answers null for a missing file and throws PhotoStorageError for any other read error (R7B-1)", async () => {
    const name = "11111111-1111-4111-8111-111111111111.png";
    expect(await readPhoto(name)).toBeNull();
    mkdirSync(path.join(process.env.UPLOAD_DIR!, name), { recursive: true }); // a directory where the file should be: EISDIR
    await expect(readPhoto(name)).rejects.toBeInstanceOf(PhotoStorageError);
  });

  it("refuses path traversal and unknown names", async () => {
    expect(isValidPhotoName("../../etc/passwd")).toBe(false);
    expect(await readPhoto("../package.json")).toBeNull();
    await expect(deletePhotoFile("/api/uploads/../package.json")).resolves.toBe(true);
    // A real file one level above the upload folder must survive a traversal name.
    const sentinel = path.join(path.dirname(path.resolve(process.env.UPLOAD_DIR!)), `traversal-sentinel-${process.pid}.txt`);
    writeFileSync(sentinel, "keep");
    try {
      await deletePhotoFile(`/api/uploads/../${path.basename(sentinel)}`);
      expect(existsSync(sentinel)).toBe(true);
    } finally {
      rmSync(sentinel, { force: true });
    }
  });
});

describe("deletePhotoFile result", () => {
  it("reports true for a missing file and for non-photo urls", async () => {
    await expect(deletePhotoFile(null)).resolves.toBe(true);
    await expect(deletePhotoFile("/api/uploads/00000000-0000-0000-0000-000000000000.jpg")).resolves.toBe(true);
  });
});
