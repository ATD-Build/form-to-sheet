#!/usr/bin/env bash
# Installs the mailing list into one organization's own Google Cloud project.
# Run it in Cloud Shell. Safe to run again: it remembers your answers and updates what is already there.
# To change one setting later, run it again and type the new answer. Type - to clear one.
set -euo pipefail

say() { printf '\n\033[1m%s\033[0m\n' "$*"; }
stop() { printf '\n\033[31m%s\033[0m\n' "$*"; exit 1; }
again() { local n=0; until "$@"; do n=$((n + 1)); [ "$n" -ge 6 ] && return 1; sleep 5; done; }

cd "$(dirname "$0")"
REGION="${REGION:-us-central1}"

ask() { # ask NAME "Question" ["used when left blank the first time"]
  local name="$1" now="${!1:-${3:-}}" answer
  read -rp "$2${now:+ [$now]}: " answer
  [ "$answer" = - ] && printf -v "$name" '' || printf -v "$name" '%s' "${answer:-$now}"
}
ask PROJECT "Google Cloud Project ID"
gcloud projects describe "$PROJECT" --format='value(projectId)' >/dev/null 2>&1 || stop "Could not open project '$PROJECT'. Nothing was installed."
[ "$(gcloud billing projects describe "$PROJECT" --format='value(billingEnabled)' 2>/dev/null)" = "True" ] ||
  stop "Project '$PROJECT' has no billing account. Add one at https://console.cloud.google.com/billing/linkedaccount?project=$PROJECT and run this again. Nothing was installed."
# One file of answers per project, so one organization's settings are never offered to another.
SAVED="$HOME/.mailing-list-$PROJECT"
# shellcheck disable=SC1090
if [ -f "$SAVED" ]; then . "$SAVED"; fi
ask SHEET_ID "Your Google Sheet's address (or its ID)"
SHEET_ID="$(printf '%s' "$SHEET_ID" | sed -E 's#.*/d/([^/?]+).*#\1#' | tr -d '[:space:]')"
ask ALLOWED_ORIGINS "Your website address(es), separated by commas (example: https://www.example.com)"
ask ORGANIZATION "Your organization's name, as people should see it"
ask MAILING_ADDRESS "Mailing address for the bottom of every email (blank for now is fine: only tests can be sent)"
ask FROM_ADDRESS "Address the emails come from (example: hello@example.com)"
ask MAILBOX "The Google Workspace login that address belongs to"
ask OWNER_EMAIL "Who gets sign-up notices and test emails" "$MAILBOX"
ask OWNER_NAME "Their name"
ask DAILY_CAP "Most emails to send in 24 hours" "300"
ask ADMIN_PUBLIC_KEY "The admin's public key (blank for now is fine)"
ask SEND_MODE "Sending: off, test (only $OWNER_EMAIL gets email) or on" "test"
case "$SEND_MODE" in off|test|on) ;; *) stop "Sending must be off, test or on. Nothing was installed." ;; esac
if [ "$SEND_MODE" = on ]; then
  read -rp "People on the list will get real email. Type YES to go on: " sure
  [ "$sure" = YES ] || stop "Nothing was installed."
fi
for v in SHEET_ID ALLOWED_ORIGINS ORGANIZATION FROM_ADDRESS MAILBOX OWNER_EMAIL; do [ -n "${!v}" ] || stop "$v was left blank. Nothing was installed."; done
umask 077
: > "$SAVED"
for v in PROJECT SHEET_ID ALLOWED_ORIGINS ORGANIZATION MAILING_ADDRESS FROM_ADDRESS MAILBOX OWNER_EMAIL OWNER_NAME DAILY_CAP ADMIN_PUBLIC_KEY SEND_MODE; do printf '%s=%q\n' "$v" "${!v}" >> "$SAVED"; done

PUBLIC=mailing-list
SENDER=mailing-list-sender
CLOCK=mailing-list-clock
at() { echo "$1@$PROJECT.iam.gserviceaccount.com"; }
NUMBER="$(gcloud projects describe "$PROJECT" --format='value(projectNumber)')"
PUBLIC_URL="https://$PUBLIC-$NUMBER.$REGION.run.app"
SENDER_URL="https://$SENDER-$NUMBER.$REGION.run.app"
IMAGE="$REGION-docker.pkg.dev/$PROJECT/$PUBLIC/$PUBLIC:$(date +%Y%m%d%H%M%S)"

say "1 of 6: Turning on the Google services this needs (about a minute)"
gcloud services enable run.googleapis.com artifactregistry.googleapis.com iam.googleapis.com iamcredentials.googleapis.com \
  sheets.googleapis.com gmail.googleapis.com secretmanager.googleapis.com cloudscheduler.googleapis.com --project "$PROJECT" --quiet

say "2 of 6: Giving each part its own identity"
for sa in "$PUBLIC" "$SENDER" "$CLOCK"; do
  gcloud iam service-accounts describe "$(at $sa)" --project "$PROJECT" >/dev/null 2>&1 ||
    gcloud iam service-accounts create "$sa" --display-name "$sa" --project "$PROJECT" --quiet
done
# The sender signs its own requests for Gmail access, so no key file is ever made.
again gcloud iam service-accounts add-iam-policy-binding "$(at $SENDER)" --project "$PROJECT" \
  --member "serviceAccount:$(at $SENDER)" --role roles/iam.serviceAccountTokenCreator --quiet >/dev/null

say "3 of 6: Making the secret for unsubscribe links"
# Made once and never replaced: a new one would break the links in emails already sent.
gcloud secrets describe mailing-list-link-secret --project "$PROJECT" >/dev/null 2>&1 ||
  gcloud secrets create mailing-list-link-secret --replication-policy automatic --project "$PROJECT" --quiet
# On its own line, so a failed look-up stops the script here instead of passing for "none yet".
VERSIONS="$(gcloud secrets versions list mailing-list-link-secret --project "$PROJECT" --limit 1 --format='value(name)')"
if [ -z "$VERSIONS" ]; then openssl rand -base64 32 | gcloud secrets versions add mailing-list-link-secret --data-file=- --project "$PROJECT" --quiet >/dev/null; fi
# The public part may read secrets in this project (this one, and recaptcha-secret if you add it). The sender, only this one.
again gcloud projects add-iam-policy-binding "$PROJECT" --member "serviceAccount:$(at $PUBLIC)" \
  --role roles/secretmanager.secretAccessor --condition None --quiet >/dev/null
again gcloud secrets add-iam-policy-binding mailing-list-link-secret --project "$PROJECT" \
  --member "serviceAccount:$(at $SENDER)" --role roles/secretmanager.secretAccessor --quiet >/dev/null

say "4 of 6: Building"
gcloud artifacts repositories describe "$PUBLIC" --location "$REGION" --project "$PROJECT" >/dev/null 2>&1 ||
  again gcloud artifacts repositories create "$PUBLIC" --repository-format docker --location "$REGION" --project "$PROJECT" --quiet
gcloud auth configure-docker "$REGION-docker.pkg.dev" --quiet >/dev/null 2>&1
docker build -q -t "$IMAGE" . >/dev/null
again docker push -q "$IMAGE" >/dev/null

say "5 of 6: Starting both parts"
SETTINGS="$(mktemp)"; trap 'rm -f "$SETTINGS"' EXIT
export SHEET_ID ALLOWED_ORIGINS ORGANIZATION MAILING_ADDRESS FROM_ADDRESS MAILBOX OWNER_EMAIL OWNER_NAME DAILY_CAP ADMIN_PUBLIC_KEY SEND_MODE PUBLIC_URL
settings() { PART="$1" python3 -c 'import json,os; print(json.dumps({k: os.environ[k] for k in "PART SHEET_ID ALLOWED_ORIGINS ORGANIZATION MAILING_ADDRESS FROM_ADDRESS MAILBOX OWNER_EMAIL OWNER_NAME DAILY_CAP ADMIN_PUBLIC_KEY SEND_MODE PUBLIC_URL".split()}))' > "$SETTINGS"; }
settings public
again gcloud run deploy "$PUBLIC" --image "$IMAGE" --project "$PROJECT" --region "$REGION" --service-account "$(at $PUBLIC)" \
  --memory 256Mi --max-instances 2 --no-allow-unauthenticated --env-vars-file "$SETTINGS" --quiet
settings sender
again gcloud run deploy "$SENDER" --image "$IMAGE" --project "$PROJECT" --region "$REGION" --service-account "$(at $SENDER)" \
  --memory 256Mi --max-instances 1 --concurrency 1 --timeout 120 --no-allow-unauthenticated --env-vars-file "$SETTINGS" --quiet
# Visitors are not signed in, so the public part has to accept them. Some organizations block the usual way
# of allowing that, so there is a second way to try. The sender stays closed.
if ! gcloud run services add-iam-policy-binding "$PUBLIC" --project "$PROJECT" --region "$REGION" --member allUsers --role roles/run.invoker --quiet >/dev/null 2>&1; then
  gcloud run services update "$PUBLIC" --project "$PROJECT" --region "$REGION" --no-invoker-iam-check --quiet ||
    stop "Installed, but the sign-up part could not be opened to visitors: your organization's policy blocks it."
fi

say "6 of 6: Starting the clock that wakes the sender once a minute"
again gcloud run services add-iam-policy-binding "$SENDER" --project "$PROJECT" --region "$REGION" --member "serviceAccount:$(at $CLOCK)" --role roles/run.invoker --quiet >/dev/null
verb=create
gcloud scheduler jobs describe "$SENDER" --location "$REGION" --project "$PROJECT" >/dev/null 2>&1 && verb=update
again gcloud scheduler jobs "$verb" http "$SENDER" --location "$REGION" --project "$PROJECT" --schedule '* * * * *' \
  --uri "$SENDER_URL/run" --http-method POST --oidc-service-account-email "$(at $CLOCK)" --oidc-token-audience "$SENDER_URL" \
  --attempt-deadline 120s --quiet >/dev/null

say "Installed. Sending is set to: $SEND_MODE"
cat <<DONE

Left to do, the first time only:

  1. Share your Sheet, as Editor, with both of these (untick "Notify people"):
       $(at $PUBLIC)
       $(at $SENDER)

  2. In Google Admin (https://admin.google.com): Security > Access and data control > API controls >
     Manage domain-wide delegation > Add new.
       Client ID:  $(gcloud iam service-accounts describe "$(at $SENDER)" --project "$PROJECT" --format='value(oauth2ClientId)')
       Scopes:     https://www.googleapis.com/auth/gmail.send,https://www.googleapis.com/auth/gmail.readonly

  3. In Gmail, signed in as $MAILBOX: Settings > See all settings > Accounts > "Send mail as". Add
     $FROM_ADDRESS if it is not listed. Without this nothing can be sent.

  4. For the spam check: make a reCAPTCHA v3 key for your website (https://www.google.com/recaptcha/admin),
     then save its secret key, in this project, as a secret named recaptcha-secret:
       https://console.cloud.google.com/security/secret-manager?project=$PROJECT
     Once sending is "on", sign-ups are refused until this is there.

  5. Open this page. It should say "state":"working":
       $PUBLIC_URL/status

The address for your website and admin settings:
       $PUBLIC_URL

DONE
