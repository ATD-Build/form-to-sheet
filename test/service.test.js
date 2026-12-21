// Runs the service against a pretend Google on this computer. Every entry here is made up.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createApp } from '../server.js';

const SITE = 'https://example-practice.test';
const FORMS = () => ({ forms: [
  { id: 'contact', name: 'Contact form', fields: [
    { name: 'name', label: 'Your name', type: 'text', required: true },
    { name: 'email', label: 'Email', type: 'email', required: true },
    { name: 'topic', label: 'Topic', type: 'choice', options: ['Billing', 'Other'] },
    { name: 'message', label: 'Message', type: 'long', required: true },
    { name: 'ok', label: 'OK to email back', type: 'checkbox' },
  ] },
  { id: 'feedback', name: 'Share feedback', fields: [{ name: 'message', label: 'Feedback', type: 'long', required: true }] },
] });
const fake = { tabs: [], cells: {}, rows: [], fail: false, calls: [], human: true, badSecret: false, key: null, keyDenied: false, open: false, forms: FORMS(), siteKey: null, told: [], mails: [], subs: [], dwd: true, news: {}, newsKey: null, gmailFail: null };
let google, googleUrl;
const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${s.address().port}`)));

before(async () => {
  google = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const url = decodeURIComponent(req.url);
      const json = (code, b) => (res.writeHead(code, { 'content-type': 'application/json' }), res.end(JSON.stringify(b)));
      if (url.startsWith('/spreadsheets/d/')) return fake.open ? json(200, {}) : json(401, {});
      if (url.startsWith('/forms.json')) return fake.forms === null ? json(500, {}) : json(200, fake.forms);
      if (url.startsWith('/project')) return res.end('pretend-project');
      if (url.startsWith('/v1/projects/pretend-project/secrets/recaptcha-secret/')) return fake.keyDenied ? json(403, {}) : fake.key === null ? json(404, {}) : json(200, { payload: { data: Buffer.from(fake.key).toString('base64') } });
      if (url.startsWith('/v1/projects/pretend-project/secrets/newsletter-key/')) return fake.newsKey === null ? json(404, {}) : json(200, { payload: { data: Buffer.from(fake.newsKey).toString('base64') } });
      if (url.startsWith('/v1/projects/pretend-project/secrets/site-key/')) return fake.siteKey === null ? json(404, {}) : json(200, { payload: { data: Buffer.from(fake.siteKey).toString('base64') } });
      if (url.startsWith('/email')) return res.end('form-to-sheet@pretend-project.iam.gserviceaccount.com');
      if (url.startsWith('/notify')) return fake.told.push({ auth: req.headers.authorization, body: JSON.parse(raw) }), json(200, {});
      if (url.startsWith('/token')) return json(200, { access_token: 'pretend', expires_in: 3600 });
      if (url.startsWith('/v1/projects/-/serviceAccounts/')) return json(200, { signedJwt: 'pretend.jwt.' + Buffer.from(JSON.parse(raw).payload).toString('base64url') });
      if (url.startsWith('/oauth')) return fake.dwd ? json(200, { access_token: 'gmail-pretend', expires_in: 3600 }) : json(401, { error: 'unauthorized_client' });
      if (url.startsWith('/gmail/') && fake.gmailFail) return json(fake.gmailFail, {});
      if (url.startsWith('/gmail/')) return fake.mails.push({ auth: req.headers.authorization, raw: Buffer.from(JSON.parse(raw).raw, 'base64url').toString('utf8') }), json(200, { id: 'm1' });
      if (url.startsWith('/subscribe')) return fake.subs.push({ auth: req.headers.authorization, body: JSON.parse(raw) }), json(200, { added: true });
      if (url.startsWith('/verify')) return json(200, fake.badSecret ? { success: false, 'error-codes': ['invalid-input-secret'] } : { success: fake.human, score: fake.human ? 0.9 : 0.1 });
      if (url.startsWith('/v4/spreadsheets/news-sheet')) {
        const N = fake.news, body = raw ? JSON.parse(raw) : null;
        if (url.includes(':batchUpdate')) { body.requests.forEach((q) => (N[q.addSheet.properties.title] = [])); return json(200, {}); }
        const m = url.match(/\/values\/'([^']+)'!([A-Z0-9:]+)/);
        if (!m) return json(200, { sheets: Object.keys(N).map((title) => ({ properties: { title } })) });
        const tab = N[m[1]];
        if (!tab) return json(400, {});
        if (url.includes(':append')) { tab.push(...body.values); return json(200, {}); }
        if (req.method === 'PUT') { tab[0] = body.values[0]; return json(200, {}); }
        return json(200, tab.length ? { values: tab } : {});
      }
      fake.calls.push(`${req.method} ${url}`);
      if (fake.fail) return json(500, { error: 'pretend outage' });
      const body = raw ? JSON.parse(raw) : null;
      if (url.includes(':batchUpdate')) return body.requests.forEach((q) => fake.tabs.push(q.addSheet.properties.title)), json(200, {});
      if (url.includes(':append')) return fake.rows.push(body.values[0]), json(200, {});
      if (url.includes('/values/') && req.method === 'PUT') return (fake.cells[url.split('/values/')[1].split('?')[0]] = body.values[0]), json(200, {});
      if (url.includes('/values/')) { const top = fake.cells[`${url.split('/values/')[1].split('!')[0]}!A1`]; return json(200, top ? { values: [top] } : {}); }
      return json(200, { sheets: fake.tabs.map((title) => ({ properties: { title } })) });
    });
  });
  googleUrl = await listen(google);
});
after(() => google.close());
beforeEach(() => Object.assign(fake, { tabs: ['Sheet1'], cells: {}, rows: [], fail: false, calls: [], human: true, badSecret: false, key: null, keyDenied: false, open: false, forms: FORMS(), siteKey: null, told: [], mails: [], subs: [], dwd: true, news: {}, newsKey: null, gmailFail: null }));

async function start(extra = {}) {
  const app = createApp({ sheetId: 'pretend-sheet', allowedOrigins: [SITE], recaptchaMinScore: 0.5, ...extra }, { sheets: googleUrl, secrets: googleUrl, docs: googleUrl, forms: `${googleUrl}/forms.json`, project: `${googleUrl}/project`, email: `${googleUrl}/email`, notify: `${googleUrl}/notify`, token: `${googleUrl}/token`, verify: `${googleUrl}/verify`, iam: googleUrl, oauth: `${googleUrl}/oauth`, gmail: googleUrl, subscribe: `${googleUrl}/subscribe` });
  const url = await listen(app);
  return { url, stop: () => app.close() };
}
const good = () => ({ first: 'Test', last: 'Person', email: 'test@example.com', reach: 'email', where: 'online', lang: 'en', pay: 'Medicaid', note: 'Made-up entry.', news: true });
const post = (url, body, origin = SITE, raw) => fetch(`${url}/submit`, { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: raw || JSON.stringify(body) });

test('a good entry becomes one row, under a header row, on tabs the service made itself', async () => {
  const s = await start();
  const r = await post(s.url, { ...good(), therapist: 'lauren-rose' });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true });
  assert.deepEqual(fake.tabs, ['Sheet1', 'Waitlist', 'Service check']);
  assert.equal(fake.cells["'Waitlist'!A1"][1], 'First name');
  assert.equal(fake.rows.length, 1);
  assert.deepEqual(fake.rows[0].slice(1), ['Test', 'Person', 'test@example.com', '', 'email', 'lauren-rose', '', 'online', 'en', 'Medicaid', '', '', 'Made-up entry.', '', 'Yes']);
  assert.equal(fake.rows[0].length, fake.cells["'Waitlist'!A1"].length);
  s.stop();
});

test('entries are stored as plain text, so a formula cannot run', async () => {
  const s = await start();
  await post(s.url, { ...good(), note: '=IMPORTXML("http://x","//a")' });
  assert.ok(fake.calls.some((c) => c.includes(':append') && c.includes('valueInputOption=RAW')));
  s.stop();
});

test('another website is refused and nothing is saved', async () => {
  const s = await start();
  for (const origin of ['https://somewhere-else.test', '']) {
    const r = await fetch(`${s.url}/submit`, { method: 'POST', headers: origin ? { origin } : {}, body: JSON.stringify(good()) });
    assert.equal(r.status, 403);
  }
  assert.equal(fake.rows.length, 0);
  s.stop();
});

test('the hidden trap field: told ok, nothing saved', async () => {
  const s = await start();
  const r = await post(s.url, { ...good(), company: 'Spam Inc' });
  assert.equal(r.status, 200);
  assert.equal(fake.rows.length, 0);
  s.stop();
});

test('missing, malformed and oversized answers are refused', async () => {
  const s = await start({ allowedOrigins: [SITE] });
  const bad = [{ ...good(), email: 'not-an-email' }, { ...good(), first: '' }, { ...good(), lang: 'xx' }, { ...good(), dob: 'yesterday' }, { ...good(), first: { a: 1 } }];
  for (const b of bad.slice(0, 4)) assert.equal((await post(s.url, b)).status, 400);
  s.stop();
  const t = await start();
  assert.equal((await post(t.url, bad[4])).status, 400);
  assert.equal((await post(t.url, null, SITE, '{not json')).status, 400);
  assert.equal((await post(t.url, { ...good(), note: 'x'.repeat(30_000) })).status, 413);
  assert.equal(fake.rows.length, 0);
  t.stop();
});

test('one connection is slowed down after five entries', async () => {
  const s = await start();
  const codes = [];
  for (let i = 0; i < 6; i++) codes.push((await post(s.url, good())).status);
  assert.deepEqual(codes, [200, 200, 200, 200, 200, 429]);
  assert.equal(fake.rows.length, 5);
  s.stop();
});

test('the spam check: a failed check saves nothing, a passed one saves', async () => {
  fake.key = 'pretend-secret';
  const s = await start();
  assert.equal((await post(s.url, good())).status, 400); // no token from the page
  fake.human = false;
  assert.equal((await post(s.url, { ...good(), token: 'tok' })).status, 400);
  assert.equal(fake.rows.length, 0);
  fake.human = true;
  assert.equal((await post(s.url, { ...good(), token: 'tok' })).status, 200);
  assert.equal(fake.rows.length, 1);
  s.stop();
});

test('status says working, and holds nothing a visitor typed', async () => {
  const s = await start();
  await fetch(`${s.url}/status`); // the first status call runs the check that writes to the Sheet
  await post(s.url, good());
  const r = await fetch(`${s.url}/status`);
  const j = await r.json();
  assert.equal(j.state, 'working');
  assert.deepEqual(Object.keys(j).sort(), ['captcha', 'email', 'failed_saves_last_hour', 'last_check', 'newsletter', 'other_sheets', 'service_email', 'sheet', 'sheet_sharing', 'state', 'version']);
  assert.ok(!/Test|Person|example\.com|Made-up/.test(JSON.stringify(j)));
  assert.equal(fake.cells["'Service check'!A1:B1"][0], 'Last check by the form service');
  s.stop();
});

test('when the Sheet cannot be reached: the visitor is told, and status says down', async () => {
  const s = await start();
  fake.fail = true;
  const r = await post(s.url, good());
  assert.equal(r.status, 502);
  assert.match((await r.json()).error, /Nothing was saved/);
  const j = await (await fetch(`${s.url}/status`)).json();
  assert.equal(j.state, 'down');
  assert.equal(j.sheet, 'failing');
  assert.equal(j.failed_saves_last_hour, 1);
  s.stop();
});

test('a wrong spam-check key shows up in status', async () => {
  fake.key = 'wrong';
  fake.badSecret = true;
  const s = await start();
  await post(s.url, { ...good(), token: 'tok' });
  const j = await (await fetch(`${s.url}/status`)).json();
  assert.equal(j.captcha, 'failing');
  assert.equal(j.state, 'degraded');
  s.stop();
});

test('there is no way to read entries back', async () => {
  const s = await start();
  await post(s.url, good());
  for (const p of ['/', '/submit', '/entries', '/export']) {
    const r = await fetch(`${s.url}${p}`, { headers: { origin: SITE } });
    assert.ok([404, 405].includes(r.status));
    assert.ok(!/Person|example\.com/.test(await r.text()));
  }
  assert.ok(!fake.calls.some((c) => c.startsWith('GET') && /A1:[B-Z]|A2|:append/.test(c)), 'the service never asks Google for stored entries');
  s.stop();
});

test('a reCAPTCHA key that cannot be read: entries are refused and status says so', async () => {
  fake.keyDenied = true;
  const s = await start();
  assert.equal((await post(s.url, { ...good(), token: 'tok' })).status, 400);
  assert.equal(fake.rows.length, 0);
  const j = await (await fetch(`${s.url}/status`)).json();
  assert.equal(j.captcha, 'failing');
  assert.equal(j.state, 'degraded');
  s.stop();
});

test('status recovers as soon as an entry is saved after a failure', async () => {
  const s = await start();
  fake.fail = true;
  assert.equal((await (await fetch(`${s.url}/status`)).json()).state, 'down');
  fake.fail = false;
  assert.equal((await post(s.url, good())).status, 200);
  const j = await (await fetch(`${s.url}/status`)).json();
  assert.equal(j.sheet, 'ok');
  assert.equal(j.state, 'working');
  s.stop();
});

test('a Sheet opened to anyone with the link: status warns, entries are refused, and it recovers when fixed', async () => {
  const s = await start();
  assert.equal((await (await fetch(`${s.url}/status`)).json()).sheet_sharing, 'private');
  assert.equal((await post(s.url, good())).status, 200);
  fake.open = true;
  await new Promise((r) => setTimeout(r, 5));
  // The next entry is only refused once the service looks again, so force a fresh look the way a restart would.
  const t2 = await start();
  const r = await post(t2.url, good());
  assert.equal(r.status, 503);
  assert.match((await r.json()).error, /Nothing was saved/);
  const j = await (await fetch(`${t2.url}/status`)).json();
  assert.equal(j.state, 'down');
  assert.equal(j.sheet_sharing, 'public');
  assert.match(j.warning, /anyone with the link/);
  assert.equal(fake.rows.length, 1);
  fake.open = false;
  assert.equal((await post(t2.url, good())).status, 200);
  assert.equal(fake.rows.length, 2);
  s.stop(); t2.stop();
});

test('Open waitlist forwards to the Sheet and shows nothing itself', async () => {
  const s = await start();
  const r = await fetch(`${s.url}/open`, { redirect: 'manual' });
  assert.equal(r.status, 302);
  assert.equal(r.headers.get('location'), 'https://docs.google.com/spreadsheets/d/pretend-sheet/edit');
  s.stop();
});

const send = (url, id, body) => fetch(`${url}/submit/${id}`, { method: 'POST', headers: { origin: SITE, 'content-type': 'application/json' }, body: JSON.stringify(body) });
const hello = () => ({ name: 'Test Person', email: 'test@example.com', topic: 'Other', message: 'Made-up message.', ok: true });

test('a form the website describes gets its own tab, with its questions as the column titles', async () => {
  const s = await start();
  assert.equal((await send(s.url, 'contact', hello())).status, 200);
  assert.equal((await send(s.url, 'feedback', { message: 'Made-up feedback.' })).status, 200);
  assert.ok(fake.tabs.includes('Contact form') && fake.tabs.includes('Share feedback'));
  assert.deepEqual(fake.cells["'Contact form'!A1"], ['Received', 'Your name', 'Email', 'Topic', 'Message', 'OK to email back']);
  assert.deepEqual(fake.rows[0].slice(1), ['Test Person', 'test@example.com', 'Other', 'Made-up message.', 'Yes']);
  assert.deepEqual(fake.rows[1].slice(1), ['Made-up feedback.']);
  assert.equal((await post(s.url, good())).status, 200); // the built-in waitlist still works beside them
  s.stop();
});

test('a described form refuses wrong answers and unknown forms, and saves nothing', async () => {
  const s = await start();
  for (const bad of [{ ...hello(), name: '' }, { ...hello(), email: 'nope' }, { ...hello(), topic: 'Something else' }, { ...hello(), ok: 'yes' }]) {
    assert.equal((await send(s.url, 'contact', bad)).status, 400);
  }
  assert.equal((await send(s.url, 'no-such-form', hello())).status, 404);
  assert.equal(fake.rows.length, 0);
  s.stop();
});

test('a question added later becomes a new column at the end, and moved columns still line up', async () => {
  const s = await start();
  fake.tabs.push('Contact form');
  fake.cells["'Contact form'!A1"] = ['Email', 'Received', 'Your name', 'An old question'];
  assert.equal((await send(s.url, 'contact', hello())).status, 200);
  assert.deepEqual(fake.cells["'Contact form'!A1"], ['Email', 'Received', 'Your name', 'An old question', 'Topic', 'Message', 'OK to email back']);
  assert.equal(fake.rows[0][0], 'test@example.com');
  assert.deepEqual(fake.rows[0].slice(2), ['Test Person', '', 'Other', 'Made-up message.', 'Yes']);
  s.stop();
});

test('when the website cannot say which forms exist, the form is refused and nothing is saved', async () => {
  const s = await start();
  fake.forms = null;
  const r = await send(s.url, 'contact', hello());
  assert.equal(r.status, 503);
  assert.match((await r.json()).error, /Nothing was saved/);
  assert.equal(fake.rows.length, 0);
  s.stop();
});

test('a list of forms with bad parts: the bad parts are left out', async () => {
  const s = await start();
  fake.forms = { forms: [{ id: 'Bad ID', name: 'x', fields: [] }, { id: 'ok', name: "Service check", fields: [{ name: 'a', label: 'A', type: 'text' }] },
    { id: 'fine', name: 'Fine [form]', fields: [{ name: 'company', label: 'Trap', type: 'text' }, { name: 'a', label: 'A', type: 'nonsense' }, { name: 'b', label: 'B', type: 'text' }] }] };
  assert.equal((await send(s.url, 'ok', { a: 'x' })).status, 404);
  assert.equal((await send(s.url, 'fine', { b: 'Made up' })).status, 200);
  assert.deepEqual(fake.cells["'Fine form'!A1"], ['Received', 'B']);
  s.stop();
});

const ROUTED = 'Routed1Sheet_abcdefghijklmnop';
const OWN = 'OwnSheet_abcdefghijklmnopqrstu';
const waitlistForms = () => ({ forms: [
  { id: 'waitlist', name: 'Therapist waitlist', fields: [
    { name: 'name', label: 'Your name', type: 'text', required: true },
    { name: 'therapist', label: 'Therapist', type: 'choice', required: true, options: ['Pat Example', 'Sam Example'], route: { 'Pat Example': ROUTED, 'Nobody Listed': OWN, 'Sam Example': 'not a sheet id' } },
  ] },
  { id: 'get-matched', name: 'Get matched', sheet: OWN, fields: [{ name: 'name', label: 'Your name', type: 'text', required: true }] },
] });
const postForm = (url, id, body) => fetch(`${url}/submit/${id}`, { method: 'POST', headers: { origin: SITE, 'content-type': 'application/json' }, body: JSON.stringify(body) });

test('a waitlist entry goes to the chosen therapist\'s own Sheet; others go to the main one', async () => {
  fake.forms = waitlistForms();
  const s = await start();
  assert.equal((await postForm(s.url, 'waitlist', { name: 'Test Person', therapist: 'Pat Example' })).status, 200);
  assert.ok(fake.calls.some((c) => c.includes(`/v4/spreadsheets/${ROUTED}/`) && c.includes(':append')), 'routed to the therapist Sheet');
  fake.calls = [];
  assert.equal((await postForm(s.url, 'waitlist', { name: 'Test Person', therapist: 'Sam Example' })).status, 200);
  assert.ok(fake.calls.some((c) => c.includes('/v4/spreadsheets/pretend-sheet/') && c.includes(':append')), 'a therapist with no Sheet uses the main one');
  assert.ok(!fake.calls.some((c) => c.includes('not a sheet id')));
  s.stop();
});

test('a form with a Sheet of its own writes there', async () => {
  fake.forms = waitlistForms();
  const s = await start();
  assert.equal((await postForm(s.url, 'get-matched', { name: 'Test Person' })).status, 200);
  assert.ok(fake.calls.some((c) => c.includes(`/v4/spreadsheets/${OWN}/`) && c.includes(':append')));
  s.stop();
});

test('a routed Sheet open to anyone with the link refuses the entry', async () => {
  fake.forms = waitlistForms();
  const s = await start();
  await fetch(`${s.url}/status`); // the main Sheet is checked while it is private
  fake.open = true;
  const r = await postForm(s.url, 'waitlist', { name: 'Test Person', therapist: 'Pat Example' });
  assert.equal(r.status, 503);
  assert.equal(fake.rows.length, 0);
  s.stop();
});

test('tells the website which form and therapist, never the answers, and only with a key', async () => {
  fake.forms = waitlistForms();
  const s = await start();
  await postForm(s.url, 'waitlist', { name: 'Private Name', therapist: 'Pat Example' });
  assert.equal(fake.told.length, 0, 'no key, nothing sent');
  s.stop();
  fake.siteKey = 'fy_pretend_key';
  const s2 = await start();
  await postForm(s2.url, 'waitlist', { name: 'Private Name', therapist: 'Pat Example' });
  assert.equal(fake.told.length, 1);
  assert.equal(fake.told[0].auth, 'Bearer fy_pretend_key');
  assert.deepEqual(fake.told[0].body, { form: 'waitlist', therapist: 'Pat Example' });
  await postForm(s2.url, 'get-matched', { name: 'Private Name' });
  assert.deepEqual(fake.told[1].body, { form: 'get-matched' });
  assert.ok(!JSON.stringify(fake.told).includes('Private Name'));
  s2.stop();
});

test('status names the service account and the other Sheets', async () => {
  fake.forms = waitlistForms();
  const s = await start();
  await postForm(s.url, 'get-matched', { name: 'Test Person' }); // reads the list of forms
  const st = await (await fetch(`${s.url}/status?fresh=1`)).json();
  assert.equal(st.service_email, 'form-to-sheet@pretend-project.iam.gserviceaccount.com');
  assert.deepEqual(st.other_sheets.map((x) => x.id).sort(), [OWN, ROUTED].sort());
  s.stop();
});

// ---- emailing entries and newsletter sign-ups ----
const MAILFORMS = () => ({ forms: [
  { id: 'contact', name: 'Contact form', email_answers: ['admin@example-practice.test', 'someone@elsewhere.test'], fields: [
    { name: 'first_name', label: 'First name', type: 'text', required: true },
    { name: 'email', label: 'Email', type: 'email', required: true },
    { name: 'message', label: 'Message', type: 'long', required: true },
    { name: 'newsletter', label: 'Sign me up', type: 'checkbox', news: true },
  ] },
  { id: 'newsletter', name: 'Newsletter sign-up', subscribe: 'always', fields: [{ name: 'email', label: 'Email', type: 'email', required: true }] },
] });
const sendForm = (url, id, body) => fetch(`${url}/submit/${id}`, { method: 'POST', headers: { origin: SITE, 'content-type': 'application/json' }, body: JSON.stringify(body) });

test("emails a form's answers from the practice's Workspace, only to the practice's own domain, and tells the website", async () => {
  fake.forms = MAILFORMS(); fake.siteKey = 'site-secret';
  const s = await start({ mailFrom: 'admin@example-practice.test' });
  const r = await sendForm(s.url, 'contact', { first_name: 'Ana', email: 'ana@example.com', message: 'Hello\r\nBcc: evil@x.test', newsletter: false });
  assert.equal(r.status, 200);
  assert.equal(fake.mails.length, 1);
  const m = fake.mails[0];
  assert.equal(m.auth, 'Bearer gmail-pretend');
  assert.match(m.raw, /^To: admin@example-practice\.test\r$/m);
  assert.doesNotMatch(m.raw, /elsewhere\.test/);
  assert.match(m.raw, /^Reply-To: <ana@example\.com>\r$/m);
  assert.doesNotMatch(m.raw, /^Bcc:/m);
  const body = Buffer.from(m.raw.split('\r\n\r\n')[1].replace(/\r\n/g, ''), 'base64').toString('utf8');
  assert.match(body, /Message:\nHello/);
  assert.deepEqual(fake.told[0].body, { form: 'contact', emailed: true });
  assert.equal(fake.subs.length, 0); // the box was not ticked
  s.stop();
});

test('when Workspace has not allowed sending, the entry is still saved and the website sends its own notice', async () => {
  fake.forms = MAILFORMS(); fake.siteKey = 'site-secret'; fake.dwd = false;
  const s = await start({ mailFrom: 'admin@example-practice.test' });
  const r = await sendForm(s.url, 'contact', { first_name: 'Ana', email: 'ana@example.com', message: 'Hi' });
  assert.equal(r.status, 200);
  assert.equal(fake.rows.length, 1);
  assert.equal(fake.mails.length, 0);
  assert.deepEqual(fake.told[0].body, { form: 'contact' });
  assert.equal((await (await fetch(`${s.url}/status`)).json()).email, 'failing');
  s.stop();
});

test('a ticked sign-up box, or a sign-up form, puts only the email and first name on the newsletter Sheet', async () => {
  fake.forms = MAILFORMS(); fake.siteKey = 'site-secret';
  const s = await start({ newsSheetId: 'news-sheet' });
  await sendForm(s.url, 'contact', { first_name: 'Ana', email: 'Ana@Example.com', message: 'Private words', newsletter: true });
  await sendForm(s.url, 'contact', { first_name: 'Ana', email: 'ana@example.com', message: 'Again', newsletter: true });
  await sendForm(s.url, 'contact', { first_name: 'Cy', email: 'cy@example.com', message: 'No thanks', newsletter: false });
  await sendForm(s.url, 'newsletter', { email: 'bo@example.com' });
  const rows = fake.news['Newsletter subscribers'];
  assert.deepEqual(rows[0], ['Email', 'First name', 'Added', 'Source']);
  assert.deepEqual(rows.slice(1).map((r) => [r[0], r[1], r[3]]), [['ana@example.com', 'Ana', 'Contact form'], ['bo@example.com', '', 'Newsletter sign-up']]);
  assert.ok(!JSON.stringify(rows).includes('Private'));
  assert.equal(fake.subs.length, 0); // nothing goes to the website
  s.stop();
});

// ---- newsletters ----
const NEWS = { newsSheetId: 'news-sheet', mailFrom: 'admin@example-practice.test', newsFrom: 'newsletter@example-practice.test', newsDailyCap: 50, publicUrl: 'https://svc.test' };
const nl = (url, path, body, key = 'news-secret') => fetch(`${url}${path}`, { method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
const email = { campaign: '7', list: 'Newsletter subscribers', subject: 'December news', html: '<p>Hi</p><a href="{{unsubscribe}}">Unsubscribe</a>', text: 'Hi\nUnsubscribe: {{unsubscribe}}' };
const subscribers = (n, extra = []) => [['Email Address', 'First Name', 'Subscription Status'], ...Array.from({ length: n }, (_, i) => [`r${i}@example.com`, `R${i}`, 'Subscribed']), ...extra];

test('newsletter calls need the newsletter key', async () => {
  fake.newsKey = 'news-secret'; fake.news = { 'Newsletter subscribers': subscribers(2) };
  const s = await start(NEWS);
  assert.equal((await nl(s.url, '/newsletter/lists', null, 'wrong')).status, 401);
  const r = await (await nl(s.url, '/newsletter/lists')).json();
  assert.deepEqual(r.lists, [{ name: 'Newsletter subscribers', count: 2 }]);
  s.stop();
});

test('sends a newsletter in batches from the alias, never twice, skipping the unsubscribed, and records it in the Sheet', async () => {
  fake.newsKey = 'news-secret';
  fake.news = { 'Newsletter subscribers': subscribers(45, [['gone@example.com', 'G', 'Unsubscribed'], ['r0@example.com', 'dup', 'Subscribed']]), Unsubscribed: [['Email', 'When'], ['r1@example.com', '2026-01-01']], Sent: [['Sent at', 'Newsletter', 'Email', 'Result']] };
  const s = await start({ ...NEWS, newsDailyCap: 1500 });
  const a = await (await nl(s.url, '/newsletter/send', email)).json();
  assert.deepEqual([a.total, a.sent, a.skipped, a.left, a.capped], [44, 40, 1, 4, false]);
  const b = await (await nl(s.url, '/newsletter/send', email)).json();
  assert.deepEqual([b.sent, b.left], [4, 0]);
  assert.equal(fake.mails.length, 44);
  const to = fake.mails.map((m) => m.raw.match(/^To: <(.+)>/m)[1]);
  assert.equal(new Set(to).size, 44);
  assert.ok(!to.includes('r1@example.com') && !to.includes('gone@example.com'));
  const m = fake.mails[0].raw;
  assert.match(m, /^From: =\?UTF-8\?B\?.+\?= <newsletter@example-practice\.test>/m);
  assert.match(m, /^List-Unsubscribe: <https:\/\/svc\.test\/unsubscribe\?e=[^&]+&t=[\w-]+>/m);
  assert.match(m, /^List-Unsubscribe-Post: List-Unsubscribe=One-Click/m);
  assert.equal(fake.news.Sent.length, 45);
  s.stop();
});

test('stops at the daily limit and carries on the next call once there is room', async () => {
  fake.newsKey = 'news-secret';
  const today = new Date().toISOString();
  fake.news = { 'Newsletter subscribers': subscribers(30), Sent: [['Sent at', 'Newsletter', 'Email', 'Result'], ...Array.from({ length: 40 }, (_, i) => [today, 'old', `x${i}@example.com`, 'sent'])] };
  const s = await start(NEWS); // a limit of 50 a day, 40 already used today
  const a = await (await nl(s.url, '/newsletter/send', email)).json();
  assert.deepEqual([a.sent, a.left, a.capped], [10, 20, true]);
  const b = await (await nl(s.url, '/newsletter/send', email)).json();
  assert.deepEqual([b.sent, b.left, b.capped], [0, 20, true]);
  s.stop();
});

test('an unsubscribe link asks first, then takes the address off every list for good', async () => {
  fake.newsKey = 'news-secret';
  fake.news = { 'Newsletter subscribers': subscribers(1) };
  const s = await start(NEWS);
  await nl(s.url, '/newsletter/send', email);
  const link = fake.mails[0].raw.match(/^List-Unsubscribe: <https:\/\/svc\.test(\/unsubscribe\?[^>]+)>/m)[1];
  const look = await fetch(s.url + link);
  assert.match(await look.text(), /Unsubscribe from our newsletter\?/);
  assert.equal(fake.news.Unsubscribed.length, 1); // opening the link changes nothing (header row only)
  const done = await fetch(s.url + link, { method: 'POST', body: 'List-Unsubscribe=One-Click' });
  assert.equal(done.status, 200);
  assert.deepEqual(fake.news.Unsubscribed.slice(1).map((r) => r[0]), ['r0@example.com']);
  const forged = await fetch(s.url + link.replace(/t=[\w-]+/, 't=forged'), { method: 'POST' });
  assert.equal(forged.status, 400);
  const r = await (await nl(s.url, '/newsletter/lists')).json();
  assert.equal(r.lists[0].count, 0);
  s.stop();
});

test('a test copy goes only to the practice\'s own addresses, and an email without an unsubscribe link is refused', async () => {
  fake.newsKey = 'news-secret'; fake.news = { 'Newsletter subscribers': subscribers(1) };
  const s = await start(NEWS);
  assert.equal((await nl(s.url, '/newsletter/send', { ...email, test_to: 'someone@gmail.com' })).status, 400);
  assert.equal((await nl(s.url, '/newsletter/send', { ...email, test_to: 'staff@example-practice.test' })).status, 200);
  assert.match(fake.mails[0].raw, /^Subject: =\?UTF-8\?B\?/m);
  assert.equal((await nl(s.url, '/newsletter/send', { ...email, html: '<p>no link</p>' })).status, 400);
  s.stop();
});

test('when Gmail refuses, the send stops and nothing is marked sent', async () => {
  fake.newsKey = 'news-secret'; fake.news = { 'Newsletter subscribers': subscribers(3), Sent: [['Sent at', 'Newsletter', 'Email', 'Result']] }; fake.gmailFail = 429;
  const s = await start(NEWS);
  const a = await (await nl(s.url, '/newsletter/send', email)).json();
  assert.deepEqual([a.sent, a.left], [0, 3]);
  assert.ok(a.stop);
  assert.equal(fake.news.Sent.length, 1);
  s.stop();
});
