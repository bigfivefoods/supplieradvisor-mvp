import { timingSafeEqual } from 'crypto';

/**
 * Constant-time secret comparison (length-checked timingSafeEqual).
 * Returns false when either side is empty.
 */
export function timingSafeSecretEqual(
  provided: string | null | undefined,
  expected: string | null | undefined
): boolean {
  const a = Buffer.from(String(provided ?? '').trim(), 'utf8');
  const b = Buffer.from(String(expected ?? '').trim(), 'utf8');
  if (a.length === 0 || b.length === 0 || a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}
