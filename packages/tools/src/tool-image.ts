export interface ToolImage {
  mimeType: 'image/png' | 'image/jpeg';
  data: string;
}

export const toolImageMaxBytes = 512 * 1024;
const maxBase64 = Math.ceil(toolImageMaxBytes / 3) * 4;
const maxDimension = 2048;
const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex');

export interface ImageFileDescription {
  mimeType: ToolImage['mimeType'];
  width: number;
  height: number;
  bytes: number;
  sha256: string;
}

export function rasterMimeType(bytes: Buffer): ToolImage['mimeType'] | undefined {
  if (bytes.subarray(0, pngSignature.length).equals(pngSignature)) return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return 'image/jpeg';
}

function jpegDimensions(bytes: Buffer): [number, number] | undefined {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes.at(-2) !== 0xff || bytes.at(-1) !== 0xd9) return;
  for (let offset = 2; offset < bytes.length;) {
    if (bytes[offset++] !== 0xff) return;
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (marker === 0xda || marker === 0xd9 || offset + 2 > bytes.length) return;
    const length = bytes.readUInt16BE(offset);
    if (length < 2 || offset + length > bytes.length) return;
    if ([0xc0, 0xc1, 0xc2].includes(marker) && length >= 8) {
      return [bytes.readUInt16BE(offset + 5), bytes.readUInt16BE(offset + 3)];
    }
    offset += length;
  }
}

export function toolImageDimensions(bytes: Buffer, mimeType: ToolImage['mimeType']) {
  if (bytes.length > toolImageMaxBytes) return;
  let dimensions: [number, number] | undefined;
  if (mimeType === 'image/png' && bytes.length >= 45 && rasterMimeType(bytes) === mimeType &&
      bytes.readUInt32BE(8) === 13 && bytes.toString('ascii', 12, 16) === 'IHDR' &&
      bytes.toString('ascii', bytes.length - 8, bytes.length - 4) === 'IEND') {
    dimensions = [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
  } else if (mimeType === 'image/jpeg') dimensions = jpegDimensions(bytes);
  if (dimensions?.every(size => size > 0 && size <= maxDimension)) {
    const [width, height] = dimensions;
    return { width, height };
  }
}

/** Limit transport size and reject mislabeled payloads without decompressing pixels. */
export function validateToolImage(value: unknown): ToolImage | undefined {
  if (!value || typeof value !== 'object') return;
  const { mimeType, data } = value as Partial<ToolImage>;
  if ((mimeType !== 'image/png' && mimeType !== 'image/jpeg') || typeof data !== 'string' ||
      data.length > maxBase64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return;
  const bytes = Buffer.from(data, 'base64');
  if (bytes.toString('base64') === data && toolImageDimensions(bytes, mimeType)) return { mimeType, data };
}

/** Each tool result can carry one bounded raster image. */
export function validateToolImages(value: unknown): ToolImage[] | undefined {
  if (!Array.isArray(value) || value.length !== 1) return;
  const image = validateToolImage(value[0]);
  return image ? [image] : undefined;
}
