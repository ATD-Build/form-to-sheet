// A pretend Google: one Sheet, one mailbox, no network. Every person here is made up.
import { generateKeyPairSync, sign } from 'node:crypto';
import { GoogleError } from '../google.js';

export function pretend() {
  const g = { tabs: { Sheet1: [] }, sent: [], mail: {}, aliases: ['hello@example.com'], open: false, key: null, human: true, fail: null, sheetDown: false };
  const check = () => { if (g.sheetDown) throw new GoogleError('Google Sheets', 500); };
  g.google = {
    secret: async () => g.key,
    human: async () => g.human,
    sheet: () => ({
      tabs: async () => (check(), Object.keys(g.tabs)),
      addTabs: async (t) => { check(); for (const x of t) g.tabs[x] = []; },
      rows: async (tab) => (check(), g.onRead?.(tab), structuredClone(g.tabs[tab])),
      put: async (tab, cell, rows) => {
        check();
        const col = cell.charCodeAt(0) - 65, line = Number(cell.slice(1)) - 1;
        rows.forEach((r, i) => { g.tabs[tab][line + i] ??= []; r.forEach((v, j) => (g.tabs[tab][line + i][col + j] = v)); });
      },
      append: async (tab, rows) => { check(); g.tabs[tab].push(...rows.map((r) => r.map(String))); },
      sharing: async () => (g.open ? 'public' : 'private'),
    }),
    gmail: () => ({
      ready: async () => 'x',
      send: async (raw) => { if (g.fail) { const e = g.fail(); if (e) throw e; } g.sent.push(raw); return `m${g.sent.length}`; },
      aliases: async () => g.aliases,
      find: async () => Object.keys(g.mail),
      raw: async (id) => g.mail[id],
    }),
  };
  return g;
}
const pair = generateKeyPairSync('ed25519');
export const PUBLIC_KEY = pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
export const signed = (o, key = pair.privateKey) => { const text = JSON.stringify(o); return { signed: text, signature: sign(null, Buffer.from(text), key).toString('base64') }; };
export const stranger = generateKeyPairSync('ed25519').privateKey;

export const config = (over = {}) => ({
  sheetId: 's', organization: 'Example Build', address: 'PO Box 1, Example, UT 84000', from: 'hello@example.com', mailbox: 'owner@example.com',
  owner: 'owner@example.com', ownerName: 'Pat Owner', mode: 'on', cap: 300, publicUrl: 'https://mail.example.com', allowedOrigins: ['https://example.com'],
  source: 'Website form', adminPublicKey: PUBLIC_KEY, recaptchaMinScore: 0.5, linkSecret: 'pretend-secret', retryMs: 1, ...over,
});
export const PEOPLE_HEADER = ['Email', 'Name', 'Source', 'Signed up', 'Status', 'What they need', 'To do'];
export const person = (email, status = 'subscribed', toDo = '', signedUp = '2026-01-01T00:00:00Z') => [email, 'Sam Sample', 'Knows Pat', signedUp, status, '', toDo];
export function update(over = {}, key) {
  const u = { id: 'u-12345678', kind: 'list', subject: 'News for {name}', body: 'Hi {name},\n\nHello.', sendAt: new Date(Date.now() - 1000).toISOString(), by: 'pat', now: false, at: new Date().toISOString(), ...over };
  const s = signed(u, key);
  return [u.id, 'scheduled', u.subject, u.sendAt, u.by, s.signed, s.signature];
}
export const UPDATES_HEADER = ['Id', 'State', 'Subject', 'Send at', 'Written by', 'Signed', 'Signature'];
export const to = (raw) => raw.match(/^To: (.*)$/m)[1].trim();
export const subject = (raw) => raw.match(/^Subject: (.*)$/m)[1].trim();
export const plain = (raw) => Buffer.from(raw.split('Content-Transfer-Encoding: base64\r\n\r\n')[1].split('\r\n--')[0], 'base64').toString('utf8');
