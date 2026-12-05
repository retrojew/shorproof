// Winternitz one-time signatures (w=256, n=24, keccak) — mirrors program/src/lib.rs.
import { keccak_256 } from "@noble/hashes/sha3";

export const N = 24, MSG_DIGITS = 28, CHAINS = 30, SIG_LEN = CHAINS * N;
const enc = new TextEncoder();
const PK_DOMAIN = enc.encode("QDAY/pk");
export const DOMAIN = enc.encode("QDAY/v1");

export function concat(...parts) {
  const len = parts.reduce((a, p) => a + p.length, 0);
  const out = new Uint8Array(len);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

const buf = new Uint8Array(2 + N);
function step(i, j, x) {
  buf[0] = i; buf[1] = j; buf.set(x, 2);
  return keccak_256(buf).subarray(0, N);
}

export function digits(msg28) {
  const d = new Uint8Array(CHAINS);
  let c = 0;
  for (let k = 0; k < MSG_DIGITS; k++) { d[k] = msg28[k]; c += 255 - msg28[k]; }
  d[MSG_DIGITS] = c >> 8; d[MSG_DIGITS + 1] = c & 0xff;
  return d;
}

function u32le(n) { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n, true); return b; }

/** One-time secret key #index derived from a 32-byte master seed. */
export function secretKey(seed, index) {
  const sk = new Uint8Array(SIG_LEN);
  for (let i = 0; i < CHAINS; i++) {
    sk.set(keccak_256(concat(enc.encode("QDAY/sk"), seed, u32le(index), Uint8Array.of(i))).subarray(0, N), i * N);
  }
  return sk;
}

export function publicRoot(sk) {
  const pk = new Uint8Array(SIG_LEN);
  for (let i = 0; i < CHAINS; i++) {
    let x = sk.slice(i * N, (i + 1) * N);
    for (let j = 0; j < 255; j++) x = step(i, j, x);
    pk.set(x, i * N);
  }
  return keccak_256(concat(PK_DOMAIN, pk));
}

export function sign(sk, msg28) {
  const d = digits(msg28);
  const sig = new Uint8Array(SIG_LEN);
  for (let i = 0; i < CHAINS; i++) {
    let x = sk.slice(i * N, (i + 1) * N);
    for (let j = 0; j < d[i]; j++) x = step(i, j, x);
    sig.set(x, i * N);
  }
  return sig;
}

export function rootFromSig(msg28, sig) {
  const d = digits(msg28);
  const pk = new Uint8Array(SIG_LEN);
  for (let i = 0; i < CHAINS; i++) {
    let x = sig.slice(i * N, (i + 1) * N);
    for (let j = d[i]; j < 255; j++) x = step(i, j, x);
    pk.set(x, i * N);
  }
  return keccak_256(concat(PK_DOMAIN, pk));
}

/** Number of on-chain hash steps the program will spend verifying this signature. */
export function verifyCost(msg28) {
  const d = digits(msg28);
  let s = 0; for (const v of d) s += 255 - v;
  return s;
}

/** msg28 = keccak(DOMAIN, programId, acct, nonce u64le, body, extra)[..28] */
export function messageDigest(programId, acct, nonce, body, extra = new Uint8Array()) {
  const n = new Uint8Array(8); new DataView(n.buffer).setBigUint64(0, BigInt(nonce), true);
  return keccak_256(concat(DOMAIN, programId, acct, n, body, extra)).subarray(0, MSG_DIGITS);
}
