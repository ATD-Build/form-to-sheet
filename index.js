// Starts the service with settings from the environment. Nothing here can be pointed at another place to send entries:
// Google's addresses are fixed in server.js and only the tests replace them.
import { createApp } from './server.js';

const app = createApp({
  sheetId: process.env.SHEET_ID || '',
  allowedOrigins: (process.env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim().replace(/\/$/, '')).filter(Boolean),
  formsUrl: process.env.FORMS_URL || '', // optional: where to read the list of forms, if not <website>/forms.json
  recaptchaMinScore: Number(process.env.RECAPTCHA_MIN_SCORE || 0.5),
  mailFrom: process.env.MAIL_FROM || '', // optional: the Workspace address entries are emailed from, e.g. admin@practice.com
  newsSheetId: process.env.NEWSLETTER_SHEET_ID || '', // optional: the Sheet holding the newsletter lists
  newsFrom: process.env.NEWSLETTER_FROM || process.env.MAIL_FROM || '', // the From address, e.g. newsletter@practice.com (an alias of MAIL_FROM)
  newsName: process.env.NEWSLETTER_NAME || 'Free Yourself',
  newsDailyCap: Number(process.env.NEWSLETTER_DAILY_CAP || 1500), // Gmail allows about 2,000 a day per account, staff mail included
  publicUrl: (process.env.PUBLIC_URL || '').replace(/\/$/, ''), // optional: this service's address, for unsubscribe links
  mailDomains: (process.env.MAIL_DOMAINS || '').split(',').map((s) => s.trim()).filter(Boolean), // who may receive them; default MAIL_FROM's domain
});
const port = parseInt(process.env.PORT, 10) || 8080;
app.listen(port, () => console.log(`form-to-sheet is listening on port ${port}`));
