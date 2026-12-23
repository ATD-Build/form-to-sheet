// Starts the service with settings from the environment. Nothing here can be pointed at another place to send entries:
// Google's addresses are fixed in server.js and only the tests replace them.
import { createApp } from './server.js';

const app = createApp({
  sheetId: process.env.SHEET_ID || '',
  allowedOrigins: (process.env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim().replace(/\/$/, '')).filter(Boolean),
  formsUrl: process.env.FORMS_URL || '', // optional: where to read the list of forms, if not <website>/forms.json
  recaptchaMinScore: Number(process.env.RECAPTCHA_MIN_SCORE || 0.5),
  mailFrom: process.env.MAIL_FROM || '', // optional: the Workspace address entries are emailed from, e.g. admin@practice.com
  mailDomains: (process.env.MAIL_DOMAINS || '').split(',').map((s) => s.trim()).filter(Boolean), // who may receive them; default MAIL_FROM's domain
});
const port = parseInt(process.env.PORT, 10) || 8080;
app.listen(port, () => console.log(`form-to-sheet is listening on port ${port}`));
