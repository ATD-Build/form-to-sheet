# form-to-sheet

This repo holds two services. This page is about the form service. The mailing list (sign-ups and update emails) is in [`mailing-list/`](mailing-list/README.md).

A small service that receives a website's waitlist form and adds each entry as a row in a Google Sheet.

It runs in the Google Cloud project of whoever owns the Sheet. The website's visitor sends the entry straight
to it. The website's builder never receives, stores or can read an entry.

## What it does

| Address | What happens |
| --- | --- |
| `POST /submit` | Checks the entry and adds one row to the `Waitlist` tab. |
| `GET /status` | Says whether the service is working. Holds nothing a visitor typed. |

There is no address that reads, lists, changes or deletes entries. To see entries, open the Sheet.

## More than one form

The website can describe its own forms, and each gets its own tab in the same Sheet.

- The website publishes a list of its forms at `/forms.json`: each form's id, name and questions. Questions only, never answers.
- A page sends an entry to `POST /submit/<form id>`. The service reads the list from the same website the entry came from, checks every answer against that form's questions, and adds a row to the tab named after the form. The tab is made the first time it is needed.
- Columns go by title. A question added later gets a new column at the end. A column someone moved in the Sheet still gets the right answer.
- Renaming a form starts a new tab. The old tab and its rows stay.
- If the website's list cannot be read, the last good list is used. With none, the form is refused and the visitor is told nothing was saved.
- `POST /submit` (no id) is still the built-in waitlist form.

The list is read from `<your website>/forms.json`. Set `FORMS_URL` only if it lives somewhere else.

## A Sheet per form, or per therapist

- A form in the list may name a Sheet of its own (`"sheet": "<Sheet id>"`). Its entries go there instead of the main Sheet.
- One choice question per form may route entries by the answer: `"route": { "<option>": "<Sheet id>" }`. A therapist
  waitlist uses this: each therapist can have their own continuous waitlist Sheet, and an entry that picks them goes there.
  An option with no Sheet uses the form's Sheet, or the main one.
- Each of those Sheets must be shared, as Editor, with the service's Google identity (`/status` shows it as
  `service_email`). Without that the entry is refused and the visitor is told nothing was saved.
- Every Sheet is checked the same way as the main one: if it is open to anyone with the link, its entries are refused.
  `/status` lists the other Sheets under `other_sheets` with whether the service can write to each and how it is shared.

## Telling the website a new entry is in

If Secret Manager holds a secret named `site-key`, the service sends `POST <website>/api/v1/forms/notify` after each
saved entry, with that key, so the website can email staff "a new answer is in". It sends only the form's id and, for a
routed form, the option chosen (a therapist's name). Never an answer. With no such secret nothing is sent. A failure
here is logged and never undoes the saved entry.

## Emailing a form's answers

A form can ask for its answers to be emailed (the website's `email_answers` list), such as a contact form whose message
staff want to read and reply to. The service sends it through Gmail **as `MAIL_FROM`, from your own Google Workspace**,
so the answers stay with Google and never pass through the website. It sends only to addresses in `MAIL_DOMAINS`
(default: `MAIL_FROM`'s domain), whatever the website's list says. Reply-To is the person who wrote.

There is no stored key. The service signs for its own identity (it holds the Service Account Token Creator role on
itself) and trades that for a Gmail token that can only send. A Workspace admin allows it once under Security > API
controls > Domain-wide delegation: this service's client ID with the scope `https://www.googleapis.com/auth/gmail.send`.
`install.sh` prints the client ID. If sending fails, the entry is still saved, `/status` shows `"email": "failing"`,
and the website is told it was not emailed, so it sends its plain notice instead.

## Newsletter sign-ups

A sign-up is saved like any other entry: in the form's tab in the Sheet (the newsletter form's own tab, or the
"sign me up" column on a contact form). Nothing is sent to the website. Sending newsletters from the practice's
Workspace, with the lists kept in a Google Sheet, is planned for a later version.

## How it protects the form

- Only pages on the website addresses you list may send entries.
- Each answer is checked for length and form. Anything unexpected is refused.
- A hidden field catches simple spam programs.
- One connection may send five entries in ten minutes.
- Google reCAPTCHA is checked when a secret key is set.
- Entries are stored as plain text, so a typed formula never runs in the Sheet.
- Nothing a visitor typed is written to the logs.

## Settings

| Name | Meaning |
| --- | --- |
| `SHEET_ID` | The long code in the Sheet's address, between `/d/` and `/edit`. |
| `ALLOWED_ORIGINS` | Website addresses that may send entries, separated by commas. |
| `RECAPTCHA_MIN_SCORE` | Lowest reCAPTCHA score accepted. Default 0.5. |
| `MAIL_FROM` | Optional. The Workspace address form answers are emailed from. Empty: nothing is emailed. |
| `MAIL_DOMAINS` | Optional. Domains answers may be emailed to, separated by commas. Default: `MAIL_FROM`'s domain. |

The reCAPTCHA secret key is not a setting. It is kept in Secret Manager, in the same project, as a secret named
`recaptcha-secret`. With no such secret the spam check is off.

## Installing it in your own Google Cloud (not yet tested end to end)

1. Before any real entries: accept Google's HIPAA agreements. In the Cloud console, open **IAM & Admin > Privacy**
   and choose **Review and Accept** under the HIPAA Business Associate Addendum. In the Workspace Admin console,
   open **Account settings > Legal and compliance**. The service cannot check this for you.
2. Make a Google Sheet for the entries.
3. Open Cloud Shell with the link below, tick **Trust repo**, and click **Authorize** when asked.

   https://shell.cloud.google.com/cloudshell/editor?cloudshell_git_repo=https://github.com/ATD-Build/form-to-sheet.git&shellonly=true

   Then type this and press Enter. It asks three questions.

   ```bash
   ./install.sh
   ```

4. Share the Sheet, as Editor, with the service's Google identity. It looks like
   `waitlist-form@YOUR-PROJECT.iam.gserviceaccount.com`. The install prints the exact address.
5. For the spam check (optional; only if the website's pages load reCAPTCHA): in the Cloud console open
   **Security > Secret Manager**, create a secret named `recaptcha-secret`, and paste your reCAPTCHA secret key as its
   value. Leave it out if the website does not send a reCAPTCHA token, or every entry will be refused.
6. To have staff emailed about new entries: in the website's admin make an API key with the editor role, then in
   **Security > Secret Manager** create a secret named `site-key` and paste the key as its value.
7. Open the service's address followed by `/status`. It should say `"state":"working"`.
8. Paste the service's address into the website's admin.

## Checking it on your own computer

```bash
npm test
```

The tests run the service against a pretend Google on your computer. Every entry in them is made up.
