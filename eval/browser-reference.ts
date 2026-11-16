import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';

type RGB = [number, number, number];

function pngChunk(type: string, data: Buffer): Buffer {
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length);
  chunk.write(type, 4, 'ascii');
  data.copy(chunk, 8);
  let crc = 0xffffffff;
  for (const byte of chunk.subarray(4, -4)) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
  }
  chunk.writeUInt32BE((~crc) >>> 0, chunk.length - 4);
  return chunk;
}

export function browserReference(id: string): { png: Uint8Array; background: RGB; sidebar: RGB } {
  const hash = createHash('sha256').update(id).digest();
  const shift = hash[0] % 3;
  const rotate = (color: RGB): RGB => [color[shift], color[(shift + 1) % 3], color[(shift + 2) % 3]];
  const background = rotate([20 + hash[1] % 22, 29 + hash[2] % 30, 57 + hash[3] % 46]);
  const sidebar = rotate([106 + hash[4] % 34, 63 + hash[5] % 42, 34 + hash[6] % 34]);

  const width = 384;
  const height = 216;
  const stride = width * 3 + 1;
  const pixels = Buffer.alloc(stride * height);
  const rect = (left: number, top: number, right: number, bottom: number, color: RGB) => {
    const row = Buffer.alloc((right - left) * 3).fill(Buffer.from(color));
    for (let y = top; y < bottom; y++) row.copy(pixels, y * stride + left * 3 + 1);
  };
  rect(0, 0, width, height, background);
  rect(24, 28, 124, 188, sidebar);
  rect(40, 46, 99, 52, [245, 245, 245]);
  rect(40, 72, 84, 75, [219, 219, 219]);
  rect(40, 87, 89, 90, [219, 219, 219]);
  rect(148, 45, 300, 56, [245, 245, 245]);
  rect(148, 74, 352, 78, [219, 219, 219]);
  rect(148, 87, 352, 91, [219, 219, 219]);
  rect(148, 100, 308, 104, [219, 219, 219]);

  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // Bits per channel.
  header[9] = 2; // Truecolor RGB.
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(pixels)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
  return { png, background, sidebar };
}
