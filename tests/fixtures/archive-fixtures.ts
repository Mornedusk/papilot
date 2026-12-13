import { createGzip } from 'node:zlib';
import tar from 'tar-stream';

export interface DeflatedZipEntry {
  name: string;
  compressed: Buffer;
  uncompressedSize: number;
  crc: number;
  mode?: number;
}

export function deflatedZip(entries: DeflatedZipEntry[]): Buffer {
  const locals: Buffer[] = [], centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const filename = Buffer.from(entry.name);
    const mode = entry.mode ?? (entry.name.endsWith('/') ? 0o040755 : 0o100644);
    const local = Buffer.alloc(30), central = Buffer.alloc(46);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8);
    local.writeUInt32LE(entry.crc, 14); local.writeUInt32LE(entry.compressed.length, 18); local.writeUInt32LE(entry.uncompressedSize, 22); local.writeUInt16LE(filename.length, 26);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(0x314, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(8, 10);
    central.writeUInt32LE(entry.crc, 16); central.writeUInt32LE(entry.compressed.length, 20); central.writeUInt32LE(entry.uncompressedSize, 24); central.writeUInt16LE(filename.length, 28);
    central.writeUInt32LE((mode << 16) >>> 0, 38); central.writeUInt32LE(offset, 42);
    locals.push(local, filename, entry.compressed);
    centrals.push(central, filename);
    offset += local.length + filename.length + entry.compressed.length;
  }
  const directory = Buffer.concat(centrals), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

export async function gzippedTar(entries: Array<{ name: string; size: number; fill?: number }>): Promise<Buffer> {
  const pack = tar.pack(), gz = createGzip({ level: 1 }), chunks: Buffer[] = [];
  const done = new Promise<Buffer>((resolve, reject) => {
    gz.on('data', chunk => chunks.push(chunk as Buffer));
    gz.on('end', () => resolve(Buffer.concat(chunks)));
    gz.on('error', reject);
  });
  pack.pipe(gz);
  for (const item of entries) {
    const block = Buffer.alloc(Math.min(1024 * 1024, Math.max(1, item.size)), item.fill ?? 0x41);
    const entry = pack.entry({ name: item.name, size: item.size });
    let remaining = item.size;
    while (remaining > 0) {
      const slice = remaining >= block.length ? block : block.subarray(0, remaining);
      if (!entry.write(slice)) await new Promise<void>(resolve => entry.once('drain', resolve));
      remaining -= slice.length;
    }
    entry.end(Buffer.alloc(0));
  }
  pack.finalize();
  return done;
}
