# v1 → v2 key migration

## Why this exists

Before AF-018, encrypted API keys were protected by a single SHA-256 of
the secret (v1 format `iv:authTag:ciphertext`). AF-018 moved encryption
to scrypt (v2 format `v2:<salt>:<iv>:<authTag>:<ciphertext>`), but rows
written before AF-018 stayed v1 until their next save. The v1 reader has
now been removed from the application entirely (`src/lib/crypto.ts`
decrypts v2 only), so any remaining v1 row is unreadable by the app.

## Ordering — read this first

**Run the migration script BEFORE deploying code without the v1 reader,
if the deployment ever stored keys before AF-018.**

1. Deploy nothing yet. On the machine that can reach the deployment's
   MongoDB, run:
   ```sh
   node scripts/migrate-v1-to-v2.mjs --dry-run
   ```
   The script prints per-collection converted / already-v2 / skipped /
   failed counts. If `failed` is anything but 0, stop: those rows were
   left untouched (never deleted, never overwritten) and need the right
   key or a manual look — see "If rows fail" below.
2. Run it for real (same command without `--dry-run`). Re-running is
   safe: already-converted rows are skipped.
3. Only then deploy the code without the v1 reader. After deployment,
   `decrypt()` rejects any v1 payload it meets, so a missed v1 row
   surfaces as a plain decryption error instead of silently working.

Deployments that only ever stored keys after AF-018 have no v1 rows;
the script will report 0 converted and the deploy can proceed.

## What the script touches

It scans exactly three (collection, field) pairs — the only places
encrypted key material lives:

| Collection | Field | What it holds |
| --- | --- | --- |
| `credentials` | `data` | Encrypted JSON of stored credential fields |
| `agents` | `userApiKey` | Encrypted per-agent LLM key |
| `api_keys` | `encryptedKey` | Encrypted stored provider key |

Each v1 value is decrypted, re-encrypted as v2, verified by an
in-memory v2 round-trip, and only then written back with a single-field
`$set`. v2 values, nulls, and non-string values are skipped, never
rewritten. No row is ever deleted. No payload value is ever printed —
the output is counts plus the `_id`s of failed rows.

## Environment

- `ENCRYPTION_KEY` (required): the deployment's encryption secret.
  **If the deployment ever ran with the old JWT_SECRET fallback**
  (`ENCRYPTION_KEY` unset), set `ENCRYPTION_KEY` to the old JWT_SECRET
  value first — v1 rows decrypt under it. After migrating, rotate
  JWT_SECRET.
- `MONGODB_URI` (default `mongodb://127.0.0.1:27017/agentflow-live`):
  the deployment's MongoDB. `--db <name>` and `--uri <uri>` flags
  override. A `.env.local` in the working directory is read for these
  two variables only; environment variables win.

## If rows fail

A failed row means its value looks like an encrypted payload but does
not decrypt under the supplied key — wrong key, tampered value, or a
malformed payload. The script leaves it untouched and exits 1.

- First check the key: re-run with the deployment's actual
  `ENCRYPTION_KEY` (or the old JWT_SECRET value, per above).
- If it still fails, the row's key material is unrecoverable from the
  stored value. Do not delete the row blindly: note its `_id` from the
  script output, find which agent / credential / provider key it
  belongs to, and have the owner re-enter the key through the app —
  the next save encrypts it as v2.

## After the migration

Once every deployment has migrated and the script reports 0 v1 rows
everywhere, `scripts/migrate-v1-to-v2.mjs` is the only place a v1
reader still exists. It can then be deleted.
