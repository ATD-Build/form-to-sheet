// Receives forms from a website and adds each entry as a row in a Google Sheet, one tab per form.
//
// What it will do:   add a row (POST /submit for the waitlist, POST /submit/<form> for a form the website
//                    describes in its own /forms.json), report its own health (GET /status), and, when a form asks,
//                    email that entry to the practice's own addresses from the practice's Google Workspace.
// What it won't do:  read, list, change or delete entries. There is no code path for it.
// What it never logs or reports: anything a visitor typed.
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { newsletter } from './newsletter.js';

const VERSION = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version;
const GOOGLE = {
  sheets: 'https://sheets.googleapis.com',
  token: 'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token?scopes=https://www.googleapis.com/auth/spreadsheets,https://www.googleapis.com/auth/cloud-platform',
  project: 'http://metadata.google.internal/computeMetadata/v1/project/project-id',
  email: 'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/email',
  secrets: 'https://secretmanager.googleapis.com',
  docs: 'https://docs.google.com',
  verify: 'https://www.google.com/recaptcha/api/siteverify',
  iam: 'https://iamcredentials.googleapis.com',
  oauth: 'https://oauth2.googleapis.com/token',
  gmail: 'https://gmail.googleapis.com',
};
const GMAIL_SCOPE = 'https://www.googleapis.com/auth/gmail.send';
const MAX_MAIL_TO = 10;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ENTRIES = 'Waitlist';
const CHECK = 'Service check';
const KEY_NAME = 'recaptcha-secret'; // the reCAPTCHA secret key lives in Secret Manager under this name
const SITE_KEY_NAME = 'site-key'; // optional: the website's API key, so the service can tell the website "a new entry is in"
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
const MAX_ROUTES = 60;
const SHEET_ID = /^[A-Za-z0-9_-]{20,100}$/;

// ---- forms the website describes ----
// The website publishes which forms exist and what each one asks: { forms: [{ id, name, sheet?, fields: [{ name, label, type, required, options, route? }] }] }.
// That list holds questions only, never answers. Everything in it is checked here before it is used.
// `sheet` sends a form's answers to a Sheet of its own instead of the main one. `route`, on a choice question, sends
// an answer to another Sheet by what was chosen, such as one waitlist Sheet per therapist: { "<option>": "<sheet id>" }.
// Either way the service account must have been given edit access to that Sheet; without it the entry is refused.
const KINDS = {
  text: { max: 200 }, long: { max: 5000 }, email: { max: 200, pattern: /^[^\s@]+@[^\s@]+\.[^\s@]+$/ }, phone: { max: 40 },
  date: { max: 10, pattern: /^\d{4}-\d{2}-\d{2}$/ }, choice: { max: 200 }, checkbox: {},
};
const tabName = (name) => name.replace(/[\[\]*?:\/\\']/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 90);
export function readForms(j, mailDomains = []) {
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
      let route = null;
      if (q.type === 'choice' && q.route && typeof q.route === 'object' && !fields.some((x) => x.route)) {
        route = Object.fromEntries(Object.entries(q.route).slice(0, MAX_ROUTES).filter(([o, id]) => options.includes(String(o).trim()) && typeof id === 'string' && SHEET_ID.test(id)).map(([o, id]) => [String(o).trim(), id]));
        if (!Object.keys(route).length) route = null;
      }
      labels.add(label);
      fields.push({ name: q.name, label, type: q.type, required: q.required === true, options, route, news: q.type === 'checkbox' && q.news === true });
    }
    const sheet = typeof f.sheet === 'string' && SHEET_ID.test(f.sheet) ? f.sheet : null;
    // Answers are emailed only to the practice's own domains, whatever the website's list says.
    const mailTo = (Array.isArray(f.email_answers) ? f.email_answers : []).filter((e) => typeof e === 'string' && EMAIL.test(e.trim()))
      .map((e) => e.trim().toLowerCase()).filter((e) => mailDomains.includes(e.split('@')[1])).slice(0, MAX_MAIL_TO);
    if (fields.length) out.set(f.id, { tab, fields, sheet, mailTo, subscribe: f.subscribe === 'always' });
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
  const mailFrom = (config.mailFrom || '').trim().toLowerCase();
  const mailDomains = (config.mailDomains?.length ? config.mailDomains : mailFrom ? [mailFrom.split('@')[1]] : []).map((d) => d.trim().toLowerCase()).filter(Boolean);
  const state = { mailToken: null, mailUntil: 0, mail: mailFrom ? 'not tried yet' : 'off', token: null, tokenUntil: 0, lastCheck: null, lastCheckOk: null, failures: [], sharing: 'unknown', sharingAt: 0, captcha: 'off', key: '', keyUntil: 0, project: '', sent: new Map(), forms: new Map(), email: '', siteKey: null, siteKeyUntil: 0, others: new Map() };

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
  // Reads a secret from Secret Manager in this project: its text, or null when there is no secret by that name.
  async function secret(name) {
    if (!state.project) state.project = (await (await fetch(G.project, { headers: { 'Metadata-Flavor': 'Google' } })).text()).trim();
    const r = await fetch(`${G.secrets}/v1/projects/${state.project}/secrets/${name}/versions/latest:access`, { headers: { authorization: `Bearer ${await token()}` } });
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`Secret Manager answered ${r.status}`);
    return Buffer.from((await r.json()).payload.data, 'base64').toString('utf8').trim();
  }
  async function key() {
    if (Date.now() < state.keyUntil) return state.key;
    try {
      const v = await secret(KEY_NAME);
      [state.key, state.captcha] = v === null ? ['', 'off'] : [v, 'on'];
    } catch (e) {
      [state.key, state.captcha] = ['', 'failing'];
      console.error(`The reCAPTCHA key could not be read: ${e.message}`);
    }
    state.keyUntil = Date.now() + KEY_FOR_MS;
    return state.key;
  }
  // The address of this service's own Google account, which each Sheet must be shared with. Shown on /status so the
  // website's admin can tell staff exactly who to share a new Sheet with.
  async function serviceEmail() {
    if (state.email) return state.email;
    try {
      const r = await fetch(G.email, { headers: { 'Metadata-Flavor': 'Google' } });
      if (r.ok) state.email = (await r.text()).trim();
    } catch { /* not on Google Cloud */ }
    return state.email;
  }
  async function sheets(method, path, body, sheetId = config.sheetId) {
    const r = await fetch(`${G.sheets}/v4/spreadsheets/${encodeURIComponent(sheetId)}${path}`, {
      method,
      headers: { authorization: `Bearer ${await token()}`, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    // Only the status is kept. Google's reply can echo what was sent, so it is never logged.
    if (!r.ok) throw new Error(`Google Sheets answered ${r.status}`);
    return r.json();
  }
  const range = (tab, cells) => `/values/${encodeURIComponent(`'${tab}'!${cells}`)}`;
  const tabsOf = async (id) => (await sheets('GET', '?fields=sheets.properties.title', null, id)).sheets.map((s) => s.properties.title);
  const news = newsletter({ ...config, testDomains: mailDomains }, {
    secret: (name) => secret(name),
    tabs: tabsOf,
    values: (id, r) => sheets('GET', `/values/${encodeURIComponent(r)}`, null, id),
    append: (id, tab, rows) => sheets('POST', `${range(tab, 'A1')}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`, { values: rows }, id),
    async ensureTab(id, tab, head) {
      if ((await tabsOf(id)).includes(tab)) return;
      await sheets('POST', ':batchUpdate', { requests: [{ addSheet: { properties: { title: tab } } }] }, id);
      await sheets('PUT', `${range(tab, 'A1')}?valueInputOption=RAW`, { values: [head] }, id);
    },
    gmail: (raw) => gmail(raw),
  });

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
    try {
      const r = await fetch(G.forms || config.formsUrl || `${origin}/forms.json`, { redirect: 'error', signal: AbortSignal.timeout(5000), headers: { accept: 'application/json' } });
      if (!r.ok) throw new Error(`the website answered ${r.status}`);
      const raw = await r.text();
      if (raw.length > FORMS_MAX_BYTES) throw new Error('the list is too long');
      const forms = readForms(JSON.parse(raw), mailDomains);
      state.forms.set(origin, { forms, until: Date.now() + FORMS_FOR_MS });
      return forms;
    } catch (e) {
      console.error(`The website's list of forms could not be read: ${e.message}`);
      if (had) return (had.until = Date.now() + RECHECK_AFTER_FAILING_MS), had.forms;
      return null;
    }
  }
  // Adds a row to a form's own tab. The tab is made if it is missing. Columns go by title: a question added later
  // gets a new column at the end, and a column someone moved in the Sheet still gets the right answer.
  async function addAnswers(form, answers, sheetId = config.sheetId) {
    if (sheetId === config.sheetId) await getReady();
    const have = (await sheets('GET', '?fields=sheets.properties.title', null, sheetId)).sheets.map((s) => s.properties.title);
    if (!have.includes(form.tab)) await sheets('POST', ':batchUpdate', { requests: [{ addSheet: { properties: { title: form.tab } } }] }, sheetId);
    const was = ((await sheets('GET', range(form.tab, '1:1'), null, sheetId)).values || [[]])[0].map((c) => String(c));
    const header = was.length ? [...was] : ['Received'];
    for (const f of form.fields) if (!header.includes(f.label)) header.push(f.label);
    if (header.length !== was.length) await sheets('PUT', `${range(form.tab, 'A1')}?valueInputOption=RAW`, { values: [header] }, sheetId);
    const now = new Date().toISOString();
    const row = header.map((h) => (h === 'Received' ? now : answers[h] ?? ''));
    await sheets('POST', `${range(form.tab, 'A1')}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`, { values: [row] }, sheetId);
  }
  // Which Sheet an entry goes to: the one its routed answer names, else the form's own, else the main one.
  function target(form, answers) {
    const q = form.fields.find((f) => f.route);
    const chosen = q ? answers[q.label] : '';
    if (q && chosen && q.route[chosen]) return { sheetId: q.route[chosen], routedBy: chosen };
    return { sheetId: form.sheet || config.sheetId, routedBy: chosen || '' };
  }
  // Tells the website a new entry is in, so it can email staff. Only the form's id and, for a routed form, the
  // option chosen (a therapist's name) are sent: never an answer. Needs the website's API key in Secret Manager
  // under SITE_KEY_NAME; without it nothing is sent. A failure here never undoes the saved entry.
  async function tellSite(origin, formId, routedBy, emailed = false) {
    try {
      if (Date.now() >= state.siteKeyUntil) [state.siteKey, state.siteKeyUntil] = [await secret(SITE_KEY_NAME), Date.now() + KEY_FOR_MS];
      if (!state.siteKey) return;
      const r = await fetch(G.notify || `${origin}/api/v1/forms/notify`, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
        headers: { authorization: `Bearer ${state.siteKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ form: formId, ...(routedBy ? { therapist: routedBy } : {}), ...(emailed ? { emailed: true } : {}) }),
      });
      r.body?.cancel();
      if (!r.ok) console.error(`The website was not told about a new entry: it answered ${r.status}`);
    } catch (e) {
      console.error(`The website was not told about a new entry: ${e.message}`);
    }
  }
  // ---- emailing an entry, from the practice's own Google Workspace ----
  // The service signs in to Gmail as MAIL_FROM through domain-wide delegation, with no stored key: Google signs a
  // short note for this service's own identity (IAM Credentials), which is traded for a Gmail token that can only send.
  // A Workspace admin must allow this service's client ID the gmail.send scope once. Until then emailing fails, the
  // website is told, and it sends its plain "new answer" notice instead.
  async function mailToken() {
    if (state.mailToken && Date.now() < state.mailUntil) return state.mailToken;
    const sa = await serviceEmail();
    if (!sa) throw new Error('this service does not know its own Google identity');
    const now = Math.floor(Date.now() / 1000);
    const s = await fetch(`${G.iam}/v1/projects/-/serviceAccounts/${encodeURIComponent(sa)}:signJwt`, {
      method: 'POST', headers: { authorization: `Bearer ${await token()}`, 'content-type': 'application/json' },
      body: JSON.stringify({ payload: JSON.stringify({ iss: sa, sub: mailFrom, scope: GMAIL_SCOPE, aud: GOOGLE.oauth, iat: now, exp: now + 3600 }) }),
    });
    if (!s.ok) throw new Error(`Google would not sign for this service (${s.status}). It needs the Service Account Token Creator role on itself.`);
    const t = await fetch(G.oauth, { method: 'POST', body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: (await s.json()).signedJwt }) });
    if (!t.ok) throw new Error(`Google Workspace did not allow sending as ${mailFrom} (${t.status}). A Workspace admin must allow this service's client ID the gmail.send scope.`);
    const j = await t.json();
    [state.mailToken, state.mailUntil] = [j.access_token, Date.now() + Math.max(0, (j.expires_in || 600) - 120) * 1000];
    return state.mailToken;
  }
  // Sends one message through Gmail as MAIL_FROM. Throws with the status when Gmail says no.
  async function gmail(raw) {
    if (!mailFrom) throw Object.assign(new Error('MAIL_FROM is not set'), { status: 403 });
    let r;
    try {
      r = await fetch(`${G.gmail}/gmail/v1/users/me/messages/send`, {
        method: 'POST', headers: { authorization: `Bearer ${await mailToken()}`, 'content-type': 'application/json' },
        body: JSON.stringify({ raw: Buffer.from(raw).toString('base64url') }), signal: AbortSignal.timeout(15000),
      });
    } catch (e) {
      state.mail = 'failing'; state.mailToken = null;
      throw Object.assign(e, { status: e.status || 403 });
    }
    r.body?.cancel();
    if (!r.ok) {
      if (r.status === 401 || r.status === 403) [state.mail, state.mailToken] = ['failing', null];
      throw Object.assign(new Error(`Gmail answered ${r.status}`), { status: r.status });
    }
    state.mail = 'working';
  }
  const header = (v) => String(v).replace(/[\r\n]+/g, ' ').trim();
  const word = (v) => `=?UTF-8?B?${Buffer.from(header(v)).toString('base64')}?=`;
  // Sends one entry's answers. Returns true only when Gmail accepted it. Never logs the answers.
  async function mailEntry(form, answers) {
    if (!mailFrom || !form.mailTo?.length) return false;
    try {
      const replyTo = form.fields.filter((f) => f.type === 'email').map((f) => answers[f.label]).find((v) => v && /^[A-Za-z0-9._%+'-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(v));
      const who = ['first_name', 'last_name', 'name'].map((n) => form.fields.find((f) => f.name === n)).filter(Boolean).map((f) => answers[f.label]).filter(Boolean).join(' ');
      const text = [`A new entry on the "${form.tab}" form on the website:`, '', ...form.fields.map((f) => `${f.label}:\n${answers[f.label] || '(left empty)'}\n`),
        replyTo ? 'Reply to this email to answer them.' : '', '', 'It is also saved in the Google Sheet.'].join('\n');
      const raw = [`From: ${word('Free Yourself website')} <${mailFrom}>`, `To: ${form.mailTo.join(', ')}`, ...(replyTo ? [`Reply-To: <${header(replyTo)}>`] : []),
        `Subject: ${word(`${form.tab}${who ? `: ${who}` : ''}`.slice(0, 150))}`, 'MIME-Version: 1.0', 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '',
        Buffer.from(text).toString('base64').replace(/.{76}/g, '$&\r\n')].join('\r\n');
      await gmail(raw);
      return true;
    } catch (e) {
      state.mail = 'failing';
      state.mailToken = null;
      console.error(`An entry was saved but could not be emailed: ${e.message}`);
      return false;
    }
  }
  // A newsletter sign-up (a sign-up form, or a ticked "sign me up" box) goes on the sign-up list in the practice's
  // newsletter Sheet: only the email address, first name and which form. Nothing goes to the website.
  async function subscribe(form, answers) {
    const ticked = form.subscribe || form.fields.some((f) => f.news && answers[f.label] === 'Yes');
    const email = form.fields.filter((f) => f.type === 'email').map((f) => answers[f.label]).find((v) => v && EMAIL.test(v));
    if (!ticked || !email) return;
    const first = form.fields.find((f) => f.name === 'first_name');
    try { await news.signUp(email, first ? answers[first.label] : '', form.tab); }
    catch (e) { console.error(`A newsletter sign-up could not be added to the newsletter Sheet: ${e.message}`); }
  }
  // RAW means a value such as "=SUM(...)" is stored as text and never runs as a formula.
  async function addRow(row) {
    await getReady();
    await sheets('POST', `${range(ENTRIES, 'A1')}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`, { values: [row] });
  }
  // Asks Google for the Sheet the way a stranger would: signed out. If Google hands anything over, the Sheet
  // has been opened to "anyone with the link", which must never happen to a list of people seeking care.
  async function sharing(sheetId = config.sheetId) {
    try {
      const r = await fetch(`${G.docs}/spreadsheets/d/${encodeURIComponent(sheetId)}/export?format=csv&range=A1`, { redirect: 'manual' });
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
      await checkOthers();
    } catch (e) {
      state.lastCheckOk = false;
      state.ready = false;
      console.error(`Check failed: ${e.message}`);
    }
  }
  // The other Sheets the website's forms name: can this service write to each, and is any open to anyone with the link?
  function otherSheets() {
    const ids = new Set();
    for (const { forms } of state.forms.values()) for (const f of forms.values()) {
      if (f.sheet && f.sheet !== config.sheetId) ids.add(f.sheet);
      for (const q of f.fields) if (q.route) for (const id of Object.values(q.route)) if (id !== config.sheetId) ids.add(id);
    }
    return [...ids];
  }
  async function checkOthers() {
    for (const id of otherSheets()) {
      let access = 'ok';
      try { await sheets('GET', '?fields=properties.title', null, id); } catch { access = 'no access'; }
      state.others.set(id, { access, sharing: await sharing(id), at: Date.now() });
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
    const stateWord = !state.lastCheckOk || exposed ? 'down' : state.failures.length || captcha === 'failing' || state.mail === 'failing' ? 'degraded' : 'working';
    return {
      state: stateWord,
      sheet: !config.sheetId ? 'not set up' : state.lastCheckOk ? 'ok' : 'failing',
      sheet_sharing: state.sharing,
      ...(exposed ? { warning: 'The Sheet is open to anyone with the link. Turn that off in the Sheet under Share > General access > Restricted. The form refuses entries until it is off.' } : {}),
      captcha,
      last_check: state.lastCheck,
      failed_saves_last_hour: state.failures.length,
      email: state.mail,
      newsletter: news.on ? 'on' : 'off',
      service_email: await serviceEmail(),
      other_sheets: otherSheets().map((id) => ({ id, ...(state.others.get(id) ? { access: state.others.get(id).access, sharing: state.others.get(id).sharing } : { access: 'not checked yet', sharing: 'unknown' }) })),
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
  function readBody(req, max = MAX_BYTES) {
    return new Promise((resolve, reject) => {
      let size = 0;
      const parts = [];
      req.on('data', (c) => {
        size += c.length;
        if (size > max) return reject(Object.assign(new Error('too big'), { tooBig: true }));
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
      // Newsletters: an unsubscribe link anyone may open, and the website's own calls, which carry the newsletter key.
      const self = config.publicUrl || `https://${req.headers.host}`;
      if (path === '/unsubscribe' && (req.method === 'GET' || req.method === 'POST')) {
        if (!news.on) return send(404, { ok: false, error: 'Nothing is at this address.' });
        const r = await news.unsubPage(req, new URL(req.url, 'http://x'));
        res.writeHead(r.status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' });
        return res.end(r.html);
      }
      if (path.startsWith('/newsletter/')) {
        if (!news.on) return send(404, { ok: false, error: 'No newsletter Sheet is set up.' });
        if (!(await news.allowed(req))) return send(401, { ok: false, error: 'This needs the website\'s newsletter key.' });
        if (path === '/newsletter/lists' && req.method === 'GET') return send(200, await news.lists());
        if (path === '/newsletter/send' && req.method === 'POST') {
          let b;
          try { b = JSON.parse(await readBody(req, 1_000_000)); } catch { return send(400, { ok: false, error: 'The newsletter could not be read.' }); }
          const r = await news.send(self, b || {});
          return r.error ? send(r.status, { ok: false, error: r.error }) : send(200, r.body);
        }
        return send(404, { ok: false, error: 'Nothing is at this address.' });
      }
      const formId = path.startsWith('/submit/') ? path.slice(8) : '';
      if (path !== '/submit' && !/^[a-z0-9][a-z0-9-]{0,59}$/.test(formId)) return send(404, { ok: false, error: 'Nothing is at this address.' });

      // Browsers only. A page on any other website is refused before anything is read.
      if (!origin || !config.allowedOrigins.includes(origin)) return send(403, { ok: false, error: 'This form only accepts entries from its own website. Nothing was saved.' });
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
      const to = form ? target(form, entry.answers) : { sheetId: config.sheetId, routedBy: '' };
      if (to.sheetId !== config.sheetId) {
        const had = state.others.get(to.sheetId);
        if (!had || had.sharing !== 'private' || Date.now() - had.at > CHECK_EVERY_MS) state.others.set(to.sheetId, { access: had?.access || 'not checked yet', sharing: await sharing(to.sheetId), at: Date.now() });
        if (state.others.get(to.sheetId).sharing === 'public') {
          console.error('A form\'s own Sheet is open to anyone with the link. Its entries are being refused until that is turned off.');
          return send(503, { ok: false, error: 'The form is paused for a safety check on our side. Nothing was saved.' }, cors);
        }
      }
      try {
        if (form) await addAnswers(form, entry.answers, to.sheetId);
        else await addRow(entry.row);
        // A saved entry proves the path to the Sheet works, the same as a check does.
        [state.lastCheck, state.lastCheckOk] = [new Date().toISOString(), true];
      } catch (e) {
        state.failures.push(Date.now());
        state.ready = false;
        if (to.sheetId !== config.sheetId) state.others.set(to.sheetId, { ...(state.others.get(to.sheetId) || {}), access: 'no access', at: Date.now() });
        console.error(`An entry could not be saved: ${e.message}`);
        return send(502, { ok: false, error: 'The entry could not be saved. Nothing was saved.' }, cors);
      }
      if (formId) {
        const emailed = await mailEntry(form, entry.answers);
        await tellSite(origin, formId, to.routedBy && form.fields.some((f) => f.route) ? to.routedBy : '', emailed);
        await subscribe(form, entry.answers);
      }
      return send(200, { ok: true }, cors);
    } catch (e) {
      console.error(`Unexpected problem: ${e.message}`);
      return send(500, { ok: false, error: 'Something went wrong. Nothing was saved.' });
    }
  });
}
