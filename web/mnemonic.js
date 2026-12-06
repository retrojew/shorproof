// The vault seed (32 random bytes) written as 24 words, BIP-39 style: 256 bits + an 8-bit SHA-256
// checksum = 24 × 11 bits. The words are the seed itself, so nothing about the keys changes: they stay
// hash-based one-time keys. 256 bits of entropy keeps ~128-bit security even against Grover's search.
// Note: these words restore a shorproof vault. They are not meant for other wallets, which would
// derive elliptic-curve keys from them.
import { WORDS } from "./words.js";

const INDEX = new Map(WORDS.map((w, i) => [w, i]));
const sha256 = async (b) => new Uint8Array(await crypto.subtle.digest("SHA-256", b));

/** 32-byte seed -> array of 24 words */
export async function seedToWords(seed) {
  if (!(seed instanceof Uint8Array) || seed.length !== 32) throw new Error("seed must be 32 bytes");
  const cs = (await sha256(seed))[0];
  let bits = "";
  for (const b of seed) bits += b.toString(2).padStart(8, "0");
  bits += cs.toString(2).padStart(8, "0");
  const out = [];
  for (let i = 0; i < 24; i++) out.push(WORDS[parseInt(bits.slice(i * 11, i * 11 + 11), 2)]);
  return out;
}

/** "word word …" (24 words, any spacing/case/numbering) -> 32-byte seed. Throws with a readable reason. */
export async function wordsToSeed(text) {
  const words = normalize(text);
  if (words.length !== 24) throw new Error(`Expected 24 words, got ${words.length}`);
  let bits = "";
  for (let i = 0; i < 24; i++) {
    const k = INDEX.get(words[i]);
    if (k == null) throw new Error(`Word ${i + 1} ("${words[i]}") isn't in the word list`);
    bits += k.toString(2).padStart(11, "0");
  }
  const seed = new Uint8Array(32);
  for (let i = 0; i < 32; i++) seed[i] = parseInt(bits.slice(i * 8, i * 8 + 8), 2);
  if (parseInt(bits.slice(256), 2) !== (await sha256(seed))[0]) throw new Error("Those words don't check out: one is wrong or out of order");
  return seed;
}

/** strip numbering like "1." or "01)" and punctuation; lower-case */
export function normalize(text) {
  return String(text).toLowerCase().replace(/\b\d+[.)]?/g, " ").replace(/[^a-z\s]/g, " ").split(/\s+/).filter(Boolean);
}
export const looksLikeWords = (text) => normalize(text).length >= 12 && !/^[\s0-9a-f]+$/i.test(text.trim()) && !/^\s*\{/.test(text);
