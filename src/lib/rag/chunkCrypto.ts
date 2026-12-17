/**
 * Chunk-text cryptography for documents at rest (docs-encryption).
 *
 * Chunk text in `rag_chunks` and `preview` in `rag_documents` are stored
 * encrypted with the EXISTING v2 encryption from `@/lib/crypto`
 * (scrypt + AES-256-GCM under ENCRYPTION_KEY). This module is the only
 * place that knows the ciphertext format — every read/write path for
 * document text goes through it, and `src/lib/crypto.ts` itself is never
 * modified (owned by the parallel five-gaps job).
 *
 * Dual-read: rows written before this change hold plaintext. `decrypt`
 * returns plaintext untouched and decrypts ciphertext, so old rows keep
 * working until they are re-saved (new versions are encrypted by
 * construction). Detection is strict-format only — a value must look
 * exactly like a v2 (`v2:<salt>:<iv>:<authTag>:<ciphertext>`, hex parts
 * of the exact lengths) or a legacy v1 (`<iv>:<authTag>:<ciphertext>`,
 * hex parts) payload, otherwise it is plaintext. A v1-shaped value is
 * still detected as ciphertext (so it is never served as text) but
 * `decrypt` REJECTS it: the v1 read path was removed from `@/lib/crypto`
 * by the five-gaps fix (Item 1). That is safe for chunk text, which was
 * never v1-encrypted — it was plaintext before this change, so no v1
 * chunk row can exist. Key material still on v1 converts with
 * `scripts/migrate-v1-to-v2.mjs` before deploying. A format-matching
 * value that fails authentication still THROWS — a corrupted ciphertext
 * is never silently served as if it were text.
 *
 * Cost note (measured 2026-12-03 on this box): one scrypt derivation is
 * ~110–210 ms, so every encrypt/decrypt pays it. Decrypts are cached in
 * a bounded LRU keyed by the ciphertext itself — the ciphertext IS the
 * identity, so a deleted or edited chunk can never be served stale from
 * the cache: its row is gone (or its ciphertext changed) and the cache
 * is never consulted for it.
 *
 * Keyword search without plaintext: the keyword leg cannot score
 * encrypted text, and decrypting every chunk in scope per query would
 * cost ~180 ms per chunk. Instead each chunk row carries `tokenHashes` —
 * the SHA-256 hex of every token in the chunk (same tokenize + stopwords
 * as hybrid search). `keywordScoreHashes` scores a query against those
 * hashes, which preserves the exact keyword semantics (token equality)
 * without ever decrypting. Tradeoff, stated honestly: single-token
 * hashes are dictionary-attackable — they reveal WHICH common words a
 * chunk contains, but never the text, word order, or numbers. That is
 * the price of a working keyword leg over encrypted text.
 */

import crypto from 'crypto'
import { encrypt, decrypt } from '@/lib/crypto'

/** Stopwords for tokenize — verbatim copy of hybridSearch's list. */
export const STOPWORDS = new Set([
  'a', 'an', 'the', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
  'of', 'to', 'in', 'on', 'for', 'with', 'and', 'or', 'but', 'if',
  'what', 'which', 'who', 'whom', 'how', 'when', 'where', 'why',
  'do', 'does', 'did', 'can', 'could', 'should', 'would', 'will',
  'i', 'you', 'he', 'she', 'it', 'we', 'they', 'me', 'my', 'your',
  'this', 'that', 'these', 'those', 'there', 'here', 'not', 'no',
  'isnt', 'arent', 'doesnt', 'dont', 'cant', 'wont',
])

/** Distinct lowercase tokens, length >= 2, stopwords removed. */
export function tokenize(text: string): string[] {
  // Unicode letters/numbers, not just [a-z0-9]: the ASCII-only split
  // dropped Urdu/Arabic words entirely (hashChunkTokens returned [] for
  // an Urdu chunk, so the keyword leg could never match it) and shredded
  // accented words ("café" -> "caf", "naïve" -> "na" + "ve"). ASCII
  // tokenisation is unchanged, so existing tokenHashes stay valid for
  // ASCII text; reindex recomputes tokenHashes for the rest.
  return [...new Set(
    String(text || '')
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter((token) => token.length >= 2 && !STOPWORDS.has(token)),
  )]
}

const HEX_RE = /^[0-9a-f]+$/
function isHex(value: string): boolean {
  return HEX_RE.test(value)
}

/**
 * True only when `value` has the exact shape of a stored ciphertext:
 * v2 = 5 colon parts, salt 32 hex (16 bytes), iv 24 hex (12 bytes),
 * auth tag 32 hex (16 bytes), non-empty even-length hex ciphertext;
 * v1 (legacy — detected as ciphertext so it is never served as text,
 * but decrypt() rejects it: the v1 read path was removed, five-gaps
 * Item 1) = 3 colon parts with the same iv/tag lengths. Anything else
 * is plaintext, even if it contains colons.
 */
export function isEncryptedText(value: unknown): boolean {
  if (typeof value !== 'string') return false
  const parts = value.split(':')
  if (parts[0] === 'v2') {
    return (
      parts.length === 5 &&
      isHex(parts[1]) && parts[1].length === 32 &&
      isHex(parts[2]) && parts[2].length === 24 &&
      isHex(parts[3]) && parts[3].length === 32 &&
      isHex(parts[4]) && parts[4].length > 0 && parts[4].length % 2 === 0
    )
  }
  return (
    parts.length === 3 &&
    isHex(parts[0]) && parts[0].length === 24 &&
    isHex(parts[1]) && parts[1].length === 32 &&
    isHex(parts[2]) && parts[2].length > 0 && parts[2].length % 2 === 0
  )
}

/** Encrypt one chunk's text (or a preview) with the v2 cipher. */
export function encryptChunkText(plaintext: string): string {
  return encrypt(plaintext)
}

/** Bounded LRU of decrypted chunk text, keyed by ciphertext. */
const DECRYPT_CACHE_MAX = 1000
const decryptCache = new Map<string, string>()

/**
 * Dual-read decrypt: ciphertext is decrypted (and cached); plaintext
 * passes through unchanged. Throws on a format-matching value whose
 * authentication fails — never returns ciphertext as if it were text.
 */
export function decryptChunkText(value: string): string {
  if (!isEncryptedText(value)) return value
  const cached = decryptCache.get(value)
  if (cached !== undefined) {
    // Refresh recency: without this the "LRU" was plain FIFO and a hot
    // chunk decrypted on every query could be evicted while cold
    // entries survived, re-paying the scrypt cost each time.
    decryptCache.delete(value)
    decryptCache.set(value, cached)
    return cached
  }
  const plaintext = decrypt(value)
  if (decryptCache.size >= DECRYPT_CACHE_MAX) {
    const oldest = decryptCache.keys().next().value
    if (oldest !== undefined) decryptCache.delete(oldest)
  }
  decryptCache.set(value, plaintext)
  return plaintext
}

/** Test-only: how many entries the decrypt cache holds. */
export function __decryptCacheSize(): number {
  return decryptCache.size
}

/** Test-only: empty the decrypt cache. */
export function __clearDecryptCache(): void {
  decryptCache.clear()
}

function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex')
}

/**
 * Sorted unique SHA-256 hex of every token in the text — the searchable
 * keyword index stored alongside the encrypted chunk. Same tokenize +
 * stopwords as the plaintext keyword scorer, so scores are identical.
 */
export function hashChunkTokens(text: string): string[] {
  const hashes = new Set<string>()
  for (const token of tokenize(text)) hashes.add(hashToken(token))
  return [...hashes].sort()
}

/**
 * Fraction of distinct query tokens whose hash is in the chunk's token
 * hashes (0..1) — the hash-domain twin of hybridSearch's keywordScore.
 * For any chunk, keywordScoreHashes(tokenize(q), hashChunkTokens(chunk))
 * equals keywordScore(tokenize(q), chunk); the parity test proves it.
 */
export function keywordScoreHashes(queryTokens: string[], chunkTokenHashes: readonly string[]): number {
  if (queryTokens.length === 0) return 0
  const chunkSet = new Set(chunkTokenHashes)
  let matched = 0
  for (const token of queryTokens) if (chunkSet.has(hashToken(token))) matched += 1
  return matched / queryTokens.length
}
