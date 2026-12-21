// The sending part. Private: only Google Cloud Scheduler can call it, once a minute, and the call carries no
// instructions. What to send comes from the Sheet, and only emails signed by the admin are sent.
//
// Every email is written to the Sends tab before it goes ("sending") and after ("sent"). If this stops in
// between, that person is left at "sending" and is not tried again: missing one is better than sending twice.
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { UPDATES, createList, norm } from './list.js';
import { compose, linkFor, toRaw } from './message.js';
import { createChecker, problemWith } from './signed.js';

const PER_RUN = 10, RUN_MS = 45_000, DAY_MS = 86_400_000;
const SPARE = 50;                 // welcomes, notices and tests may go this far past the cap, so a big update never blocks them
const BOUNCES_EVERY_MS = 10 * 60_000, PAUSE_MS = 60 * 60_000;
const LIMITS = /limit|quota|RESOURCE_EXHAUSTED/i;

/** The addresses a bounce notice says do not exist or refuse mail for good. Full mailboxes and blocked content are not that. */
export function deadAddresses(raw) {
  if (!/^content-type:\s*multipart\/report/im.test(raw)) return [];
  const out = [];
  for (const block of raw.replace(/\r\n/g, '\n').split(/\n\s*\n/)) {
    const to = block.match(/^Final-Recipient:\s*rfc822;\s*<?([^\s>]+)>?/im)?.[1];
    if (!to || !/^Action:\s*failed/im.test(block)) continue;
    const status = block.match(/^Status:\s*(\d\.\d+\.\d+)/im)?.[1] ?? '';
    if (status.startsWith('5.') && status !== '5.2.2' && !status.startsWith('5.7.')) out.push(norm(to));
  }
  return out;
}

export function createSender(config, google, welcome) {
  const list = createList(google.sheet(config.sheetId));
  const checker = createChecker(config.adminPublicKey);
  const box = google.gmail(config.mailbox);
  let busy = false, pausedUntil = 0, bouncesAt = 0;
  const seen = new Set();

  // "test" mode: only the owner can get anything. "on": everyone who should. "off": nobody.
  const allowed = (to) => config.mode === 'on' || (config.mode === 'test' && to === config.owner);

  /** Sends one email at most once. `still` is asked again right before it goes. Returns what happened. */
  async function once(run, id, to, build, still = async () => true) {
    if ((await list.sends()).get(id, to)) return 'already';
    const note = (what, gmailId = '') => list.add('Sends', [{ When: new Date().toISOString(), 'Which email': id, To: to, 'What happened': what, Run: run, 'Gmail id': gmailId }]);
    await note('sending');
    if ((await list.sends()).get(id, to)?.run !== run) return 'already'; // another run got there first
    if (!(await still())) return await note('not sent'), 'skipped';
    let gmailId;
    try { gmailId = await box.send(toRaw({ from: config.from, fromName: config.organization, to, ...build() })); }
    catch (e) {
      console.error(`An email could not be sent: ${e.message}`);
      if (e.status === 429 || (e.status === 403 && LIMITS.test(e.reason))) { // Gmail did not take it
        await note('not sent');
        pausedUntil = Date.now() + PAUSE_MS;
        return 'stop';
      }
      if (e.status === 400) return await note('refused by Gmail'), 'refused';
      await note('unclear');   // it may or may not have gone, so it is not tried again
      return 'stop';
    }
    await note('sent', gmailId);
    return 'sent';
  }

  const forPerson = (p, subject, body) => {
    const unsubscribe = linkFor(config.publicUrl, config.linkSecret, p.email);
    return { ...compose({ subject, body, name: p.name, organization: config.organization, address: config.address || '[mailing address not set yet]', unsubscribe }), unsubscribe };
  };

  async function bounces() {
    if (Date.now() - bouncesAt < BOUNCES_EVERY_MS) return;
    bouncesAt = Date.now();
    const ids = (await box.find('from:(mailer-daemon OR postmaster) newer_than:4d')).filter((id) => !seen.has(id));
    if (!ids.length) return;
    const ours = new Set((await list.sends()).all.map((s) => s.to));
    const { no } = await list.audience();
    for (const id of ids) {
      for (const email of deadAddresses(await box.raw(id))) if (ours.has(email) && !no.has(email) && email !== config.owner) await list.block(email, 'bounced', 'bounced');
      seen.add(id);
    }
  }

  async function work() {
    const run = randomUUID().slice(0, 8), end = Date.now() + RUN_MS, done = { sent: 0 };
    const go = () => done.sent < PER_RUN && Date.now() < end;
    // Gmail quietly swaps in the mailbox's own address when it does not know the alias, so check first.
    if (!(await box.aliases()).includes(config.from)) throw new Error(`Gmail does not let ${config.mailbox} send as ${config.from} yet`);
    await bounces();
    const count = async () => (await list.sends()).all.filter((s) => s.when > Date.now() - DAY_MS).length;
    const { ok, people } = await list.audience();
    const rows = (await list.read(UPDATES)).rows.filter((r) => r.State === 'scheduled');

    const updates = [];
    for (const r of rows) {
      const u = checker.open(r.Signed, r.Signature);
      if (!u || u.id !== r.Id || problemWith(u)) { await list.setUpdateState(r.Id, 'not valid'); console.error('An update in the Sheet was not signed by the admin, so it was not sent.'); continue; }
      updates.push(u);
    }
    updates.sort((a, b) => Date.parse(a.sendAt) - Date.parse(b.sendAt));
    const waiting = people.filter((p) => p['To do'] === 'welcome' || p['To do'] === 'asked to come back');
    const due = updates.filter((u) => u.kind === 'list' && Date.parse(u.sendAt) <= Date.now());
    if (!waiting.length && !due.length && !updates.some((u) => u.kind === 'test')) return done;

    let used = await count();
    const track = (what) => { if (what === 'sent') { done.sent++; used++; } return what; };

    for (const u of updates.filter((x) => x.kind === 'test')) {
      if (!go() || used >= config.cap + SPARE) return done;
      const what = track(await once(run, u.id, config.owner, () => { const m = forPerson({ email: config.owner, name: config.ownerName }, u.subject, u.body); return { ...m, subject: `[Test] ${m.subject}` }; }));
      if (what === 'stop') return done;
      await list.setUpdateState(u.id, 'sent');
    }
    for (const p of waiting) {
      if (!go() || used >= config.cap + SPARE) return done;
      const email = norm(p.Email), back = p['To do'] === 'asked to come back';
      const lines = back
        ? [`${p.Name || email} (${email}) opted out or bounced before, and someone just signed them up again.`, "They are still off the list. If you know it's really them, delete their row in \"Do not email\" and set their Status to subscribed."]
        : [`${p.Name || 'Someone'} (${email}) signed up for updates.`, `Source: ${p.Source}`, `What they need: ${p['What they need'] || 'left blank'}`];
      const notice = track(await once(run, `${back ? 'back' : 'notice'} ${email}`, config.owner, () => ({ subject: back ? `Signed up again: ${email}` : `New sign-up: ${p.Name || email}`, text: lines.join('\n') })));
      if (notice === 'stop') return done;
      if (back || !ok.has(email)) { await list.setPerson(email, 'To do', ''); continue; }
      if (!allowed(email) || !config.address) continue; // stays waiting until sending is turned on
      const what = track(await once(run, 'welcome', email, () => forPerson(ok.get(email), welcome.subject, welcome.body), async () => (await list.audience()).ok.has(email)));
      if (what === 'stop') return done;
      await list.setPerson(email, 'To do', '');
    }
    if (config.mode !== 'on' || !config.address) return done;
    for (const u of due) {
      const already = await list.sends();
      // People who signed up after it was due get the next one.
      const left = [...ok.values()].filter((p) => !(p.signedUp > Date.parse(u.sendAt)) && !already.get(u.id, p.email));
      for (const p of left) {
        if (!go() || used >= config.cap) return done;
        if ((await list.read(UPDATES)).rows.find((r) => r.Id === u.id)?.State !== 'scheduled') break; // canceled part way
        const what = track(await once(run, u.id, p.email, () => forPerson(p, u.subject, u.body), async () => (await list.audience()).ok.has(p.email)));
        if (what === 'stop') return done;
      }
      if ((await list.read(UPDATES)).rows.find((r) => r.Id === u.id)?.State === 'scheduled') await list.setUpdateState(u.id, 'sent');
    }
    return done;
  }

  /** One minute's work. Never two at a time. */
  async function run() {
    if (config.mode === 'off' || busy || Date.now() < pausedUntil) return { sent: 0 };
    busy = true;
    try { return await work(); } finally { busy = false; }
  }
  const server = http.createServer(async (req, res) => {
    const json = (code, b) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(b)); };
    req.resume();
    if (req.method !== 'POST' || new URL(req.url, 'http://x').pathname !== '/run') return json(404, { ok: false });
    try { return json(200, { ok: true, ...(await run()) }); }
    catch (e) { console.error(`This run stopped: ${e.message}`); return json(500, { ok: false }); }
  });
  return { run, server };
}
