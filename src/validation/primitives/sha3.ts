// biome-ignore-all lint/suspicious/noBitwiseOperators: Keccak-f[1600] is a bit
// permutation. Every operator below is part of the published specification's
// arithmetic, carried on 32-bit halves because JavaScript has no 64-bit word.

/**
 * SHA3-512, the one hash VibORM computes.
 *
 * FIPS 202's Keccak-f[1600] over 25 lanes of 64 bits, rate 72 bytes, domain
 * padding `0x06 ... 0x80`. One exported function, no streaming, no options, no
 * configuration: the caller hands over the complete message and receives the
 * 64-byte digest.
 *
 * Each 64-bit lane is carried as TWO 32-bit halves rather than a `BigInt`.
 * JavaScript's bitwise operators are 32-bit, so a BigInt lane would allocate a
 * new arbitrary-precision value for every one of the roughly 1,200 operations a
 * single digest performs.
 *
 * Every read goes through a `DataView`, which is the one indexed read this
 * codebase has that is not `T | undefined`: a Keccak round has no in-range
 * check to make and no branch to take, so a fallback on a typed-array read
 * would be a guard whose coverage cannot be named. The halves are stored
 * little-endian at `lane * 8` and `lane * 8 + 4`, which is exactly the lane's
 * own little-endian byte layout — so absorbing a block is a word-wise XOR of
 * the message and squeezing is a copy of the first 64 bytes.
 *
 * The one caller is CUID2 (`@schema/scalars/string/autogenerate`). Nothing else
 * in VibORM may import this module without its own differential proof against a
 * reference implementation.
 */

/** SHA3-512's rate: 1600 - 2*512 bits, as bytes. */
const RATE_BYTES = 72;
/** 512 bits of output. */
const DIGEST_BYTES = 64;
const LANES = 25;
const STATE_BYTES = LANES * 8;
const ROUNDS = 24;
/** SHA-3's domain separation: `01` then the pad10*1 rule's leading bit. */
const DOMAIN_PAD = 0x06;
/** pad10*1's trailing bit, at the top of the block's last byte. */
const FINAL_PAD = 0x80;

/**
 * The iota round constants, low half then high half of each round.
 *
 * Filled through the same little-endian writes every other buffer in this
 * module is filled with. A typed array would lay its bytes out in the HOST's
 * order, which is not what the read at the iota step asks for: the two would
 * agree on a little-endian machine and disagree on every other one.
 */
const stateBytes = new Uint8Array(STATE_BYTES);
const state = new DataView(stateBytes.buffer);
const plane = new DataView(new ArrayBuffer(STATE_BYTES));
const column = new DataView(new ArrayBuffer(5 * 8));

const get32 = (view: DataView, offset: number): number =>
  view.getInt32(offset, true);
const set32 = (view: DataView, offset: number, value: number): void =>
  view.setInt32(offset, value, true);

/** Keccak-f[1600]: 24 rounds of theta, rho + pi, chi and iota. */
function permute(): void {
  for (let round = 0, lfsr = 1; round < ROUNDS; round++) {
    // Theta: each column's parity, folded back into every lane of the column.
    for (let x = 0; x < 5; x++) {
      let low = 0;
      let high = 0;
      for (let y = 0; y < LANES; y += 5) {
        low ^= get32(state, (x + y) * 8);
        high ^= get32(state, (x + y) * 8 + 4);
      }
      set32(column, x * 8, low);
      set32(column, x * 8 + 4, high);
    }
    for (let x = 0; x < 5; x++) {
      const nextLow = get32(column, ((x + 1) % 5) * 8);
      const nextHigh = get32(column, ((x + 1) % 5) * 8 + 4);
      const deltaLow =
        get32(column, ((x + 4) % 5) * 8) ^ ((nextLow << 1) | (nextHigh >>> 31));
      const deltaHigh =
        get32(column, ((x + 4) % 5) * 8 + 4) ^
        ((nextHigh << 1) | (nextLow >>> 31));
      for (let y = 0; y < LANES; y += 5) {
        const at = (x + y) * 8;
        set32(state, at, get32(state, at) ^ deltaLow);
        set32(state, at + 4, get32(state, at + 4) ^ deltaHigh);
      }
    }

    // Rho and pi: rotate every lane and move it to its permuted position.
    set32(plane, 0, get32(state, 0));
    set32(plane, 4, get32(state, 4));
    for (let t = 0, x = 1, y = 0; t < ROUNDS; t++) {
      const lane = (x + 5 * y) * 8;
      const shift = (((t + 1) * (t + 2)) / 2) % 64;
      const nextX = y;
      const nextY = (2 * x + 3 * y) % 5;
      const target = (nextX + 5 * nextY) * 8;
      const low = get32(state, lane);
      const high = get32(state, lane + 4);
      const a = shift < 32 ? low : high;
      const b = shift < 32 ? high : low;
      const s = shift & 31;
      set32(plane, target, (a << s) | (b >>> (32 - s)));
      set32(plane, target + 4, (b << s) | (a >>> (32 - s)));
      x = nextX;
      y = nextY;
    }

    // Chi: each lane against the next two in its row.
    for (let y = 0; y < LANES; y += 5) {
      for (let x = 0; x < 5; x++) {
        const at = (y + x) * 8;
        const next = (y + ((x + 1) % 5)) * 8;
        const after = (y + ((x + 2) % 5)) * 8;
        set32(
          state,
          at,
          get32(plane, at) ^ (~get32(plane, next) & get32(plane, after))
        );
        set32(
          state,
          at + 4,
          get32(plane, at + 4) ^
            (~get32(plane, next + 4) & get32(plane, after + 4))
        );
      }
    }

    // Iota: round constant LFSR on lane 0.
    for (let bitIndex = 0; bitIndex < 7; bitIndex++) {
      const bit = (1 << bitIndex) - 1;
      if (lfsr & 1) {
        const offset = bit < 32 ? 0 : 4;
        set32(state, offset, get32(state, offset) ^ (1 << (bit & 31)));
      }
      lfsr = ((lfsr << 1) ^ (lfsr & 0x80 ? 0x71 : 0)) & 0xff;
    }
  }
}

/** Absorb one complete rate-sized block and run the permutation. */
function absorb(block: DataView, offset: number): void {
  for (let at = 0; at < RATE_BYTES; at += 4) {
    set32(state, at, get32(state, at) ^ get32(block, offset + at));
  }
  permute();
}

/**
 * The SHA3-512 digest of one complete message.
 *
 * Byte-identical to the reference implementation for every input, which a
 * differential test pins against the NIST known-answer vectors and 10,000
 * random messages crossing every rate boundary.
 */
export function sha3_512(bytes: Uint8Array): Uint8Array {
  stateBytes.fill(0);

  const length = bytes.length;
  const message = new DataView(bytes.buffer, bytes.byteOffset, length);
  const wholeBlocks = Math.floor(length / RATE_BYTES);
  for (let block = 0; block < wholeBlocks; block++) {
    absorb(message, block * RATE_BYTES);
  }

  // The final block is the message tail plus pad10*1. A tail of exactly
  // `RATE_BYTES - 1` puts both pad bits in the same byte, which is the rule
  // rather than a special case.
  const tail = new Uint8Array(RATE_BYTES);
  const tailLength = length - wholeBlocks * RATE_BYTES;
  tail.set(bytes.subarray(wholeBlocks * RATE_BYTES));
  tail[tailLength] = DOMAIN_PAD;
  tail[RATE_BYTES - 1] =
    tailLength === RATE_BYTES - 1 ? DOMAIN_PAD | FINAL_PAD : FINAL_PAD;
  absorb(new DataView(tail.buffer), 0);

  // 512 bits is narrower than the rate, so one squeeze with no further
  // permutation is the whole digest — and the halves are already stored in the
  // little-endian order the digest is written in.
  return Uint8Array.from(stateBytes.subarray(0, DIGEST_BYTES));
}
