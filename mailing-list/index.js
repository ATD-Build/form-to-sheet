// Starts one of the two parts, chosen by PART. Settings come from the environment (see README).
import { readFileSync } from 'node:fs';
import { createGoogle } from './google.js';
import { createPublic } from './public.js';
import { createSender } from './sender.js';

const env = (name, fallback = '') => (process.env[name] ?? fallback).trim();
const google = createGoogle();
const MODES = ['off', 'test', 'on'];
const config = {
  sheetId: env('SHEET_ID'),
  organization: env('ORGANIZATION'),
  address: env('MAILING_ADDRESS'),
  from: env('FROM_ADDRESS').toLowerCase(),         // the alias people see
  mailbox: env('MAILBOX').toLowerCase(),           // the Workspace user the alias belongs to
  owner: env('OWNER_EMAIL').toLowerCase(),         // who gets notices and tests
  ownerName: env('OWNER_NAME'),
  mode: MODES.includes(env('SEND_MODE')) ? env('SEND_MODE') : 'test',
  cap: Math.max(0, Math.min(1500, Number.parseInt(env('DAILY_CAP', '300'), 10) || 0)),
  publicUrl: env('PUBLIC_URL').replace(/\/$/, ''),
  allowedOrigins: env('ALLOWED_ORIGINS').split(',').map((s) => s.trim().replace(/\/$/, '')).filter(Boolean),
  source: env('SOURCE', 'Website form'),
  adminPublicKey: env('ADMIN_PUBLIC_KEY'),
  recaptchaMinScore: Number(env('RECAPTCHA_MIN_SCORE', '0.5')),
  linkSecret: await google.secret('mailing-list-link-secret'),
};
for (const k of ['sheetId', 'organization', 'from', 'mailbox', 'owner', 'linkSecret']) if (!config[k]) throw new Error(`Not started: ${k} is not set.`);

const part = env('PART');
let server;
if (part === 'public') server = createPublic(config, google);
else if (part === 'sender') {
  const [first, ...rest] = readFileSync(new URL('./welcome.md', import.meta.url), 'utf8').split('\n');
  server = createSender(config, google, { subject: first.replace(/^Subject:\s*/, ''), body: rest.join('\n').trim() }).server;
} else throw new Error('Not started: PART must be "public" or "sender".');
const port = Number.parseInt(process.env.PORT, 10) || 8080;
server.listen(port, () => console.log(`mailing-list (${part}) is listening on port ${port}`));
