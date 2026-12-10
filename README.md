# form-to-sheet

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

If the website is served under a path, give the allowed website address with that path, for example `https://review.example.com/pre/a-practice`. Entries are still matched on the part before the path, and the list is read from under the path.

The list is read from `<your website>/forms.json`. Set `FORMS_URL` only if it lives somewhere else.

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
5. For the spam check: in the Cloud console open **Security > Secret Manager**, create a secret named
   `recaptcha-secret`, and paste your reCAPTCHA secret key as its value.
6. Open the service's address followed by `/status`. It should say `"state":"working"`.
7. Paste the service's address into the website's admin.

## Checking it on your own computer

```bash
npm test
```

The tests run the service against a pretend Google on your computer. Every entry in them is made up.
