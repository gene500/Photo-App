// Kept apart from itinerary-download so saving a file (GPX, or an already built PDF) does not pull in the PDF code.
export function saveBlob(blob: Blob, fileName: string): void {
  const href = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = href;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // Revoked a moment later: some browsers start the download asynchronously and need the URL until then.
  setTimeout(() => URL.revokeObjectURL(href), 1000);
}
