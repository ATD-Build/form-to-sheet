// Requests from the owner's admin are signed. The admin holds the private key; this service holds only the
// public one, so neither the public part nor anyone editing the Sheet can write an email that gets sent.
import { createPublicKey, verify } from 'node:crypto';

const FRESH_MS = 5 * 60_000;
export function createChecker(publicKey) {
  const key = publicKey ? createPublicKey({ key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki' }) : null;
  /** The signed text as an object, or null. */
  const open = (text, signature) => {
    try {
      if (!key || !verify(null, Buffer.from(text), key, Buffer.from(signature, 'base64'))) return null;
      const o = JSON.parse(text);
      return o && typeof o === 'object' ? o : null;
    } catch { return null; }
  };
  return { on: !!key, open, fresh: (o) => Math.abs(Date.now() - Date.parse(o.at)) < FRESH_MS };
}
/** An email the admin wrote, checked again on both sides. Says what is wrong, or nothing. */
export function problemWith(u) {
  if (typeof u.id !== 'string' || !/^u-[a-z0-9-]{8,60}$/.test(u.id)) return 'The email has no proper id.';
  if (u.kind !== 'test' && u.kind !== 'list') return 'Pick a test or the whole list.';
  if (typeof u.subject !== 'string' || !u.subject.trim() || u.subject.length > 200) return 'Write a subject (up to 200 characters).';
  if (typeof u.body !== 'string' || !u.body.trim() || u.body.length > 20_000) return 'Write the email (up to 20,000 characters).';
  if (typeof u.sendAt !== 'string' || !Number.isFinite(Date.parse(u.sendAt))) return 'Pick a date and time to send.';
  if (typeof u.now !== 'boolean') return 'Send now, or pick a time.';
  return '';
}
