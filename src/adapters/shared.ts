import type { MessagePart } from "../types.js";

const RASTER_IMAGE_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
]);

export function isSupportedRasterImage(mediaType: string): boolean {
  return RASTER_IMAGE_TYPES.has(mediaType.toLowerCase());
}

export function isSupportedFileMediaType(mediaType: string): boolean {
  const lower = mediaType.toLowerCase();
  return RASTER_IMAGE_TYPES.has(lower) || lower === "application/pdf";
}

export function uint8ArrayToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export function parseDataUri(
  uri: string,
): { mediaType: string; base64: string } | null {
  const match = /^data:([^;,]+);base64,(.+)$/s.exec(uri);
  if (!match || !match[1] || !match[2]) return null;
  return { mediaType: match[1], base64: match[2] };
}

export function fileFallbackText(part: Extract<MessagePart, { type: "file" }>): string {
  if (part.filename) {
    return `[attached: ${part.filename} (${part.mediaType})]`;
  }
  return `[attached: ${part.mediaType}]`;
}

export function downgradeAssistantContent(content: string | MessagePart[]): string {
  if (typeof content === "string") return content;
  const pieces: string[] = [];
  for (const part of content) {
    if (part.type === "text") {
      if (part.text.length > 0) pieces.push(part.text);
    } else {
      const label = part.filename ?? part.mediaType;
      pieces.push(`[shared file: ${label}]`);
    }
  }
  return pieces.join("\n");
}

export async function materializeFileBytes(
  part: Extract<MessagePart, { type: "file" }>,
): Promise<Uint8Array | undefined> {
  if (part.data instanceof Uint8Array) return part.data;
  if (part.fetchData) return await part.fetchData();
  return undefined;
}
