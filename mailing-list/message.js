// Turns what the owner wrote into an email: simple text in, a plain part and an HTML part out.
// Also makes and reads unsubscribe links.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

const esc = (s) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const oneLine = (s) => String(s).replace(/[\r\n\t\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
// Anyone can type a name into the form, so only something that looks like a name is used: letters, ' and -.
const firstName = (name) => { const n = oneLine(name || '').split(' ')[0]; return n.length <= 40 && /^[\p{L}\p{M}'’-]+$/u.test(n) ? n : ''; };
const LINK = /\[([^\]\n]{1,300})\]\((https:\/\/[^\s)]{1,1000}|mailto:[^\s)]{1,300})\)/g;

/** "Hi {name}," becomes "Hi Sam," or, with no name, "Hi there,". */
export const fill = (text, { name, organization }) => text.replaceAll('{organization}', () => organization).replaceAll('{name}', () => firstName(name) || 'there');

function inline(s) {
  const out = [];
  let at = 0;
  const words = (t) => esc(t).replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  for (const m of s.matchAll(LINK)) {
    out.push(words(s.slice(at, m.index)), `<a href="${esc(m[2])}">${words(m[1])}</a>`);
    at = m.index + m[0].length;
  }
  return out.join('') + words(s.slice(at));
}
/** Blank lines make paragraphs, "- " makes a list, **bold**, [words](https://link). Nothing else, and no raw HTML. */
export function toHtml(body) {
  return body.replace(/\r\n?/g, '\n').trim().split(/\n\s*\n/).map((block) => {
    const lines = block.split('\n');
    if (lines.every((l) => /^\s*- /.test(l))) return `<ul>${lines.map((l) => `<li>${inline(l.replace(/^\s*- /, ''))}</li>`).join('')}</ul>`;
    return `<p>${lines.map(inline).join('<br>')}</p>`;
  }).join('\n');
}
export const toText = (body) => body.replace(/\r\n?/g, '\n').trim().replace(LINK, (_, words, href) => (words === href ? href : `${words} (${href})`)).replace(/\*\*([^*\n]+)\*\*/g, '$1');

/** The whole email as people see it. `test` adds a line saying so. */
export function compose({ subject, body, name, organization, address, unsubscribe }) {
  const who = { name, organization };
  const text = fill(body, who);
  const why = `You're getting this because you signed up for updates from ${organization} or know us already.`;
  return {
    subject: oneLine(fill(subject, who)),
    text: `${toText(text)}\n\n--\n${why}\nUnsubscribe: ${unsubscribe}\n${organization}, ${address}\n`,
    html: `<!doctype html><html><body style="margin:0;padding:24px;font:16px/1.55 Arial,Helvetica,sans-serif;color:#1f242a"><div style="max-width:600px">
${toHtml(text)}
<p style="margin-top:36px;padding-top:14px;border-top:1px solid #cccccc;font-size:13px;color:#59616a">${esc(why)}<br><a href="${esc(unsubscribe)}" style="color:#59616a">Unsubscribe</a><br>${esc(organization)}, ${esc(address)}</p>
</div></body></html>`,
  };
}

// A header can only hold plain letters, so anything else is written in encoded pieces of at most 75 characters.
function header(s) {
  const v = oneLine(s);
  if (/^[\x20-\x7e]*$/.test(v)) return v;
  const pieces = [''];
  for (const c of v) {
    if (Buffer.byteLength(pieces.at(-1) + c) > 42) pieces.push('');
    pieces[pieces.length - 1] += c;
  }
  return pieces.map((p) => `=?UTF-8?B?${Buffer.from(p).toString('base64')}?=`).join('\r\n ');
}
const quotedName = (s) => { const h = header(s); return h.startsWith('=?') ? h : `"${h.replace(/["\\]/g, '')}"`; };
const wrapped = (s) => Buffer.from(s).toString('base64').replace(/.{76}/g, '$&\r\n');

/** The email in the form Gmail takes. `unsubscribe` adds the one-click headers. */
export function toRaw({ from, fromName, to, subject, text, html, unsubscribe }) {
  const edge = `b${randomBytes(12).toString('hex')}`;
  return [
    `From: ${quotedName(fromName)} <${oneLine(from)}>`,
    `To: ${oneLine(to)}`,
    `Subject: ${header(subject)}`,
    ...(unsubscribe ? [`List-Unsubscribe: <${unsubscribe}>`, 'List-Unsubscribe-Post: List-Unsubscribe=One-Click'] : []),
    'MIME-Version: 1.0',
    ...(html ? [`Content-Type: multipart/alternative; boundary="${edge}"`, '',
      `--${edge}`, 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', wrapped(text),
      `--${edge}`, 'Content-Type: text/html; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', wrapped(html),
      `--${edge}--`, ''] : ['Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', wrapped(text), '']),
  ].join('\r\n');
}

// ---- unsubscribe links ----
// The link holds the address, encrypted, so nobody can read it from the link or make one for someone else.
const keyOf = (secret) => createHash('sha256').update(`unsubscribe:${secret}`).digest();
export function linkFor(publicUrl, secret, email) {
  const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', keyOf(secret), iv);
  const body = Buffer.concat([c.update(email, 'utf8'), c.final()]);
  return `${publicUrl}/u/${Buffer.concat([iv, c.getAuthTag(), body]).toString('base64url')}`;
}
export function emailFrom(secret, code) {
  try {
    const b = Buffer.from(code, 'base64url');
    if (b.length < 30) return null;
    const d = createDecipheriv('aes-256-gcm', keyOf(secret), b.subarray(0, 12), { authTagLength: 16 });
    d.setAuthTag(b.subarray(12, 28));
    return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
  } catch { return null; }
}
