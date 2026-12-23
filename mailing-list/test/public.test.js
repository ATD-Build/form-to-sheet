import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPublic } from '../public.js';
import { linkFor } from '../message.js';
import { PEOPLE_HEADER, config, person, pretend, signed, stranger, update } from './fake.js';

async function start(over = {}, g = pretend()) {
  const app = createPublic(config(over), g.google);
  const url = await new Promise((r) => app.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${app.address().port}`)));
  return { g, url, stop: () => app.close() };
}
const good = () => ({ name: 'Sam Sample', email: 'Sam@Example.org', needs: 'A website', optIn: true });
const post = (url, body, headers = {}) => fetch(`${url}/signup`, { method: 'POST', headers: { origin: 'https://example.com', 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
const people = (g) => (g.tabs.People ?? []).slice(1);

test('a sign-up becomes one row, waiting for its welcome', async () => {
  const s = await start({ mode: 'test' });
  assert.equal((await post(s.url, good())).status, 200);
  const [row] = people(s.g);
  assert.deepEqual([row[0], row[1], row[2], row[4], row[5], row[6]], ['sam@example.org', 'Sam Sample', 'Website form', 'subscribed', 'A website', 'welcome']);
  assert.ok(Number.isFinite(Date.parse(row[3])));
  s.stop();
});
test('signing up twice adds nothing and says the same thing', async () => {
  const s = await start({ mode: 'test' });
  const a = await (await post(s.url, good())).json(), b = await (await post(s.url, good())).json();
  assert.deepEqual(a, b);
  assert.equal(people(s.g).length, 1);
  s.stop();
});
test('no opt-in, a bad email, a missing name or a filled hidden field saves nothing', async () => {
  const s = await start();
  for (const bad of [{ optIn: false }, { optIn: 'yes' }, { email: 'nope' }, { email: 'a@b.co\r\nBcc: x@y.zz' }, { email: 'a@b.co,c@d.ee' }, { name: ' ' }]) assert.equal((await post(s.url, { ...good(), ...bad }, { 'x-forwarded-for': String(Math.random()) })).status, 400);
  assert.equal((await post(s.url, { ...good(), company: 'x' }, { 'x-forwarded-for': 'z' })).status, 200);
  assert.equal(people(s.g).length, 0);
  s.stop();
});
test('someone who opted out stays opted out when the form is filled in again', async () => {
  const g = pretend();
  g.tabs.People = [PEOPLE_HEADER, person('sam@example.org', 'unsubscribed')];
  const s = await start({ mode: 'test' }, g);
  assert.equal((await post(s.url, good())).status, 200);
  assert.equal(people(g).length, 1);
  assert.deepEqual([people(g)[0][4], people(g)[0][6]], ['unsubscribed', `asked to come back ${new Date().toISOString().slice(0, 10)}`]);
  s.stop();
});
test('other websites, too many tries, a failed spam check and an open Sheet are refused', async () => {
  const g = pretend(), s = await start({}, g);
  assert.equal((await post(s.url, good(), { origin: 'https://evil.example' })).status, 403);
  g.key = 'k'; g.human = false;
  const c = await start({}, g);
  const none = await start(); // real sending with no spam check: sign-ups wait
  assert.equal((await post(none.url, good())).status, 503);
  none.stop();
  assert.equal((await post(c.url, { ...good(), token: 't' })).status, 400);
  const o = await start({ mode: 'test' }, Object.assign(pretend(), { open: true }));
  assert.equal((await post(o.url, good())).status, 503);
  // A made-up first address in the header does not get around the limit.
  let last;
  for (let i = 0; i < 6; i++) last = await post(s.url, { ...good(), optIn: false }, { 'x-forwarded-for': `${i}.1.1.1, 9.9.9.9` });
  assert.equal(last.status, 429);
  s.stop(); c.stop(); o.stop();
});
test('opening an unsubscribe link changes nothing; pressing the button does', async () => {
  const g = pretend();
  g.tabs.People = [PEOPLE_HEADER, person('sam@example.org')];
  const s = await start({}, g);
  const link = linkFor(s.url, 'pretend-secret', 'sam@example.org');
  assert.ok(!link.includes('sam'));
  assert.equal((await fetch(link)).status, 200);
  assert.equal(people(g)[0][4], 'subscribed');
  const r = await fetch(link, { method: 'POST', body: new URLSearchParams({ 'List-Unsubscribe': 'One-Click' }) });
  assert.equal(r.status, 200);
  assert.equal(people(g)[0][4], 'unsubscribed');
  assert.equal(g.tabs['Do not email'][1][0], 'sam@example.org');
  assert.equal((await fetch(link, { method: 'POST' })).status, 200);
  assert.equal(g.tabs['Do not email'].length, 2);
  s.stop();
});
test('a changed link is refused, and a failed save says they are still on the list', async () => {
  const g = pretend(), s = await start({}, g);
  assert.equal((await fetch(`${s.url}/u/abc`, { method: 'POST' })).status, 404);
  assert.equal((await fetch(linkFor(s.url, 'another-secret', 'sam@example.org'), { method: 'POST' })).status, 404);
  g.sheetDown = true;
  const r = await fetch(linkFor(s.url, 'pretend-secret', 'sam@example.org'), { method: 'POST' });
  assert.equal(r.status, 502);
  assert.match(await r.text(), /may still be on the list/);
  s.stop();
});

const ask = (url, body) => fetch(`${url}/admin`, { method: 'POST', body: JSON.stringify(body) });
const now = () => new Date().toISOString();
test('only the admin can write, see or cancel emails', async () => {
  const s = await start();
  assert.equal((await ask(s.url, signed({ do: 'overview', at: now() }, stranger))).status, 403);
  assert.equal((await ask(s.url, signed({ do: 'overview', at: '2020-01-01T00:00:00Z' }))).status, 403);
  assert.equal((await ask(s.url, { signed: '{"do":"overview"}', signature: 'x' })).status, 403);
  const o = await (await ask(s.url, signed({ do: 'overview', at: now() }))).json();
  assert.deepEqual([o.ok, o.subscribed, o.mode], [true, 0, 'on']);
  s.stop();
});
test('an email is saved once, shows in the overview, and can be canceled while it waits', async () => {
  const s = await start(), row = update({ sendAt: '2099-01-01T00:00:00Z' });
  const save = () => ask(s.url, signed({ do: 'save', at: now(), update: row[5], updateSignature: row[6] }));
  assert.equal((await (await save()).json()).ok, true);
  assert.equal((await (await save()).json()).ok, true);
  assert.equal(s.g.tabs.Updates.length, 2);
  const edited = update({ sendAt: '2099-01-01T00:00:00Z', body: 'Different' });
  assert.match((await (await ask(s.url, signed({ do: 'save', at: now(), update: edited[5], updateSignature: edited[6] }))).json()).error, /earlier version/);
  assert.equal((await (await ask(s.url, signed({ do: 'overview', at: now() }))).json()).updates[0].state, 'scheduled');
  assert.equal((await (await ask(s.url, signed({ do: 'cancel', at: now(), id: row[0] }))).json()).ok, true);
  assert.equal(s.g.tabs.Updates[1][1], 'canceled');
  assert.match((await (await save()).json()).error, /already marked "canceled"/); // Back, then Send again
  const [one, two] = [update({ id: 'u-22222222', sendAt: '2099-01-01T00:00:00Z' }), update({ id: 'u-22222222', now: true })];
  const send = async (r) => (await ask(s.url, signed({ do: 'save', at: now(), update: r[5], updateSignature: r[6] }))).json();
  assert.deepEqual((await Promise.all([send(one), send(one)])).map((r) => r.ok), [true, true]);
  assert.equal(s.g.tabs.Updates.length, 3);
  assert.match((await send(two)).error, /another time/);
  const forged = update({ id: 'u-87654321' }, stranger);
  assert.equal((await ask(s.url, signed({ do: 'save', at: now(), update: forged[5], updateSignature: forged[6] }))).status, 403);
  s.stop();
});
test('the preview shows the footer, and nothing typed becomes HTML', async () => {
  const s = await start();
  const p = await (await ask(s.url, signed({ do: 'preview', at: now(), subject: 'Hi', name: 'Sam', body: 'Hi {name},\n\n<script>x</script> **bold** [site](https://example.com/?a=1&b=2)\n\n- one\n- two' }))).json();
  assert.match(p.html, /<p>Hi Sam,<\/p>/);
  assert.ok(!p.html.includes('<script>'));
  assert.match(p.html, /<strong>bold<\/strong> <a href="https:\/\/example.com\/\?a=1&amp;b=2">site<\/a>/);
  assert.match(p.html, /<ul><li>one<\/li><li>two<\/li><\/ul>/);
  assert.match(p.text, /PO Box 1/);
  assert.match(p.text, /Unsubscribe: https:/);
  s.stop();
});
