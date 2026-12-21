import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSender, deadAddresses } from '../sender.js';
import { compose, emailFrom } from '../message.js';
import { GoogleError } from '../google.js';
import { PEOPLE_HEADER, UPDATES_HEADER, config, person, plain, pretend, stranger, subject, to, update } from './fake.js';

const welcome = { subject: 'Thanks for signing up', body: 'Hi {name},\n\nThanks from {organization}.' };
function setup({ people = [], updates = [], over = {} } = {}) {
  const g = pretend();
  g.tabs.People = [PEOPLE_HEADER, ...people];
  g.tabs.Updates = [UPDATES_HEADER, ...updates];
  const make = () => createSender(config(over), g.google, welcome);
  return { g, make, sender: make(), sentTo: () => g.sent.map(to) };
}

test('each person gets their own email, with their own unsubscribe link and the one-click headers', async () => {
  const { g, sender, sentTo } = setup({ people: [person('a@example.org'), person('B@example.org')], updates: [update()] });
  await sender.run();
  assert.deepEqual(sentTo(), ['a@example.org', 'b@example.org']);
  assert.ok(!g.sent.join().match(/^B?cc:/im));
  assert.equal(subject(g.sent[0]), 'News for Sam');
  assert.match(g.sent[0], /^From: "Example Build" <hello@example.com>\r$/m);
  assert.match(g.sent[0], /^List-Unsubscribe-Post: List-Unsubscribe=One-Click\r$/m);
  const code = g.sent[1].match(/^List-Unsubscribe: <https:\/\/mail\.example\.com\/u\/([\w-]+)>\r$/m)[1];
  assert.equal(emailFrom('pretend-secret', code), 'b@example.org');
  assert.match(plain(g.sent[0]), /PO Box 1, Example/);
  assert.equal(g.tabs.Updates[1][1], 'sent');
  await sender.run();
  assert.equal(g.sent.length, 2);
});
test('nobody unsubscribed, bounced, blocked or in doubt is emailed', async () => {
  const { g, sender, sentTo } = setup({ updates: [update()], people: [
    person('out@example.org', 'unsubscribed'), person('gone@example.org', 'bounced'), person('blank@example.org', ''),
    person('twice@example.org'), person('Twice@example.org', 'unsubscribed'), person('listed@example.org'), person('ok@example.org', 'Subscribed '), person('not an email'),
  ] });
  g.tabs['Do not email'] = [['Email', 'When', 'Why'], ['Listed@example.org', '', '']];
  await sender.run();
  assert.deepEqual(sentTo(), ['ok@example.org']);
});
test('someone who unsubscribes while an update is going out is skipped', async () => {
  const { g, sender, sentTo } = setup({ people: [person('a@example.org'), person('b@example.org')], updates: [update()] });
  g.fail = () => { g.tabs.People[2][4] = 'unsubscribed'; };
  await sender.run();
  assert.deepEqual(sentTo(), ['a@example.org']);
});
test('the daily cap holds, and the rest go the next day', async () => {
  const { g, make, sentTo } = setup({ over: { cap: 2 }, people: ['a', 'b', 'c'].map((x) => person(`${x}@example.org`)), updates: [update()] });
  await make().run(); await make().run();
  assert.deepEqual(sentTo(), ['a@example.org', 'b@example.org']);
  assert.equal(g.tabs.Updates[1][1], 'scheduled');
  for (const r of g.tabs.Sends.slice(1)) r[0] = new Date(Date.now() - 25 * 3_600_000).toISOString();
  await make().run();
  assert.deepEqual(sentTo().slice(2), ['c@example.org']);
});
test('two senders at once still send each email once', async () => {
  const { make, sentTo } = setup({ people: ['a', 'b', 'c'].map((x) => person(`${x}@example.org`)), updates: [update()] });
  await Promise.all([make().run(), make().run(), make().run()]);
  await make().run();
  assert.deepEqual(sentTo().sort(), ['a@example.org', 'b@example.org', 'c@example.org']);
});
test('when it is unclear whether Gmail took an email, it is not sent again', async () => {
  const { g, make, sentTo } = setup({ people: [person('a@example.org'), person('b@example.org')], updates: [update()] });
  g.fail = () => { g.fail = null; return new Error('timed out'); };
  await make().run(); await make().run();
  assert.deepEqual(sentTo(), ['b@example.org']);
});
test("Gmail's own limit stops everything, and those people are tried again later", async () => {
  const { g, sender, make, sentTo } = setup({ people: [person('a@example.org')], updates: [update()] });
  g.fail = () => new GoogleError('Gmail', 429, 'rateLimitExceeded');
  await sender.run();
  g.fail = null;
  await sender.run();
  assert.deepEqual(sentTo(), []);            // this one waits an hour
  await make().run();
  assert.deepEqual(sentTo(), ['a@example.org']);
});
test('later, canceled and forged updates are not sent', async () => {
  const canceled = update({ id: 'u-canceled1' }); canceled[1] = 'canceled';
  const swapped = update({ id: 'u-swapped01' }); swapped[5] = swapped[5].replace('Hello.', 'Buy this.');
  const { g, sender } = setup({ people: [person('a@example.org')], updates: [update({ id: 'u-later0001', sendAt: '2099-01-01T00:00:00Z' }), canceled, swapped, update({ id: 'u-forged001' }, stranger)] });
  await sender.run();
  assert.equal(g.sent.length, 0);
  assert.deepEqual(g.tabs.Updates.slice(1).map((r) => r[1]), ['scheduled', 'canceled', 'not valid', 'not valid']);
});
test('people who sign up after an update was due get the next one', async () => {
  const { sender, sentTo } = setup({ people: [person('new@example.org', 'subscribed', '', '2099-01-01T00:00:00Z'), person('hand@example.org', 'subscribed', '', '')], updates: [update()] });
  await sender.run();
  assert.deepEqual(sentTo(), ['hand@example.org']);
});
test('a new sign-up gets one welcome and the owner gets one notice', async () => {
  const { g, make, sentTo } = setup({ people: [person('a@example.org', 'subscribed', 'welcome'), person('hand@example.org')] });
  await make().run(); await make().run();
  assert.deepEqual(sentTo(), ['owner@example.com', 'a@example.org']);
  assert.equal(subject(g.sent[1]), welcome.subject);
  assert.match(plain(g.sent[1]), /Hi Sam,[\s\S]*Unsubscribe: /);
  assert.equal(g.tabs.People[1][6], '');
});
test('in test mode only the owner gets anything, and the rest wait', async () => {
  const { g, make, sentTo } = setup({ over: { mode: 'test' }, people: [person('a@example.org', 'subscribed', 'welcome')], updates: [update(), update({ id: 'u-test00001', kind: 'test' })] });
  await make().run(); await make().run();
  assert.deepEqual(sentTo(), ['owner@example.com', 'owner@example.com']);
  assert.equal(subject(g.sent[0]), '[Test] News for Pat');
  assert.equal(g.tabs.People[1][6], 'welcome');
  assert.equal(g.tabs.Updates[1][1], 'scheduled');
  const off = setup({ over: { mode: 'off' }, updates: [update({ kind: 'test' })] });
  await off.sender.run();
  assert.equal(off.g.sent.length, 0);
});
test('without a mailing address or the alias, nobody on the list is emailed', async () => {
  const a = setup({ over: { address: '' }, people: [person('a@example.org')], updates: [update()] });
  await a.sender.run();
  assert.equal(a.g.sent.length, 0);
  const b = setup({ people: [person('a@example.org')], updates: [update()] });
  b.g.aliases = ['owner@example.com'];
  await assert.rejects(b.sender.run(), /does not let/);
  assert.equal(b.g.sent.length, 0);
});

const bounce = (email, status, action = 'failed') => `From: Mail Delivery Subsystem <mailer-daemon@googlemail.com>\r\nContent-Type: multipart/report; boundary="b"; report-type=delivery-status\r\n\r\n--b\r\nContent-Type: message/delivery-status\r\n\r\nReporting-MTA: dns; googlemail.com\r\n\r\nFinal-Recipient: rfc822; ${email}\r\nAction: ${action}\r\nStatus: ${status}\r\n\r\n--b--`;
test('a dead address is marked bounced; a full mailbox, a delay or a stranger is not', async () => {
  assert.deepEqual(deadAddresses(bounce('A@example.org', '5.1.1')), ['a@example.org']);
  for (const [s, a] of [['5.4.5'], ['5.3.4'], ['5.0.0'], ['5.2.2'], ['5.7.1'], ['4.4.1'], ['5.1.1', 'delayed']]) assert.deepEqual(deadAddresses(bounce('a@example.org', s, a)), []);
  const { g, make } = setup({ people: [person('a@example.org'), person('never-emailed@example.org')], updates: [update({ id: 'u-first0001' })] });
  g.tabs.People[2][4] = 'subscribed'; g.tabs.People[2][3] = '2099-01-01T00:00:00Z';
  await make().run();
  g.mail = { x: bounce('a@example.org', '5.1.1'), y: bounce('never-emailed@example.org', '5.1.1') };
  await make().run();
  assert.deepEqual([g.tabs.People[1][4], g.tabs.People[2][4]], ['bounced', 'subscribed']);
  assert.equal(g.tabs['Do not email'][1][2], 'bounced');
  // Put back by the owner: the same notice does not take them off again.
  g.tabs.People[1][4] = 'subscribed'; g.tabs['Do not email'].pop();
  await make().run();
  assert.equal(g.tabs.People[1][4], 'subscribed');
});
test('names and subjects with accents are safe in the headers', async () => {
  const { g, sender } = setup({ people: [person('a@example.org')], updates: [update({ subject: `Café ${'é'.repeat(80)}\r\nBcc: x@y.zz` })] });
  await sender.run();
  const head = g.sent[0].split('\r\n\r\n')[0];
  assert.ok(!/^Bcc:/im.test(head));
  assert.ok(head.split('\r\n').every((l) => l.length <= 200 && /^[\x20-\x7e]*$/.test(l)));
});
test('a Sheet that fails after the claim, before Gmail, does not lose the person', async () => {
  const { g, make, sentTo } = setup({ people: [person('a@example.org')], updates: [update()] });
  g.onRead = (tab) => { if (tab === 'Sends' && g.tabs.Sends.at(-1)?.[3] === 'sending') { g.onRead = null; throw new GoogleError('Google Sheets', 429); } };
  await assert.rejects(make().run());
  assert.match(g.tabs.Service[1][2], /Sheets answered 429/);
  assert.equal(g.tabs.Updates[1][1], 'scheduled');
  await make().run();
  assert.deepEqual(sentTo(), ['a@example.org']);
  assert.equal(g.tabs.Service[1][2], '');
});
test('a problem with the Gmail account stops the run instead of using up the list', async () => {
  const { g, make, sentTo } = setup({ people: ['a', 'b', 'c'].map((x) => person(`${x}@example.org`)), updates: [update()] });
  for (const [status, reason] of [[400, 'failedPrecondition'], [403, 'forbidden'], [401, 'authError']]) { g.fail = () => new GoogleError('Gmail', status, reason); await make().run(); }
  assert.match(g.tabs.Service[1][2], /Gmail answered 401/);
  g.fail = null;
  await make().run();
  assert.equal(sentTo().length, 3);
});
test('a name typed into the form cannot put a link in an email', async () => {
  for (const name of ['[Claim](https://evil.example/x)', 'https://evil.example', 'evil.example', '$`$`', '**x**', '<b>']) {
    const m = compose({ subject: 'x', body: 'Hi {name},', name, organization: 'O', address: 'A', unsubscribe: 'https://u.example' });
    assert.match(m.html, /<p>Hi there,<\/p>/); assert.ok(!m.text.includes('evil'));
  }
  assert.match(compose({ subject: 'x', body: 'Hi {name},', name: "Zoë-Ann O'Neil", organization: 'O', address: 'A', unsubscribe: 'u' }).text, /Hi Zoë-Ann,/);
});
test('an old update brought back in the Sheet is not sent, and part of the cap is kept for sign-ups', async () => {
  const old = setup({ people: [person('a@example.org')], updates: [update({ sendAt: '2026-01-02T00:00:00Z' })] });
  await old.sender.run();
  assert.deepEqual([old.g.sent.length, old.g.tabs.Updates[1][1]], [0, 'too old']);
  const s = setup({ over: { cap: 5 }, people: 'abcdef'.split('').map((x) => person(`${x}@example.org`)), updates: [update()] });
  await s.make().run(); await s.make().run();
  assert.equal(s.g.sent.length, 4);
});
