// biome-ignore-all lint/suspicious/noBitwiseOperators: SHA-256 is 32-bit word
// arithmetic. Every operator below is part of FIPS 180-4's definition.

/**
 * SHA-256, the hash Migration V1 identity is defined over.
 *
 * FIPS 180-4: 64-byte blocks, a 64-word message schedule, 64 rounds, a 64-bit
 * big-endian bit length after the `0x80` pad. One exported function, no
 * streaming, no options: the caller hands over the complete message and
 * receives the 32-byte digest.
 *
 * It is synchronous on purpose. WebCrypto's `digest` is the platform hash on
 * every runtime, but it returns a promise, and every content-addressed parser
 * in the migration engine hashes inline; `node:crypto` is synchronous but is
 * not on an edge runtime without a compatibility flag.
 *
 * Every word is read and written through a `DataView` that names big-endian,
 * the byte order the standard is written in, so the host's byte order never
 * enters a digest; it is also the one indexed read in this codebase that is not
 * `T | undefined`, as in the SHA3-512 precedent (`./sha3`).
 *
 * The one caller is `migrations/identity`. Nothing else in VibORM may import
 * this module without its own differential proof against a reference.
 */

const BLOCK_BYTES = 64;
const DIGEST_BYTES = 32;
const ROUNDS = 64;
/** A tail of more than this many bytes leaves no room for the pad and length. */
const LAST_BLOCK_ROOM = BLOCK_BYTES - 9;
const WORD_SPAN = 2 ** 32;

/** First 32 bits of fractional cube/square roots of the first 64 / 8 primes. */
const ROUND_CONSTANTS = new Int32Array(ROUNDS);
const INITIAL_HASH = new Int32Array(8);
for (let n = 2, count = 0; count < ROUNDS; n++) {
  let prime = true;
  for (let d = 2; d * d <= n; d++) {
    if (n % d === 0) {
      prime = false;
      break;
    }
  }
  if (!prime) continue;
  if (count < 8) {
    INITIAL_HASH[count] = Math.floor((Math.sqrt(n) % 1) * WORD_SPAN) | 0;
  }
  ROUND_CONSTANTS[count] = Math.floor((Math.cbrt(n) % 1) * WORD_SPAN) | 0;
  count++;
}

/**
 * The running hash, message schedule, and tail padding buffer, allocated once:
 * `sha256` is synchronous from entry to return, and every entry resets the hash.
 */
const hash = new Int32Array(8);
const schedule = new Int32Array(ROUNDS);
const tail = new Uint8Array(2 * BLOCK_BYTES);
const tailView = new DataView(tail.buffer);

const rotate = (word: number, bits: number): number =>
  (word >>> bits) | (word << (32 - bits));

/** The compression function over the 64 bytes of `block` at `offset`. */
function compress(block: DataView, offset: number): void {
  for (let t = 0; t < 16; t++) {
    schedule[t] = block.getInt32(offset + t * 4);
  }
  for (let t = 16; t < ROUNDS; t++) {
    const early = schedule[t - 15]!;
    const late = schedule[t - 2]!;
    const sigma0 = rotate(early, 7) ^ rotate(early, 18) ^ (early >>> 3);
    const sigma1 = rotate(late, 17) ^ rotate(late, 19) ^ (late >>> 10);
    schedule[t] = (sigma1 + schedule[t - 7]! + sigma0 + schedule[t - 16]!) | 0;
  }

  let a = hash[0]!;
  let b = hash[1]!;
  let c = hash[2]!;
  let d = hash[3]!;
  let e = hash[4]!;
  let f = hash[5]!;
  let g = hash[6]!;
  let h = hash[7]!;
  for (let t = 0; t < ROUNDS; t++) {
    const sum1 = rotate(e, 6) ^ rotate(e, 11) ^ rotate(e, 25);
    const choose = (e & f) ^ (~e & g);
    const first = (h + sum1 + choose + ROUND_CONSTANTS[t]! + schedule[t]!) | 0;
    const sum0 = rotate(a, 2) ^ rotate(a, 13) ^ rotate(a, 22);
    const majority = (a & b) ^ (a & c) ^ (b & c);
    h = g;
    g = f;
    f = e;
    e = (d + first) | 0;
    d = c;
    c = b;
    b = a;
    a = (first + sum0 + majority) | 0;
  }
  hash[0] = (hash[0]! + a) | 0;
  hash[1] = (hash[1]! + b) | 0;
  hash[2] = (hash[2]! + c) | 0;
  hash[3] = (hash[3]! + d) | 0;
  hash[4] = (hash[4]! + e) | 0;
  hash[5] = (hash[5]! + f) | 0;
  hash[6] = (hash[6]! + g) | 0;
  hash[7] = (hash[7]! + h) | 0;
}

/**
 * The SHA-256 digest of one complete message.
 *
 * Byte-identical to `node:crypto` for every input, which a differential test
 * pins against the FIPS 180-4 known-answer vectors and 10,000 random messages
 * crossing every block and padding boundary.
 */
export function sha256(bytes: Uint8Array): Uint8Array {
  hash.set(INITIAL_HASH);

  const length = bytes.length;
  const message = new DataView(bytes.buffer, bytes.byteOffset, length);
  const wholeBlocks = Math.floor(length / BLOCK_BYTES);
  for (let block = 0; block < wholeBlocks; block++) {
    compress(message, block * BLOCK_BYTES);
  }

  // The tail, `0x80`, zeros, then the bit length as a 64-bit big-endian word:
  // one block, or two when the tail leaves fewer than nine bytes free.
  const tailLength = length - wholeBlocks * BLOCK_BYTES;
  const paddedLength =
    tailLength > LAST_BLOCK_ROOM ? 2 * BLOCK_BYTES : BLOCK_BYTES;
  tail.fill(0, 0, paddedLength);
  tail.set(bytes.subarray(wholeBlocks * BLOCK_BYTES), 0);
  tail[tailLength] = 0x80;
  const bits = length * 8;
  tailView.setUint32(paddedLength - 8, Math.floor(bits / WORD_SPAN));
  tailView.setUint32(paddedLength - 4, bits % WORD_SPAN);
  for (let at = 0; at < paddedLength; at += BLOCK_BYTES) {
    compress(tailView, at);
  }

  const out = new Uint8Array(DIGEST_BYTES);
  const outView = new DataView(out.buffer);
  for (let i = 0; i < 8; i++) outView.setInt32(i * 4, hash[i]!);
  return out;
}
