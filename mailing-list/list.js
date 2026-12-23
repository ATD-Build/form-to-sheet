// The Sheet as a mailing list: who is on it, who must never be emailed, what was sent.
//
//   People        one row each. Edit it freely; columns go by title, so they can be moved.
//   Do not email  opt-outs and bounces. Rows are only ever added.
//   Updates       the emails the owner wrote, each signed by the admin that made it.
//   Sends         a line before and after every email. Rows are only ever added.
//   Service       when the sender last ran, and what is wrong if something is.
export const PEOPLE = 'People', BLOCKED = 'Do not email', UPDATES = 'Updates', SENDS = 'Sends', SERVICE = 'Service';
const HEADERS = {
  [PEOPLE]: ['Email', 'Name', 'Source', 'Signed up', 'Status', 'What they need', 'To do'],
  [BLOCKED]: ['Email', 'When', 'Why'],
  [UPDATES]: ['Id', 'State', 'Subject', 'Send at', 'Written by', 'Signed', 'Signature'],
  [SENDS]: ['When', 'Which email', 'To', 'What happened', 'Run', 'Gmail id'],
  [SERVICE]: ['Part', 'Last run', 'Problem'],
};
export const norm = (e) => String(e ?? '').trim().toLowerCase();
export const EMAIL = /^[^\s@<>,;:"()[\]\\]+@[^\s@<>,;:"()[\]\\]+\.[^\s@<>,;:"()[\]\\]+$/;
const letter = (i) => String.fromCharCode(65 + i);

export function createList(sheet) {
  let ready = false;
  const headers = new Map(); // a tab's header row, kept for a minute, to stay under Google's limit on reads
  /** Makes any missing tab and its header row. */
  async function getReady() {
    if (ready) return;
    const have = await sheet.tabs();
    const missing = Object.keys(HEADERS).filter((t) => !have.includes(t));
    if (missing.length) await sheet.addTabs(missing);
    for (const [tab, header] of Object.entries(HEADERS)) if (!(await sheet.rows(tab)).length) await sheet.put(tab, 'A1', [header]);
    ready = true;
  }
  async function read(tab) {
    await getReady();
    const [header = [], ...rows] = await sheet.rows(tab);
    const at = Object.fromEntries(HEADERS[tab].map((h) => [h, header.findIndex((c) => String(c).trim() === h)]));
    headers.set(tab, { header, until: Date.now() + 60_000 });
    const lost = HEADERS[tab].filter((h) => at[h] < 0);
    if (lost.length) throw new Error(`the "${tab}" tab is missing the column "${lost[0]}"`);
    return { header, at, rows: rows.map((cells, i) => ({ line: i + 2, ...Object.fromEntries(HEADERS[tab].map((h) => [h, String(cells[at[h]] ?? '')])) })) };
  }
  async function add(tab, items) {
    const known = headers.get(tab);
    const { header } = known && Date.now() < known.until ? known : await read(tab);
    await sheet.append(tab, items.map((o) => header.map((h) => o[String(h).trim()] ?? '')));
  }
  /** Changes one cell in every row for this person. Looks the row up first, since rows move when someone sorts. */
  async function setPerson(email, column, value) {
    const { at, rows } = await read(PEOPLE);
    for (const r of rows) if (norm(r.Email) === email && r[column] !== value) await sheet.put(PEOPLE, `${letter(at[column])}${r.line}`, [[value]]);
  }

  /** The people who may be emailed. Anyone in doubt is left out: only the word "subscribed" counts. */
  async function audience() {
    const [people, blocked] = [await read(PEOPLE), await read(BLOCKED)];
    const no = new Set(blocked.rows.map((r) => norm(r.Email)));
    for (const r of people.rows) if (norm(r.Status) !== 'subscribed') no.add(norm(r.Email));
    const ok = new Map();
    for (const r of people.rows) {
      const email = norm(r.Email);
      if (EMAIL.test(email) && !no.has(email) && !ok.has(email)) ok.set(email, { email, name: r.Name, signedUp: Date.parse(r['Signed up']), toDo: r['To do'], source: r.Source, needs: r['What they need'] });
    }
    return { ok, no, people: people.rows };
  }

  /** What was sent, worked out from the Sends lines. The first run to claim an email holds it until it says "not sent". */
  async function sends() {
    const held = new Map(), order = [], bounces = new Set(); // bounces: notices already dealt with
    for (const r of (await read(SENDS)).rows) {
      if (r['What happened'] === 'bounced') { bounces.add(r['Gmail id']); continue; }
      const k = `${r['Which email']} ${norm(r.To)}`, h = held.get(k);
      if (r['What happened'] === 'sending') { if (!h) { const n = { run: r.Run, when: Date.parse(r.When), id: r['Which email'], to: norm(r.To), result: 'sending' }; held.set(k, n); order.push(n); } }
      else if (h && h.run === r.Run) { if (r['What happened'] === 'not sent') { h.result = 'not sent'; held.delete(k); } else h.result = r['What happened']; }
    }
    return { get: (id, to) => held.get(`${id} ${to}`), all: order.filter((n) => n.result !== 'not sent'), bounces };
  }
  return {
    getReady, read, add, setPerson, audience, sends,
    /** Opt-outs go to "Do not email" first, a row nothing else can move or miss, then to the person's status. */
    async block(email, why, status) {
      if (!(await read(BLOCKED)).rows.some((r) => norm(r.Email) === email)) await add(BLOCKED, [{ Email: email, When: new Date().toISOString(), Why: why }]);
      await setPerson(email, 'Status', status);
    },
    async setUpdateState(id, state) {
      const { at, rows } = await read(UPDATES);
      for (const r of rows) if (r.Id === id && r.State !== state) await sheet.put(UPDATES, `${letter(at.State)}${r.line}`, [[state]]);
    },
    async setHealth(problem) { await getReady(); await sheet.put(SERVICE, 'A2', [['Sender', new Date().toISOString(), problem]]); },
    async health() { const r = (await read(SERVICE)).rows[0]; return { lastRun: r?.['Last run'] ?? '', problem: r?.Problem ?? '' }; },
  };
}
