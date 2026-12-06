import { createWriteStream } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";

const blockSize = 16 * 1024;
const magic = Buffer.from("ENTRA1\0\0", "ascii");

export async function writeApkDelta(base: Buffer, target: Buffer, path: string): Promise<void> {
  await pipeline(Readable.from(delta(base, target)), createGzip(), createWriteStream(path, { flags: "wx", mode: 0o600, flush: true }));
}

function checksum(bytes: Buffer, start: number) {
  let sum = 0;
  let weighted = 0;
  const end = Math.min(bytes.length, start + blockSize);
  for (let position = start; position < end; position++) {
    sum += bytes[position];
    weighted += sum;
  }
  return { sum: sum & 0xffff, weighted: weighted & 0xffff };
}

function key(sum: number, weighted: number): number {
  return (sum << 16) | weighted;
}

function record(length: number, offset?: number): Buffer {
  const header = Buffer.alloc(offset === undefined ? 4 : 8);
  header.writeInt32BE(length);
  if (offset !== undefined) header.writeInt32BE(offset, 4);
  return header;
}

// The gzip payload starts with magic, then signed big-endian lengths. Positive lengths copy
// bytes from a base offset; negative lengths are followed by that many literal target bytes.
function* delta(base: Buffer, target: Buffer): Generator<Buffer> {
  yield magic;
  const blocks = new Map<number, number[]>();
  for (let offset = 0; offset + blockSize <= base.length; offset += blockSize) {
    const { sum, weighted } = checksum(base, offset);
    const fingerprint = key(sum, weighted);
    const candidates = blocks.get(fingerprint) ?? [];
    if (candidates.length < 4) candidates.push(offset);
    blocks.set(fingerprint, candidates);
  }

  let offset = 0;
  let literal = 0;
  let { sum, weighted } = checksum(target, 0);
  while (offset + blockSize <= target.length) {
    const match = blocks.get(key(sum, weighted))?.find((candidate) =>
      target.compare(base, candidate, candidate + blockSize, offset, offset + blockSize) === 0);
    if (match === undefined) {
      const entering = target[offset + blockSize] ?? 0;
      const leaving = target[offset++];
      sum = (sum + entering - leaving) & 0xffff;
      weighted = (weighted + sum - blockSize * leaving) & 0xffff;
      continue;
    }

    if (offset > literal) {
      yield record(literal - offset);
      yield target.subarray(literal, offset);
    }
    const maximum = Math.min(base.length - match, target.length - offset);
    let length = blockSize;
    while (length < maximum && base[match + length] === target[offset + length]) length++;
    yield record(length, match);
    offset += length;
    literal = offset;
    if (offset + blockSize > target.length) break;
    ({ sum, weighted } = checksum(target, offset));
  }
  if (literal < target.length) {
    yield record(literal - target.length);
    yield target.subarray(literal);
  }
}
