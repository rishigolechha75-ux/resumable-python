/**
 * Compact, authenticated snapshot files (Node only).
 *
 * Layout: "RPY1" | 32-byte HMAC-SHA256 of the rest | deflate(snapshot JSON).
 * A snapshot decides what code runs next, so one that has been outside your
 * control must be authenticated before it is restored.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { SnapshotError } from './snapshot.ts';

const MAGIC = Buffer.from('RPY1');
const mac = (key: string | Buffer, body: Buffer) => createHmac('sha256', key).update(MAGIC).update(body).digest();

export function seal(snapshot: string, key: string | Buffer): Buffer {
  const body = deflateRawSync(Buffer.from(snapshot, 'utf8'), { level: 3 });
  return Buffer.concat([MAGIC, mac(key, body), body]);
}

export function unseal(bytes: Buffer, key: string | Buffer, maxBytes = 1 << 30): string {
  if (bytes.length < 36 || !bytes.subarray(0, 4).equals(MAGIC)) throw new SnapshotError('not a snapshot file');
  const body = bytes.subarray(36);
  if (!timingSafeEqual(bytes.subarray(4, 36), mac(key, body))) throw new SnapshotError('snapshot signature does not match');
  return inflateRawSync(body, { maxOutputLength: maxBytes }).toString('utf8');
}
