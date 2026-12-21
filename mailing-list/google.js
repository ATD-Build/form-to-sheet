// Everything this service says to Google: its own sign-in, the Sheet, Gmail, Secret Manager.
// No key file anywhere. The service runs as its own Google identity and asks for short-lived tokens.
export const GOOGLE = {
  metadata: 'http://metadata.google.internal/computeMetadata/v1',
  sheets: 'https://sheets.googleapis.com',
  secrets: 'https://secretmanager.googleapis.com',
  iam: 'https://iamcredentials.googleapis.com',
  oauth: 'https://oauth2.googleapis.com/token',
  gmail: 'https://gmail.googleapis.com',
  docs: 'https://docs.google.com',
  verify: 'https://www.google.com/recaptcha/api/siteverify',
};
const WAIT_MS = 20_000;
const MAIL_SCOPES = 'https://www.googleapis.com/auth/gmail.send https://www.googleapis.com/auth/gmail.readonly';

/** An answer from Google that was not "ok". Only the status is kept: a reply can echo what was sent. */
export class GoogleError extends Error {
  constructor(what, status, reason = '') { super(`${what} answered ${status}${reason ? ` (${reason})` : ''}`); this.status = status; this.reason = reason; }
}

export function createGoogle(replaceForTests = {}) {
  const G = { ...GOOGLE, ...replaceForTests };
  const meta = (path) => fetch(`${G.metadata}/${path}`, { headers: { 'Metadata-Flavor': 'Google' }, signal: AbortSignal.timeout(WAIT_MS) });
  let own = { token: '', until: 0 }, mail = { token: '', until: 0, box: '' };

  async function token() {
    if (own.token && Date.now() < own.until) return own.token;
    const r = await meta('instance/service-accounts/default/token?scopes=https://www.googleapis.com/auth/spreadsheets,https://www.googleapis.com/auth/cloud-platform');
    if (!r.ok) throw new GoogleError("Google's sign-in for this service", r.status);
    const j = await r.json();
    own = { token: j.access_token, until: Date.now() + Math.max(0, (j.expires_in || 60) - 60) * 1000 };
    return own.token;
  }
  async function call(what, url, { method = 'GET', body, auth, type = 'application/json' } = {}) {
    const r = await fetch(url, {
      method, signal: AbortSignal.timeout(WAIT_MS),
      headers: { authorization: `Bearer ${auth ?? await token()}`, ...(body ? { 'content-type': type } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!r.ok) {
      const j = await r.json().catch(() => null);
      const reason = j?.error?.errors?.[0]?.reason ?? j?.error?.status ?? '';
      throw new GoogleError(what, r.status, /^[\w.-]{1,60}$/.test(reason) ? reason : '');
    }
    return r.json();
  }

  /** One secret from Secret Manager in this same project. Null when there is none by that name. */
  async function secret(name) {
    const project = (await (await meta('project/project-id')).text()).trim();
    try {
      const j = await call('Secret Manager', `${G.secrets}/v1/projects/${project}/secrets/${name}/versions/latest:access`);
      return Buffer.from(j.payload.data, 'base64').toString('utf8').trim();
    } catch (e) {
      if (e.status === 404) return null;
      throw e;
    }
  }

  /** The Sheet. RAW everywhere, so a typed "=..." is stored as text and never runs. */
  function sheet(id) {
    const base = `${G.sheets}/v4/spreadsheets/${encodeURIComponent(id)}`;
    const range = (tab, cells) => `/values/${encodeURIComponent(`'${tab}'!${cells}`)}`;
    const ask = (method, path, body) => call('Google Sheets', `${base}${path}`, { method, body });
    return {
      tabs: async () => (await ask('GET', '?fields=sheets.properties.title')).sheets.map((s) => s.properties.title),
      addTabs: (titles) => ask('POST', ':batchUpdate', { requests: titles.map((title) => ({ addSheet: { properties: { title, gridProperties: { frozenRowCount: 1 } } } })) }),
      rows: async (tab) => (await ask('GET', range(tab, 'A:Z'))).values ?? [],
      put: (tab, cell, rows) => ask('PUT', `${range(tab, cell)}?valueInputOption=RAW`, { values: rows }),
      append: (tab, rows) => ask('POST', `${range(tab, 'A1')}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`, { values: rows }),
      /** Asks for the Sheet the way a stranger would: signed out. */
      async sharing() {
        try {
          const r = await fetch(`${G.docs}/spreadsheets/d/${encodeURIComponent(id)}/export?format=csv&range=A1`, { redirect: 'manual', signal: AbortSignal.timeout(WAIT_MS) });
          r.body?.cancel();
          const to = r.headers.get('location') || '';
          if ([401, 403, 404].includes(r.status) || (r.status >= 300 && r.status < 400 && to.includes('accounts.google.com'))) return 'private';
          if (r.status === 200 || (r.status >= 300 && r.status < 400)) return 'public';
        } catch { /* fall through */ }
        return 'unknown';
      },
    };
  }

  /**
   * One Gmail mailbox, through domain-wide delegation. Google signs the request for this service's own
   * identity (signJwt), so no private key ever exists outside Google.
   */
  function gmail(box) {
    async function mailToken() {
      if (mail.token && mail.box === box && Date.now() < mail.until) return mail.token;
      const me = (await (await meta('instance/service-accounts/default/email')).text()).trim();
      const now = Math.floor(Date.now() / 1000);
      const payload = JSON.stringify({ iss: me, sub: box, scope: MAIL_SCOPES, aud: GOOGLE.oauth, iat: now, exp: now + 3600 });
      const { signedJwt } = await call("Google's signing service", `${G.iam}/v1/projects/-/serviceAccounts/${me}:signJwt`, { method: 'POST', body: { payload } });
      const r = await fetch(G.oauth, { method: 'POST', signal: AbortSignal.timeout(WAIT_MS), body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: signedJwt }) });
      if (!r.ok) throw new GoogleError('Gmail access (is domain-wide delegation approved in Google Admin?)', r.status);
      const j = await r.json();
      mail = { token: j.access_token, until: Date.now() + Math.max(0, (j.expires_in || 60) - 60) * 1000, box };
      return mail.token;
    }
    const ask = async (path, opts = {}) => call('Gmail', `${G.gmail}/gmail/v1/users/me/${path}`, { ...opts, auth: await mailToken() });
    return {
      ready: mailToken,
      send: async (raw) => (await ask('messages/send', { method: 'POST', body: { raw: Buffer.from(raw).toString('base64url') } })).id,
      aliases: async () => ((await ask('settings/sendAs')).sendAs ?? []).filter((a) => a.isPrimary || a.verificationStatus === 'accepted' || a.verificationStatus === undefined).map((a) => String(a.sendAsEmail).toLowerCase()),
      find: async (q) => ((await ask(`messages?maxResults=100&q=${encodeURIComponent(q)}`)).messages ?? []).map((m) => m.id),
      raw: async (id) => Buffer.from((await ask(`messages/${encodeURIComponent(id)}?format=raw`)).raw, 'base64url').toString('utf8'),
    };
  }

  /** reCAPTCHA. Google gets the one-time token and the key, not the entry or the visitor's address. */
  async function human(key, response, minScore) {
    const r = await fetch(G.verify, { method: 'POST', signal: AbortSignal.timeout(WAIT_MS), body: new URLSearchParams({ secret: key, response }) });
    const j = await r.json();
    return j.success === true && (typeof j.score !== 'number' || j.score >= minScore);
  }
  return { secret, sheet, gmail, human };
}
