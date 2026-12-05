const MAX_CLIENT_EDGE = 2560;
const DOWNSCALE_OVER = 3.5 * 1024 * 1024;

/**
 * Large photos are downscaled in the browser before upload: hosts such as
 * Vercel refuse request bodies over 4.5 MB before the server sees them. The
 * server still validates and re-encodes whatever arrives.
 */
export async function downscaleForUpload(file: File): Promise<File> {
  if (file.size <= DOWNSCALE_OVER || !/^image\/(jpeg|png|webp)$/.test(file.type)) return file;
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, MAX_CLIENT_EDGE / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    canvas.getContext("2d")!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, "image/jpeg", 0.88));
    return blob ? new File([blob], file.name.replace(/\.\w+$/, ".jpg"), { type: "image/jpeg" }) : file;
  } catch {
    return file;
  }
}
