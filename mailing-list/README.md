# mailing-list

Sign-ups, unsubscribes and update emails for one organization. The list is a Google Sheet that organization owns,
and the emails go out through its own Google Workspace. No other email company is involved.

Each organization installs its own copy in its own Google Cloud project, with its own Sheet, keys and mailbox.
Copies share this code and nothing else.

It is separate from the form service in the folder above. That one promises it can never read or change an entry.
A mailing list has to do both.

## The two parts

| Part | Who can reach it | What it can do |
| --- | --- | --- |
| Public | Anyone | Takes sign-ups and unsubscribes, and signed requests from the organization's admin. Changes the Sheet. Has no access to Gmail. |
| Sender | Only the clock (Cloud Scheduler), once a minute | Sends welcomes, notices, tests and updates, and marks bounces. Takes no instructions from the call. |

Every email an owner writes is signed by their admin. The sender checks the signature, so neither a break-in at the
public part nor an edit in the Sheet can make it send something the owner didn't write.

## The Sheet

| Tab | What it is |
| --- | --- |
| People | One row per person. Status is `subscribed`, `unsubscribed` or `bounced`. Only `subscribed` gets email. |
| Do not email | Opt-outs and bounces. It wins over the People tab. |
| Updates | The emails written in the admin. |
| Sends | A line before and after every email. |
| Service | When the sender last ran, and what is wrong if something is. |

- **Add someone by hand:** a row in People with their email, name, source ("Knows Pat"), and `subscribed`. They don't get a welcome. Only add people who know you.
- **Someone asks by email to stop:** set their Status to `unsubscribed`.
- **Someone who left wants back in:** delete their row in Do not email and set their Status to `subscribed`. Filling in the form again is not enough, since anyone can type an address. The owner gets a notice.
- Leave Updates and Sends alone. Deleting lines from Sends can make an email go twice.

## Rules the sender keeps

- One email per person. No Cc, no Bcc.
- It looks the person up again right before each email.
- An email is written down before it goes. If it is unclear whether Gmail took it, it is not tried again.
- No more than `DAILY_CAP` in any 24 hours. The rest wait. Up to 50 of those are kept free of updates, so sign-ups still get their welcome on a busy day.
- An update that isn't finished 14 days after its time stops. Anyone who can edit the Sheet can add people to the list, so keep it private.
- It starts in `test`: only the owner can get anything. `on` is a choice someone makes in the installer.
- Every email has a visible unsubscribe link, the one-click headers and the mailing address. With no mailing address set, nobody on the list is emailed.
- Opening an unsubscribe link changes nothing, because mail scanners open links. The button or the mail app's own unsubscribe does it.

## Limits

- **Google counts normal mail too.** A Workspace mailbox may send 2,000 a day, or 500 until the domain has paid Google $100 in total and up to 75 days have passed. Keep the cap well under that.
- The sender needs permission to read mail, to find bounces. It searches only for bounce notices. Google gives this permission for the whole domain, not one mailbox.
- Emails sent this way show in the mailbox's Sent folder.

## Installing it (not yet tested end to end in a real Google Cloud project)

1. Make a Google Cloud project for this only, with billing on.
2. Make an empty Google Sheet. Keep it private.
3. In [Cloud Shell](https://shell.cloud.google.com/cloudshell/editor?cloudshell_git_repo=https://github.com/ATD-Build/form-to-sheet.git&shellonly=true), run:

   ```bash
   cd mailing-list && ./install.sh
   ```

4. Do the steps it prints at the end.
5. Send yourself a test and check that Gmail's "Show original" says PASS for SPF, DKIM and DMARC.
6. When the owner approves, run the installer again and answer `on`.

The welcome email is in `welcome.md`. Run the installer again after changing it.

**For a health practice:** who is on the list can itself be health information. Accept Google's HIPAA agreements first, and have the setup reviewed.

## Tests

```bash
npm test
```

They run against a pretend Google. Everyone in them is made up, and nothing is sent.
