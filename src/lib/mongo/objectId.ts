/**
 * Shared Mongo ObjectId helpers (dedup lane M-2 / MERGE-8, from C3
 * F7 + F8).
 *
 * `isValidObjectIdString` keeps the `unknown` signature (the wider of
 * the two copies): it narrows to `string` and only then tests the
 * 24-hex shape. `toObjectId` takes the string the callers already
 * validated and returns an ObjectId, or null when it is not one.
 */
import { ObjectId } from 'mongodb'

export function isValidObjectIdString(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-fA-F]{24}$/.test(value)
}

export function toObjectId(value: string): ObjectId | null {
  return isValidObjectIdString(value) ? new ObjectId(value) : null
}
