// Receives forms from a website and adds each entry as a row in a Google Sheet, one tab per form.
//
// What it will do:   add a row (POST /submit for the waitlist, POST /submit/<form> for a form the website
//                    describes in its own /forms.json), report its own health (GET /status).
// What it won't do:  read, list, change or delete entries. There is no code path for it.
// What it never logs or reports: anything a visitor typed.
import http from 'node:http';
import { readFileSync } from 'node:fs';

const VERSION = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version;
const GOOGLE = {
  sheets: 'https://sheets.googleapis.com',
  token: 'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token?scopes=https://www.googleapis.com/auth/spreadsheets,https://www.googleapis.com/auth/cloud-platform',
  project: 'http://metadata.google.internal/computeMetadata/v1/project/project-id',
  secrets: 'https://secretmanager.googleapis.com',
  docs: 'https://docs.google.com',
  verify: 'https://www.google.com/recaptcha/api/siteverify',
};
const ENTRIES = 'Waitlist';
const CHECK = 'Service check';
const KEY_NAME = 'recaptcha-secret'; // the reCAPTCHA secret key lives in Secret Manager under this name
const KEY_FOR_MS = 10 * 60_000;
const MAX_BYTES = 20_000;
const PER_ADDRESS = 5; // entries one address may send...
const WINDOW_MS = 10 * 60_000; // ...in this long
const CHECK_EVERY_MS = 10 * 60_000;
const RECHECK_AFTER_FAILING_MS = 30_000; // look again sooner while something is wrong
const FORMS_FOR_MS = 60_000; // how long the website's list of forms is trusted before it is read again
const FORMS_MAX_BYTES = 200_000;
const MAX_FORMS = 40;
const MAX_FIELDS = 40;

// ---- forms the website describes ----
// The website publishes which forms exist and what each one asks: { forms: [{ id, name, fields: [{ name, label, type, required, options }] }] }.
// That list holds questions only, never answers. Everything in it is checked here before it is used.
const KINDS = {
  text: { max: 200 }, long: { max: 5000 }, email: { max: 200, pattern: /^[^\s@]+@[^\s@]+\.[^\s@]+$/ }, phone: { max: 40 },
  date: { max: 10, pattern: /^\d{4}-\d{2}-\d{2}$/ }, choice: { max: 200 }, checkbox: {},
};
const tabName = (name) => name.replace(/[\[\]*?:\/\\']/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 90);
export function readForms(j) {
  const out = new Map();
  for (const f of Array.isArray(j?.forms) ? j.forms.slice(0, MAX_FORMS) : []) {
    if (!f || typeof f.id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,59}$/.test(f.id) || typeof f.name !== 'string') continue;
    const tab = tabName(f.name);
    if (!tab || tab === CHECK || [...out.values()].some((o) => o.tab === tab)) continue;
    const fields = [], labels = new Set(['Received']);
    for (const q of Array.isArray(f.fields) ? f.fields.slice(0, MAX_FIELDS) : []) {
      if (!q || typeof q.name !== 'string' || !/^[a-z][a-z0-9_]{0,39}$/.test(q.name) || q.name === 'company' || q.name === 'token') continue;
      const label = typeof q.label === 'string' ? q.label.replace(/\s+/g, ' ').trim().slice(0, 120) : '';
      if (!label || labels.has(label) || !KINDS[q.type] || fields.some((x) => x.name === q.name)) continue;
      const options = q.type === 'choice' ? (Array.isArray(q.options) ? q.options : []).filter((o) => typeof o === 'string' && o.trim()).map((o) => o.trim().slice(0, 200)).slice(0, 60) : null;
      if (q.type === 'choice' && !options.length) continue;
      labels.add(label);
      fields.push({ name: q.name, label, type: q.type, required: q.required === true, options });
    }
    if (fields.length) out.set(f.id, { tab, fields });
  }
  return out;
}
// One entry for a described form: the answers by column title, or the name of the answer that is wrong.
function readAnswers(form, body) {
  const answers = {};
  for (const f of form.fields) {
    const v = body[f.name];
    if (f.type === 'checkbox') {
      if (v != null && typeof v !== 'boolean') return { problem: f.name };
      if (f.required && v !== true) return { problem: f.name };
      answers[f.label] = v === true ? 'Yes' : 'No';
      continue;
    }
    if (v != null && typeof v !== 'string') return { problem: f.name };
    const s = (v || '').trim(), k = KINDS[f.type];
    if (!s && f.required) return { problem: f.name };
    if (s.length > k.max) return { problem: f.name };
    if (s && k.pattern && !k.pattern.test(s)) return { problem: f.name };
    if (s && f.options && !f.options.includes(s)) return { problem: f.name };
    answers[f.label] = s;
  }
  return { answers };
}

// Every field the form may send, in the order of the Sheet's columns.
const text = (max, required = false) => ({ max, required });
const oneOf = (...allowed) => ({ allowed, required: true });
const FIELDS = {
  first: { ...text(80, true), title: 'First name' },
  last: { ...text(80, true), title: 'Last name' },
  email: { ...text(200, true), title: 'Email', pattern: /^[^\s@]+@[^\s@]+\.[^\s@]+$/ },
  phone: { ...text(40), title: 'Phone' },
  reach: { ...oneOf('email', 'call', 'text'), title: 'Best way to reach' },
  therapist: { ...text(80), title: 'Would like to see', pattern: /^[a-z0-9-]*$/ },
  type: { ...text(80), title: 'Type of therapy' },
  where: { ...oneOf('online', 'office', 'either'), title: 'How to meet' },
  lang: { ...oneOf('en', 'es', 'fa', 'ur'), title: 'Language' },
  pay: { ...text(80, true), title: 'Insurance provider' },
  member: { ...text(60), title: 'Member ID' },
  dob: { ...text(10), title: 'Date of birth', pattern: /^(\d{4}-\d{2}-\d{2})?$/ },
  note: { ...text(2000), title: 'How can we help' },
  heard: { ...text(80), title: 'Heard about us' },
};
const HEADER = ['Received', ...Object.values(FIELDS).map((f) => f.title), 'News and updates'];

function readEntry(body) {
  const row = [];
  for (const [name, f] of Object.entries(FIELDS)) {
    const v = body[name] == null ? '' : body[name];
    if (typeof v !== 'string') return { problem: name };
    const s = v.trim();
    if (!s && f.required) return { problem: name };
    if (s.length > f.max) return { problem: name };
    if (f.allowed && !f.allowed.includes(s)) return { problem: name };
    if (f.pattern && !f.pattern.test(s)) return { problem: name };
    row.push(s);
  }
  return { row: [new Date().toISOString(), ...row, body.news === true ? 'Yes' : 'No'] };
}

export function createApp(config, replaceForTests = {}) {
  const G = { ...GOOGLE, ...replaceForTests };
  // An allowed website may be given with a path (https://review.example.com/pre/a-practice) when the site is
  // served under that path. Browsers only ever send the part before the path, so that is what entries are
  // matched on; the path says where that site's /forms.json is.
  const sites = config.allowedOrigins.map((a) => { try { const u = new URL(a); return { origin: u.origin, base: (u.origin + u.pathname).replace(/\/+$/, '') }; } catch { return null; } }).filter(Boolean);
  const allowed = new Set(sites.map((x) => x.origin));
  const state = { ready: false, token: null, tokenUntil: 0, lastCheck: null, lastCheckOk: null, failures: [], sharing: 'unknown', sharingAt: 0, captcha: 'off', key: '', keyUntil: 0, project: '', sent: new Map(), forms: new Map() };

  async function token() {
    if (state.token && Date.now() < state.tokenUntil) return state.token;
    const r = await fetch(G.token, { headers: { 'Metadata-Flavor': 'Google' } });
    if (!r.ok) throw new Error(`could not get this service's own Google sign-in (${r.status})`);
    const j = await r.json();
    state.token = j.access_token;
    state.tokenUntil = Date.now() + Math.max(0, (j.expires_in || 60) - 60) * 1000;
    return state.token;
  }
  // The reCAPTCHA secret key is read from Secret Manager in this same project. It is never a plain setting.
  // No secret by that name: the spam check is off. A secret that cannot be read: entries are refused until it is fixed.
  async function key() {
    if (Date.now() < state.keyUntil) return state.key;
    try {
      if (!state.project) state.project = (await (await fetch(G.project, { headers: { 'Metadata-Flavor': 'Google' } })).text()).trim();
      const r = await fetch(`${G.secrets}/v1/projects/${state.project}/secrets/${KEY_NAME}/versions/latest:access`, { headers: { authorization: `Bearer ${await token()}` } });
      if (r.status === 404) [state.key, state.captcha] = ['', 'off'];
      else if (!r.ok) throw new Error(`Secret Manager answered ${r.status}`);
      else [state.key, state.captcha] = [Buffer.from((await r.json()).payload.data, 'base64').toString('utf8').trim(), 'on'];
    } catch (e) {
      [state.key, state.captcha] = ['', 'failing'];
      console.error(`The reCAPTCHA key could not be read: ${e.message}`);
    }
    state.keyUntil = Date.now() + KEY_FOR_MS;
    return state.key;
  }
  async function sheets(method, path, body) {
    const r = await fetch(`${G.sheets}/v4/spreadsheets/${encodeURIComponent(config.sheetId)}${path}`, {
      method,
      headers: { authorization: `Bearer ${await token()}`, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    // Only the status is kept. Google's reply can echo what was sent, so it is never logged.
    if (!r.ok) throw new Error(`Google Sheets answered ${r.status}`);
    return r.json();
  }
  const range = (tab, cells) => `/values/${encodeURIComponent(`'${tab}'!${cells}`)}`;

  // Make sure both tabs exist and the entries tab has its header row. Runs once per start.
  async function getReady() {
    if (state.ready) return;
    const have = (await sheets('GET', '?fields=sheets.properties.title')).sheets.map((s) => s.properties.title);
    const missing = [ENTRIES, CHECK].filter((t) => !have.includes(t));
    if (missing.length) await sheets('POST', ':batchUpdate', { requests: missing.map((title) => ({ addSheet: { properties: { title } } })) });
    const top = await sheets('GET', range(ENTRIES, 'A1:A1'));
    if (!top.values) await sheets('PUT', `${range(ENTRIES, 'A1')}?valueInputOption=RAW`, { values: [HEADER] });
    state.ready = true;
  }
  // The website's list of forms, read from the same website the entry came from. A list that cannot be read
  // falls back to the last good one; with none, the form is refused.
  async function formsOf(origin) {
    const had = state.forms.get(origin);
    if (had && Date.now() < had.until) return had.forms;
    // One address can hold more than one site, each under its own path. Their lists are read together.
    const places = G.forms ? [G.forms] : config.formsUrl ? [config.formsUrl] : sites.filter((x) => x.origin === origin).map((x) => `${x.base}/forms.json`);
    const forms = new Map();
    let read = 0;
    for (const place of places) {
      try {
        const r = await fetch(place, { redirect: 'error', signal: AbortSignal.timeout(5000), headers: { accept: 'application/json' } });
        if (!r.ok) throw new Error(`the website answered ${r.status}`);
        const raw = await r.text();
        if (raw.length > FORMS_MAX_BYTES) throw new Error('the list is too long');
        for (const [id, f] of readForms(JSON.parse(raw))) if (!forms.has(id)) forms.set(id, f);
        read++;
      } catch (e) {
        console.error(`A website's list of forms could not be read: ${e.message}`);
      }
    }
    if (read === places.length && read) return state.forms.set(origin, { forms, until: Date.now() + FORMS_FOR_MS }), forms;
    if (had) { for (const [id, f] of had.forms) if (!forms.has(id)) forms.set(id, f); }
    if (!read && !had) return null;
    return state.forms.set(origin, { forms, until: Date.now() + RECHECK_AFTER_FAILING_MS }), forms;
  }
  // Adds a row to a form's own tab. The tab is made if it is missing. Columns go by title: a question added later
  // gets a new column at the end, and a column someone moved in the Sheet still gets the right answer.
  async function addAnswers(form, answers) {
    await getReady();
    const have = (await sheets('GET', '?fields=sheets.properties.title')).sheets.map((s) => s.properties.title);
    if (!have.includes(form.tab)) await sheets('POST', ':batchUpdate', { requests: [{ addSheet: { properties: { title: form.tab } } }] });
    const was = ((await sheets('GET', range(form.tab, '1:1'))).values || [[]])[0].map((c) => String(c));
    const header = was.length ? [...was] : ['Received'];
    for (const f of form.fields) if (!header.includes(f.label)) header.push(f.label);
    if (header.length !== was.length) await sheets('PUT', `${range(form.tab, 'A1')}?valueInputOption=RAW`, { values: [header] });
    const now = new Date().toISOString();
    const row = header.map((h) => (h === 'Received' ? now : answers[h] ?? ''));
    await sheets('POST', `${range(form.tab, 'A1')}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`, { values: [row] });
  }
  // RAW means a value such as "=SUM(...)" is stored as text and never runs as a formula.
  async function addRow(row) {
    await getReady();
    await sheets('POST', `${range(ENTRIES, 'A1')}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`, { values: [row] });
  }
  // Asks Google for the Sheet the way a stranger would: signed out. If Google hands anything over, the Sheet
  // has been opened to "anyone with the link", which must never happen to a list of people seeking care.
  async function sharing() {
    try {
      const r = await fetch(`${G.docs}/spreadsheets/d/${encodeURIComponent(config.sheetId)}/export?format=csv&range=A1`, { redirect: 'manual' });
      r.body?.cancel();
      const to = r.headers.get('location') || '';
      if ([401, 403, 404].includes(r.status) || (r.status >= 300 && r.status < 400 && to.includes('accounts.google.com'))) return 'private';
      if (r.status === 200 || (r.status >= 300 && r.status < 400)) return 'public';
      return 'unknown';
    } catch {
      return 'unknown';
    }
  }
  // Proves the whole path to the Sheet works by writing the time into one cell on its own tab.
  async function check() {
    state.lastCheck = new Date().toISOString();
    try {
      if (!config.sheetId) throw new Error('no Sheet is set');
      await getReady();
      await sheets('PUT', `${range(CHECK, 'A1:B1')}?valueInputOption=RAW`, { values: [['Last check by the form service', state.lastCheck]] });
      state.lastCheckOk = true;
      [state.sharing, state.sharingAt] = [await sharing(), Date.now()];
      if (state.sharing === 'public') console.error('The Sheet is open to anyone with the link. Entries are being refused until that is turned off.');
    } catch (e) {
      state.lastCheckOk = false;
      state.ready = false;
      console.error(`Check failed: ${e.message}`);
    }
  }
  async function status() {
    const wait = state.lastCheckOk && state.sharing !== 'public' ? CHECK_EVERY_MS : RECHECK_AFTER_FAILING_MS;
    if (!state.lastCheck || Date.now() - Date.parse(state.lastCheck) > wait) await check();
    const hourAgo = Date.now() - 3_600_000;
    state.failures = state.failures.filter((t) => t > hourAgo);
    await key();
    const captcha = state.captcha;
    const exposed = state.sharing === 'public';
    const stateWord = !state.lastCheckOk || exposed ? 'down' : state.failures.length || captcha === 'failing' ? 'degraded' : 'working';
    return {
      state: stateWord,
      sheet: !config.sheetId ? 'not set up' : state.lastCheckOk ? 'ok' : 'failing',
      sheet_sharing: state.sharing,
      ...(exposed ? { warning: 'The Sheet is open to anyone with the link. Turn that off in the Sheet under Share > General access > Restricted. The form refuses entries until it is off.' } : {}),
      captcha,
      last_check: state.lastCheck,
      failed_saves_last_hour: state.failures.length,
      version: VERSION,
    };
  }

  async function human(tokenFromPage) {
    const secret = await key();
    if (state.captcha === 'off') return true;
    if (!secret) return false;
    if (typeof tokenFromPage !== 'string' || !tokenFromPage || tokenFromPage.length > 4000) return false;
    // Google gets the one-time token and the key. It is not sent the entry or the visitor's address.
    const r = await fetch(G.verify, { method: 'POST', body: new URLSearchParams({ secret, response: tokenFromPage }) });
    const j = await r.json();
    if ((j['error-codes'] || []).some((c) => c.includes('input-secret'))) state.captcha = 'failing';
    return j.success === true && (typeof j.score !== 'number' || j.score >= config.recaptchaMinScore);
  }
  function tooMany(address) {
    const now = Date.now();
    const recent = (state.sent.get(address) || []).filter((t) => now - t < WINDOW_MS);
    if (state.sent.size > 5000) state.sent.clear();
    if (recent.length >= PER_ADDRESS) return state.sent.set(address, recent), true;
    return state.sent.set(address, [...recent, now]), false;
  }
  function readBody(req) {
    return new Promise((resolve, reject) => {
      let size = 0;
      const parts = [];
      req.on('data', (c) => {
        size += c.length;
        if (size > MAX_BYTES) return reject(Object.assign(new Error('too big'), { tooBig: true }));
        parts.push(c);
      });
      req.on('end', () => resolve(Buffer.concat(parts).toString('utf8')));
      req.on('error', reject);
    });
  }

  return http.createServer(async (req, res) => {
    const origin = (req.headers.origin || '').replace(/\/$/, '');
    const path = new URL(req.url, 'http://x').pathname;
    const send = (code, body, headers = {}) => {
      res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...headers });
      res.end(JSON.stringify(body));
    };
    try {
      if (path === '/status' && req.method === 'GET') return send(200, await status(), { 'access-control-allow-origin': '*' });
      // "Open waitlist": forwards to the Sheet. Google decides who may see it; anyone without access gets "You need access".
      if (path === '/open' && req.method === 'GET') {
        if (!config.sheetId) return send(404, { ok: false, error: 'No Sheet is set up yet.' });
        res.writeHead(302, { location: `${GOOGLE.docs}/spreadsheets/d/${encodeURIComponent(config.sheetId)}/edit`, 'cache-control': 'no-store' });
        return res.end();
      }
      const formId = path.startsWith('/submit/') ? path.slice(8) : '';
      if (path !== '/submit' && !/^[a-z0-9][a-z0-9-]{0,59}$/.test(formId)) return send(404, { ok: false, error: 'Nothing is at this address.' });

      // Browsers only. A page on any other website is refused before anything is read.
      if (!origin || !allowed.has(origin)) return send(403, { ok: false, error: 'This form only accepts entries from its own website. Nothing was saved.' });
      const cors = { 'access-control-allow-origin': origin, vary: 'Origin' };
      if (req.method === 'OPTIONS') return send(204, {}, { ...cors, 'access-control-allow-methods': 'POST', 'access-control-allow-headers': 'content-type', 'access-control-max-age': '600' });
      if (req.method !== 'POST') return send(405, { ok: false, error: 'Send the form with POST. Nothing was saved.' }, cors);

      const address = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
      if (tooMany(address)) return send(429, { ok: false, error: 'Too many entries from this connection. Please wait a few minutes. Nothing was saved.' }, cors);

      let body;
      try {
        body = JSON.parse(await readBody(req));
      } catch (e) {
        return send(e.tooBig ? 413 : 400, { ok: false, error: e.tooBig ? 'That entry is too long. Nothing was saved.' : 'The form could not be read. Nothing was saved.' }, cors);
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) return send(400, { ok: false, error: 'The form could not be read. Nothing was saved.' }, cors);

      // The hidden field people never see. A program that fills it in is told "ok" and nothing is saved.
      if (body.company) return send(200, { ok: true }, cors);

      // /submit is the built-in waitlist. /submit/<form> is a form the website describes.
      let form = null;
      if (formId) {
        const forms = await formsOf(origin);
        if (!forms) return send(503, { ok: false, error: 'This form is not available right now. Nothing was saved.' }, cors);
        form = forms.get(formId);
        if (!form) return send(404, { ok: false, error: 'That form does not exist. Nothing was saved.' }, cors);
      }
      const entry = form ? readAnswers(form, body) : readEntry(body);
      if (entry.problem) return send(400, { ok: false, error: 'One of the answers is missing or not in the expected form. Nothing was saved.', field: entry.problem }, cors);
      if (!(await human(body.token))) return send(400, { ok: false, error: 'The spam check did not pass. Please try again. Nothing was saved.' }, cors);

      if (state.sharing !== 'private' || Date.now() - state.sharingAt > CHECK_EVERY_MS) [state.sharing, state.sharingAt] = [await sharing(), Date.now()];
      if (state.sharing === 'public') return send(503, { ok: false, error: 'The form is paused for a safety check on our side. Nothing was saved.' }, cors);
      try {
        if (form) await addAnswers(form, entry.answers);
        else await addRow(entry.row);
        // A saved entry proves the path to the Sheet works, the same as a check does.
        [state.lastCheck, state.lastCheckOk] = [new Date().toISOString(), true];
      } catch (e) {
        state.failures.push(Date.now());
        state.ready = false;
        console.error(`An entry could not be saved: ${e.message}`);
        return send(502, { ok: false, error: 'The entry could not be saved. Nothing was saved.' }, cors);
      }
      return send(200, { ok: true }, cors);
    } catch (e) {
      console.error(`Unexpected problem: ${e.message}`);
      return send(500, { ok: false, error: 'Something went wrong. Nothing was saved.' });
    }
  });
}
