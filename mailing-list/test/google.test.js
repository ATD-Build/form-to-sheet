// What is said to Google, checked against a pretend Google on this computer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createGoogle } from '../google.js';

test('Gmail access is asked for one mailbox, with two permissions and no key file; the Sheet stores plain text', async () => {
  const seen = [];
  const s = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c)).on('end', () => {
      const url = decodeURIComponent(req.url);
      seen.push({ url, raw, auth: req.headers.authorization });
      const json = (b, code = 200) => { res.writeHead(code); res.end(JSON.stringify(b)); };
      if (url.includes('/token?')) return json({ access_token: 'own', expires_in: 3600 });
      if (url.endsWith('/email')) return res.end('sender@pretend.iam.gserviceaccount.com');
      if (url.endsWith('/project-id')) return res.end('pretend');
      if (url.includes(':signJwt')) return json({ signedJwt: 'signed' });
      if (url === '/oauth') return json({ access_token: 'mail', expires_in: 3600 });
      if (url.endsWith('/sendAs')) return json({ sendAs: [{ sendAsEmail: 'Owner@example.com', isPrimary: true }, { sendAsEmail: 'hello@example.com', verificationStatus: 'accepted' }, { sendAsEmail: 'no@example.com', verificationStatus: 'pending' }] });
      if (url.endsWith('/messages/send')) return json({ error: { errors: [{ reason: 'rateLimitExceeded' }] } }, 429);
      if (url.includes('/secrets/')) return json({}, 404);
      return json({});
    });
  });
  const at = await new Promise((r) => s.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${s.address().port}`)));
  const g = createGoogle({ metadata: at, sheets: at, secrets: at, iam: at, oauth: `${at}/oauth`, gmail: at, docs: at, verify: at });
  const box = g.gmail('owner@example.com');
  assert.deepEqual(await box.aliases(), ['owner@example.com', 'hello@example.com']);
  const claim = JSON.parse(JSON.parse(seen.find((x) => x.url.includes(':signJwt')).raw).payload);
  assert.deepEqual([claim.sub, claim.iss, claim.aud, claim.scope.split(' ').length], ['owner@example.com', 'sender@pretend.iam.gserviceaccount.com', 'https://oauth2.googleapis.com/token', 2]);
  await assert.rejects(box.send('Subject: hi'), (e) => e.status === 429 && e.reason === 'rateLimitExceeded');
  const sent = seen.at(-1);
  assert.equal(sent.auth, 'Bearer mail');
  assert.equal(Buffer.from(JSON.parse(sent.raw).raw, 'base64url').toString(), 'Subject: hi');
  assert.equal(await g.secret('nope'), null);
  await g.sheet('s').append('People', [['=1+1']]);
  assert.match(seen.at(-1).url, /'People'!A1:append\?valueInputOption=RAW/);
  assert.equal(seen.at(-1).auth, 'Bearer own');
  s.close();
});
