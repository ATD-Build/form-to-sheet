// Newsletters, sent from the practice's own Google Workspace. The mailing lists, who unsubscribed and who was sent
// what all live in one Google Sheet (NEWSLETTER_SHEET_ID) in the practice's account. The website only writes the
// email; it never holds an address.
//
// The Sheet:
//   - each list is a tab with a header row holding an "Email" column (and optionally "First name" and a "Status"
//     column: a row whose status says "unsubscribed" is skipped). A Squarespace export can be imported as it is.
//   - "Unsubscribed": everyone who used an unsubscribe link. Nobody on it is ever sent a newsletter again.
//   - "Sent": one row per address per newsletter (when, which newsletter, address, result), so a send picks up where
//     it stopped and nobody gets the same newsletter twice. It is also how the daily limit is counted.
import { createHmac, timingSafeEqual } from 'node:crypto';

export const UNSUB_TAB = 'Unsubscribed';
export const SENT_TAB = 'Sent';
export const SIGNUP_TAB = 'Newsletter subscribers';
const RESERVED = new Set([UNSUB_TAB, SENT_TAB, 'Service check']);
const BATCH = 40; // addresses per call; the website calls again until the newsletter is out
const ADDRESS = /^[A-Za-z0-9._%+'-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;
const LOCAL_TZ = 'America/Denver';

export const day = (d = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: LOCAL_TZ }).format(d);
const norm = (e) => String(e || '').trim().toLowerCase();
const escHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const header = (v) => String(v).replace(/[\r\n]+/g, ' ').trim();
const word = (v) => `=?UTF-8?B?${Buffer.from(header(v)).toString('base64')}?=`;
const b64lines = (s) => Buffer.from(s).toString('base64').replace(/.{76}/g, '$&\r\n');

/** Reads a list tab: who is on it, by its header row. */
export function readList(values) {
  const [head = [], ...rows] = values || [];
  const h = head.map((c) => String(c).trim().toLowerCase());
  const at = (re) => h.findIndex((c) => re.test(c));
  const ei = at(/^e-?mail( address)?$/), fi = at(/^first( name)?$|^name$/), si = at(/status/);
  if (ei < 0) return [];
  const seen = new Set(), out = [];
  for (const r of rows) {
    const email = norm(r[ei]);
    if (!ADDRESS.test(email) || seen.has(email)) continue;
    if (si >= 0 && /unsub/i.test(String(r[si] || ''))) continue;
    seen.add(email);
    out.push({ email, first: fi >= 0 ? String(r[fi] || '').trim().slice(0, 80) : '' });
  }
  return out;
}

export function sign(key, email) {
  return createHmac('sha256', key).update('unsub:' + norm(email)).digest('base64url').slice(0, 32);
}
export function checkSig(key, email, t) {
  const want = Buffer.from(sign(key, email)), got = Buffer.from(String(t || ''));
  return want.length === got.length && timingSafeEqual(want, got);
}

/** One newsletter message, as Gmail wants it (RFC 822, base64url'd by the caller). */
export function message({ fromName, from, to, subject, html, text, unsub }) {
  const b = 'fy' + Math.random().toString(36).slice(2);
  return [
    `From: ${word(fromName)} <${from}>`, `To: <${header(to)}>`, `Subject: ${word(subject)}`,
    `List-Unsubscribe: <${unsub}>`, 'List-Unsubscribe-Post: List-Unsubscribe=One-Click',
    'MIME-Version: 1.0', `Content-Type: multipart/alternative; boundary="${b}"`, '',
    `--${b}`, 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', b64lines(text.split('{{unsubscribe}}').join(unsub)),
    `--${b}`, 'Content-Type: text/html; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', b64lines(html.split('{{unsubscribe}}').join(escHtml(unsub))),
    `--${b}--`, '',
  ].join('\r\n');
}

/**
 * The newsletter part of the service. `g` gives it the service's own Google helpers: values(sheet, range),
 * append(sheet, tab, rows), ensureTab(sheet, tab, header), tabs(sheet), gmail(raw), secret(name).
 */
export function newsletter(config, g) {
  const sheet = config.newsSheetId;
  const cap = config.newsDailyCap || 1500;
  let key = null, keyUntil = 0;
  const busy = new Set();

  async function theKey() {
    if (Date.now() >= keyUntil) [key, keyUntil] = [await g.secret('newsletter-key'), Date.now() + 10 * 60_000];
    return key;
  }
  /** The website's calls carry the newsletter key. Anything else is refused. */
  async function allowed(req) {
    const k = await theKey();
    const got = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (!k || !got) return false;
    const a = Buffer.from(k), b = Buffer.from(got);
    return a.length === b.length && timingSafeEqual(a, b);
  }
  // The two tabs the service keeps for itself are made the first time they are needed.
  async function ready() {
    await g.ensureTab(sheet, UNSUB_TAB, ['Email', 'When']);
    await g.ensureTab(sheet, SENT_TAB, ['Sent at', 'Newsletter', 'Email', 'Result']);
  }
  async function unsubscribed() {
    return new Set(((await g.values(sheet, `'${UNSUB_TAB}'!A:A`)).values || []).slice(1).map((r) => norm(r[0])));
  }
  async function sentRows() {
    return ((await g.values(sheet, `'${SENT_TAB}'!A:D`)).values || []).slice(1);
  }
  const sentToday = (rows) => rows.filter((r) => r[0] && day(new Date(r[0])) === day() && r[3] === 'sent').length;

  async function lists() {
    await ready();
    const names = (await g.tabs(sheet)).filter((t) => !RESERVED.has(t));
    const gone = await unsubscribed();
    const out = [];
    for (const name of names) {
      const people = readList((await g.values(sheet, `'${name}'!A:Z`)).values);
      if (people.length || name === SIGNUP_TAB) out.push({ name, count: people.filter((p) => !gone.has(p.email)).length });
    }
    return { lists: out, sent_today: sentToday(await sentRows()), daily_limit: cap, from: config.newsFrom };
  }

  /** Sends the next few of one newsletter. Safe to call again and again: it never sends anyone the same one twice. */
  async function send(origin, b) {
    const campaign = String(b.campaign || '').slice(0, 40);
    if (!campaign || typeof b.subject !== 'string' || typeof b.html !== 'string' || typeof b.text !== 'string') return { status: 400, error: 'Send campaign, subject, html and text.' };
    if (!b.html.includes('{{unsubscribe}}') || !b.text.includes('{{unsubscribe}}')) return { status: 400, error: 'The email needs an unsubscribe link ({{unsubscribe}}).' };
    const link = async (email) => `${origin}/unsubscribe?e=${Buffer.from(norm(email)).toString('base64url')}&t=${sign(await theKey(), email)}`;
    const base = { fromName: config.newsName || 'Free Yourself', from: config.newsFrom, subject: b.subject.slice(0, 200), html: b.html, text: b.text };

    // A test copy goes only to the practice's own addresses.
    if (b.test_to) {
      const to = norm(b.test_to);
      if (!ADDRESS.test(to) || !(config.testDomains || []).includes(to.split('@')[1])) return { status: 400, error: 'A test copy goes only to one of the practice\'s own addresses.' };
      await g.gmail(message({ ...base, subject: `[Test] ${base.subject}`, to, unsub: await link(to) }));
      return { status: 200, body: { sent: 1 } };
    }

    const list = String(b.list || '');
    if (!list || RESERVED.has(list) || !(await g.tabs(sheet)).includes(list)) return { status: 404, error: 'There is no list by that name in the newsletter Sheet.' };
    if (busy.has(campaign)) return { status: 409, error: 'That newsletter is already sending.' };
    busy.add(campaign);
    try {
      await ready();
      const people = readList((await g.values(sheet, `'${list}'!A:Z`)).values);
      const gone = await unsubscribed();
      const rows = await sentRows();
      const done = new Set(rows.filter((r) => r[1] === campaign).map((r) => norm(r[2])));
      const skipped = people.filter((p) => gone.has(p.email) && !done.has(p.email)).length;
      const todo = people.filter((p) => !gone.has(p.email) && !done.has(p.email));
      const room = Math.max(0, cap - sentToday(rows));
      const now = todo.slice(0, Math.min(BATCH, room));
      const log = [];
      let sent = 0, failed = 0, stop = '';
      for (const p of now) {
        try {
          await g.gmail(message({ ...base, to: p.email, unsub: await link(p.email) }));
          sent++; log.push([new Date().toISOString(), campaign, p.email, 'sent']);
        } catch (e) {
          // Gmail's own limit, or Workspace not allowing the send: stop and try again later. One bad address: note it, move on.
          if (e.status === 429 || e.status === 401 || e.status === 403 || e.limit) { stop = e.message; break; }
          failed++; log.push([new Date().toISOString(), campaign, p.email, 'failed']);
        }
      }
      if (log.length) await g.append(sheet, SENT_TAB, log);
      const left = todo.length - sent - failed;
      const capped = left > 0 && (room - sent <= 0);
      return { status: 200, body: { total: people.filter((p) => !gone.has(p.email)).length, sent, failed, skipped, left, capped, stop } };
    } finally {
      busy.delete(campaign);
    }
  }

  /** A newsletter sign-up from a form: added to the sign-up list unless they are on it already. */
  async function signUp(email, first, source) {
    if (!sheet) return;
    email = norm(email);
    if (!ADDRESS.test(email)) return;
    await g.ensureTab(sheet, SIGNUP_TAB, ['Email', 'First name', 'Added', 'Source']);
    const people = readList((await g.values(sheet, `'${SIGNUP_TAB}'!A:Z`)).values);
    if (people.some((p) => p.email === email)) return;
    await g.append(sheet, SIGNUP_TAB, [[email, first || '', new Date().toISOString(), source]]);
  }

  async function unsubscribe(email) {
    await ready();
    if ((await unsubscribed()).has(norm(email))) return;
    await g.append(sheet, UNSUB_TAB, [[norm(email), new Date().toISOString()]]);
  }

  const page = (title, body) => `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${escHtml(title)}</title>` +
    `<body style="font:17px/1.5 system-ui,sans-serif;max-width:520px;margin:12vh auto;padding:0 20px;color:#14241f"><h1 style="font-size:26px">${escHtml(title)}</h1>${body}</body></html>`;

  /** GET shows a button (mail programs open links on their own, so a visit alone changes nothing); POST unsubscribes.
   *  A mail program's one-click unsubscribe is the same POST. */
  async function unsubPage(req, url) {
    let email = '';
    try { email = norm(Buffer.from(url.searchParams.get('e') || '', 'base64url').toString('utf8')); } catch { /* unreadable */ }
    const ok = ADDRESS.test(email) && checkSig(await theKey(), email, url.searchParams.get('t'));
    if (!ok) return { status: 400, html: page('That link did not work', '<p>The unsubscribe link may have been cut short. Reply to any of our emails and we will take you off the list.</p>') };
    if (req.method === 'POST') {
      await unsubscribe(email);
      return { status: 200, html: page('You are unsubscribed', `<p>${escHtml(email)} will not get any more newsletters from us.</p>`) };
    }
    return { status: 200, html: page('Unsubscribe from our newsletter?', `<p>${escHtml(email)}</p><form method="post"><button style="font:inherit;padding:10px 18px;border-radius:99px;border:0;background:#14241f;color:#fff;cursor:pointer">Unsubscribe</button></form>`) };
  }

  return { allowed, lists, send, signUp, unsubPage, on: !!sheet };
}
