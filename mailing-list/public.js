// The public part: sign-ups, unsubscribe links, and signed requests from the owner's admin.
// It can change the Sheet. It has no access to Gmail, so nothing here can send an email.
import http from 'node:http';
import { EMAIL, UPDATES, PEOPLE, createList, norm } from './list.js';
import { compose, emailFrom } from './message.js';
import { createChecker, problemWith } from './signed.js';

const PER_ADDRESS = 5, WINDOW_MS = 10 * 60_000; // sign-ups one connection may send, and in how long
const SHARING_FOR_MS = 10 * 60_000, KEY_FOR_MS = 10 * 60_000;
const DAY_MS = 86_400_000;

const page = (title, body) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${title}</title></head>
<body style="margin:0;font:18px/1.5 Arial,Helvetica,sans-serif;color:#1f242a;background:#e9ece8"><main style="max-width:460px;margin:12vh auto;padding:32px;background:#fff;border:2px solid #1f242a;border-radius:8px"><h1 style="font-size:26px;margin:0 0 12px">${title}</h1>${body}</main></body></html>`;

export function createPublic(config, google) {
  const sheet = google.sheet(config.sheetId);
  const list = createList(sheet);
  const checker = createChecker(config.adminPublicKey);
  const sent = new Map();
  let share = { state: 'unknown', at: 0 }, captcha = { key: '', state: 'off', until: 0 };

  async function sharing() {
    if (share.state !== 'private' || Date.now() - share.at > SHARING_FOR_MS) share = { state: await sheet.sharing(), at: Date.now() };
    return share.state;
  }
  // No secret by that name: the spam check is off. One that cannot be read: sign-ups are refused until it is fixed.
  async function captchaKey() {
    if (Date.now() < captcha.until) return captcha;
    try {
      const key = await google.secret('recaptcha-secret');
      captcha = { key: key ?? '', state: key ? 'on' : 'off', until: Date.now() + KEY_FOR_MS };
    } catch (e) {
      captcha = { key: '', state: 'failing', until: Date.now() + 30_000 };
      console.error(`The reCAPTCHA key could not be read: ${e.message}`);
    }
    return captcha;
  }
  async function human(token) {
    const c = await captchaKey();
    if (c.state === 'off') return config.mode !== 'on'; // fine for trying it out; never once real welcomes go out
    if (c.state !== 'on' || typeof token !== 'string' || !token || token.length > 4000) return false;
    return google.human(c.key, token, config.recaptchaMinScore);
  }
  function tooMany(address) {
    const now = Date.now(), recent = (sent.get(address) || []).filter((t) => now - t < WINDOW_MS);
    if (sent.size > 5000) sent.clear();
    if (recent.length >= PER_ADDRESS) return sent.set(address, recent), true;
    return sent.set(address, [...recent, now]), false;
  }

  async function signUp(body) {
    const text = (v, max) => (v == null ? '' : typeof v === 'string' && v.trim().length <= max ? v.trim() : null);
    const email = norm(text(body.email, 200)), name = text(body.name, 100), needs = text(body.needs, 1000);
    if (!EMAIL.test(email)) return [400, { ok: false, field: 'email', error: 'Check the email address. Nothing was saved.' }];
    if (!name) return [400, { ok: false, field: 'name', error: 'Add your name (up to 100 characters). Nothing was saved.' }];
    if (needs === null) return [400, { ok: false, field: 'needs', error: 'Please shorten what you need to 1,000 characters. Nothing was saved.' }];
    if (body.optIn !== true) return [400, { ok: false, field: 'optIn', error: 'Tick the box to get updates. Nothing was saved.' }];
    if (!(await human(body.token))) return captcha.state !== 'on' ? [503, { ok: false, error: 'Sign-ups are paused while we fix something on our side. Nothing was saved.' }] : [400, { ok: false, error: 'The spam check did not pass. Please try again. Nothing was saved.' }];
    if ((await sharing()) === 'public') return [503, { ok: false, error: 'Sign-ups are paused for a safety check on our side. Nothing was saved.' }];

    const { ok, no, people } = await list.audience();
    const row = { Email: email, Name: name, Source: config.source, 'Signed up': new Date().toISOString(), 'What they need': needs };
    // Someone who opted out stays opted out: a form anyone can fill in is not proof they came back. The owner is told.
    if (no.has(email)) {
      const back = `asked to come back ${row['Signed up'].slice(0, 10)}`; // one notice a day at most
      if (people.some((p) => norm(p.Email) === email)) await list.setPerson(email, 'To do', back);
      else await list.add(PEOPLE, [{ ...row, Status: 'unsubscribed', 'To do': back }]);
    } else if (!ok.has(email)) await list.add(PEOPLE, [{ ...row, Status: 'subscribed', 'To do': 'welcome' }]);
    // The answer is the same every time, so the form never tells a stranger who is on the list.
    return [200, { ok: true }];
  }

  async function overview() {
    const { ok, people } = await list.audience();
    const sends = await list.sends(), day = Date.now() - DAY_MS;
    const count = (s) => new Set(people.filter((p) => norm(p.Status) === s).map((p) => norm(p.Email))).size;
    return {
      ok: true, sender: await list.health(), captcha: (await captchaKey()).state, mode: config.mode, cap: config.cap, from: config.from, owner: config.owner,
      addressSet: !!config.address, sharing: await sharing(),
      subscribed: ok.size, unsubscribed: count('unsubscribed'), bounced: count('bounced'),
      sentToday: sends.all.filter((s) => s.when > day).length,
      updates: (await list.read(UPDATES)).rows.reverse().slice(0, 50).map((r) => {
        const mine = sends.all.filter((s) => s.id === r.Id);
        const u = checker.open(r.Signed, r.Signature);
        return { id: r.Id, state: u ? r.State : 'not valid', kind: u?.kind ?? 'list', subject: r.Subject, sendAt: r['Send at'], by: r['Written by'], sent: mine.filter((s) => s.result === 'sent').length, problems: mine.filter((s) => s.result !== 'sent' && Date.now() - s.when > 600_000).length };
      }),
    };
  }
  async function admin({ signed, signature }) {
    if (!checker.on) return [503, { ok: false, error: 'The mailing list has no admin key yet. Nothing was changed.' }];
    const o = typeof signed === 'string' && typeof signature === 'string' ? checker.open(signed, signature) : null;
    if (!o || !checker.fresh(o)) return [403, { ok: false, error: 'That request was not signed by the admin. Nothing was changed.' }];
    if (o.do === 'overview') return [200, await overview()];
    if (o.do === 'preview') {
      const problem = problemWith({ id: 'u-preview00', kind: 'test', now: true, sendAt: o.at, subject: o.subject, body: o.body });
      if (problem) return [200, { ok: false, error: problem }];
      return [200, { ok: true, ...compose({ subject: o.subject, body: o.body, name: typeof o.name === 'string' ? o.name : '', organization: config.organization, address: config.address || '[mailing address not set yet]', unsubscribe: `${config.publicUrl}/u/preview` }) }];
    }
    if (o.do === 'save') {
      // The email itself carries its own signature, which the sending part checks again before anything goes out.
      const u = typeof o.update === 'string' && typeof o.updateSignature === 'string' ? checker.open(o.update, o.updateSignature) : null;
      if (!u) return [403, { ok: false, error: 'That email was not signed by the admin. Nothing was saved.' }];
      const problem = problemWith(u);
      if (problem) return [200, { ok: false, error: `${problem} Nothing was saved.` }];
      if (u.kind === 'list' && !config.address) return [200, { ok: false, error: 'The mailing address is not set, and every email needs it. Nothing was saved.' }];
      const before = (await list.read(UPDATES)).rows.find((r) => r.Id === u.id);
      if (before) { // the same button pressed twice is fine; different words under the same id are not
        const b = checker.open(before.Signed, before.Signature);
        if (b?.subject !== u.subject || b?.body !== u.body || b?.kind !== u.kind) return [200, { ok: false, error: 'An earlier version of this email was already saved. Look for it below, then start a new email. The new version was not saved.' }];
        if (before.State !== 'scheduled') return [200, { ok: false, error: `This email is already marked "${before.State}", so nothing was changed. To send it again, start a new email.` }];
        if (b.now !== u.now || (!u.now && b.sendAt !== u.sendAt)) return [200, { ok: false, error: 'This email is already waiting to go out at another time. Cancel it below, then start a new email. Nothing was changed.' }];
      } else await list.add(UPDATES, [{ Id: u.id, State: 'scheduled', Subject: u.subject, 'Send at': u.sendAt, 'Written by': String(u.by ?? ''), Signed: o.update, Signature: o.updateSignature }]);
      return [200, { ok: true, id: u.id }];
    }
    if (o.do === 'cancel') {
      const row = (await list.read(UPDATES)).rows.find((r) => r.Id === o.id);
      if (!row || row.State !== 'scheduled') return [200, { ok: false, error: 'That email is not waiting to be sent. Nothing was changed.' }];
      await list.setUpdateState(row.Id, 'canceled');
      return [200, { ok: true }];
    }
    return [400, { ok: false, error: 'Unknown request. Nothing was changed.' }];
  }

  // One request from the admin at a time, so a button pressed twice saves one row.
  let last = Promise.resolve();
  const inTurn = (work) => { const r = last.then(work); last = r.catch(() => {}); return r; };

  const readBody = (req, max) => new Promise((resolve, reject) => {
    let size = 0;
    const parts = [];
    req.on('data', (c) => { size += c.length; if (size > max) reject(Object.assign(new Error('too big'), { tooBig: true })); else parts.push(c); });
    req.on('end', () => resolve(Buffer.concat(parts).toString('utf8')));
    req.on('error', reject);
  });
  const parse = (s) => { try { const o = JSON.parse(s); return o && typeof o === 'object' && !Array.isArray(o) ? o : null; } catch { return null; } };

  return http.createServer(async (req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    const base = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' };
    const json = (code, body, headers = {}) => { res.writeHead(code, { ...base, 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(body)); };
    const html = (code, title, body) => { res.writeHead(code, { ...base, 'content-type': 'text/html; charset=utf-8', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'" }); res.end(page(title, body)); };
    let cors = {};
    try {
      if (path === '/status' && req.method === 'GET') {
        let ok = true;
        try { await list.getReady(); } catch (e) { ok = false; console.error(`Check failed: ${e.message}`); }
        const c = await captchaKey(), s = await sharing();
        return json(200, { state: ok && s !== 'public' && c.state !== 'failing' && (c.state === 'on' || config.mode !== 'on') ? 'working' : 'down', sheet: ok ? 'ok' : 'failing', sheet_sharing: s, captcha: c.state, admin_key: checker.on ? 'set' : 'not set', mode: config.mode });
      }
      if (path.startsWith('/u/')) {
        const email = emailFrom(config.linkSecret, path.slice(3));
        const contact = `email <a href="mailto:${config.from}">${config.from}</a>`;
        if (!email) return html(404, 'This link is not valid', `<p>To stop getting emails, ${contact} and we'll take you off the list.</p>`);
        // Opening the link changes nothing: mail scanners open links on their own. The button, or the
        // mail app's own one-click unsubscribe, sends a POST.
        if (req.method === 'GET') return html(200, 'Unsubscribe?', `<p>You won't get any more updates from us.</p><form method="post"><button style="font:inherit;font-weight:bold;padding:12px 18px;border:0;border-radius:6px;background:#1f242a;color:#fff;cursor:pointer">Unsubscribe</button></form>`);
        if (req.method !== 'POST') return html(405, 'Nothing changed', '<p>Open the link again and press the button.</p>');
        req.resume();
        try { await list.block(email, 'unsubscribed', 'unsubscribed'); }
        catch (e) {
          console.error(`An unsubscribe could not be saved: ${e.message}`);
          return html(502, "That didn't go through", `<p>You may still be on the list. Please try again in a minute, or ${contact}.</p>`);
        }
        return html(200, "You're unsubscribed", "<p>You won't get any more updates from us.</p>");
      }
      if (path === '/admin' && req.method === 'POST') {
        const body = parse(await readBody(req, 100_000));
        return json(...(await inTurn(() => admin(body ?? {}))));
      }
      if (path !== '/signup') return json(404, { ok: false, error: 'Nothing is at this address.' });

      const origin = (req.headers.origin || '').replace(/\/$/, '');
      if (!origin || !config.allowedOrigins.includes(origin)) return json(403, { ok: false, error: 'This form only accepts sign-ups from its own website. Nothing was saved.' });
      cors = { 'access-control-allow-origin': origin, vary: 'Origin' };
      if (req.method === 'OPTIONS') return json(200, {}, { ...cors, 'access-control-allow-methods': 'POST', 'access-control-allow-headers': 'content-type', 'access-control-max-age': '600' });
      if (req.method !== 'POST') return json(405, { ok: false, error: 'Send the form with POST. Nothing was saved.' }, cors);
      // Google adds the real address at the end; anything before it was typed by the sender.
      const address = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',').at(-1).trim();
      if (tooMany(address)) return json(429, { ok: false, error: 'Too many sign-ups from this connection. Please wait a few minutes. Nothing was saved.' }, cors);
      const body = parse(await readBody(req, 10_000));
      if (!body) return json(400, { ok: false, error: 'The form could not be read. Nothing was saved.' }, cors);
      if (body.company) return json(200, { ok: true }, cors); // the hidden field people never see
      const [code, answer] = await signUp(body);
      return json(code, answer, cors);
    } catch (e) {
      if (e.tooBig) return json(413, { ok: false, error: 'That is too long. Nothing was saved.' }, { ...cors, connection: 'close' });
      console.error(`Unexpected problem: ${e.message}`);
      return json(502, { ok: false, error: 'Something went wrong on our side, so this may not have been saved. Please try again.' }, cors);
    }
  });
}
