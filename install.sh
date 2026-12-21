#!/usr/bin/env bash
# Installs the waitlist form service into your own Google Cloud project.
# Run it in Cloud Shell. Safe to run again: it updates what is already there.
set -euo pipefail

say() { printf '\n\033[1m%s\033[0m\n' "$*"; }
stop() { printf '\n\033[31m%s\033[0m\n' "$*"; exit 1; }
again() { local n=0; until "$@"; do n=$((n + 1)); [ "$n" -ge 6 ] && return 1; sleep 5; done; }

cd "$(dirname "$0")"
SERVICE=waitlist-form
REGION="${REGION:-us-central1}"

PROJECT="${1:-}"
if [ -z "$PROJECT" ]; then
  say "Your Google Cloud projects:"
  gcloud projects list --format='table(projectId,name)'
  echo "(A project made in the last few minutes may not be listed yet. You can still type its ID.)"
  read -rp "Type the Project ID to install into: " PROJECT
fi
gcloud projects describe "$PROJECT" --format='value(projectId)' >/dev/null 2>&1 || stop "Could not open project '$PROJECT'. Nothing was installed."
if [ "$(gcloud billing projects describe "$PROJECT" --format='value(billingEnabled)' 2>/dev/null)" != "True" ]; then
  stop "Project '$PROJECT' has no billing account. Add one at https://console.cloud.google.com/billing/linkedaccount?project=$PROJECT and run this again. Nothing was installed."
fi

read -rp "Paste your Google Sheet's address (or its ID): " SHEET
SHEET="$(printf '%s' "$SHEET" | sed -E 's#.*/d/([^/?]+).*#\1#' | tr -d '[:space:]')"
[ -n "$SHEET" ] || stop "No Sheet was given. Nothing was installed."
read -rp "Your website address(es), separated by commas (example: https://www.example.com): " ORIGINS
ORIGINS="$(printf '%s' "$ORIGINS" | tr -d '[:space:]')"
[ -n "$ORIGINS" ] || stop "No website address was given. Nothing was installed."
read -rp "Optional: the Google Workspace address to email form answers from (example: admin@example.com), or press Enter to skip: " MAIL_FROM
MAIL_FROM="$(printf '%s' "$MAIL_FROM" | tr -d '[:space:]')"

IDENTITY="$SERVICE@$PROJECT.iam.gserviceaccount.com"
IMAGE="$REGION-docker.pkg.dev/$PROJECT/$SERVICE/$SERVICE:$(date +%Y%m%d%H%M%S)"

say "1 of 5: Turning on the Google services this needs (about a minute)"
gcloud services enable run.googleapis.com artifactregistry.googleapis.com iam.googleapis.com \
  sheets.googleapis.com secretmanager.googleapis.com iamcredentials.googleapis.com gmail.googleapis.com --project "$PROJECT" --quiet

say "2 of 5: Giving the form service its own identity"
gcloud iam service-accounts describe "$IDENTITY" --project "$PROJECT" >/dev/null 2>&1 ||
  gcloud iam service-accounts create "$SERVICE" --display-name "Waitlist form service" --project "$PROJECT" --quiet
again gcloud projects add-iam-policy-binding "$PROJECT" --member "serviceAccount:$IDENTITY" \
  --role roles/secretmanager.secretAccessor --condition None --quiet >/dev/null
# Lets the service sign in to Gmail as MAIL_FROM without any stored key (it signs for itself, nothing else).
again gcloud iam service-accounts add-iam-policy-binding "$IDENTITY" --project "$PROJECT" --member "serviceAccount:$IDENTITY" \
  --role roles/iam.serviceAccountTokenCreator --quiet >/dev/null

say "3 of 5: Building the service"
gcloud artifacts repositories describe "$SERVICE" --location "$REGION" --project "$PROJECT" >/dev/null 2>&1 ||
  again gcloud artifacts repositories create "$SERVICE" --repository-format docker --location "$REGION" --project "$PROJECT" --quiet
gcloud auth configure-docker "$REGION-docker.pkg.dev" --quiet >/dev/null 2>&1
docker build -q -t "$IMAGE" . >/dev/null
again docker push -q "$IMAGE" >/dev/null

say "4 of 5: Starting the service"
again gcloud run deploy "$SERVICE" --image "$IMAGE" --project "$PROJECT" --region "$REGION" \
  --service-account "$IDENTITY" --memory 256Mi --max-instances 2 --no-allow-unauthenticated \
  --set-env-vars "^@^SHEET_ID=$SHEET@ALLOWED_ORIGINS=$ORIGINS@MAIL_FROM=$MAIL_FROM" --quiet

say "5 of 5: Opening it to your website's visitors"
# A public form has to accept visitors who are not signed in. Some organizations block the usual way of
# allowing that, so there is a second way to try.
if ! gcloud run services add-iam-policy-binding "$SERVICE" --project "$PROJECT" --region "$REGION" \
  --member allUsers --role roles/run.invoker --quiet >/dev/null 2>&1; then
  gcloud run services update "$SERVICE" --project "$PROJECT" --region "$REGION" --no-invoker-iam-check --quiet ||
    stop "The service is installed but could not be opened to the public. Your organization's policy blocks it. Send this message to whoever set up your website."
fi

URL="$(gcloud run services describe "$SERVICE" --project "$PROJECT" --region "$REGION" --format='value(status.url)')"
say "Installed."
cat <<DONE

Two things left to do:

  1. Share your Sheet, as Editor, with this address:
       $IDENTITY

  2. Then open this page. It should say "state":"working":
       $URL/status

  Paste this into your website's admin as the waitlist form address:
       $URL

DONE
if [ -n "$MAIL_FROM" ]; then
  CLIENT="$(gcloud iam service-accounts describe "$IDENTITY" --project "$PROJECT" --format='value(oauth2ClientId)')"
  cat <<MAIL
  To let forms email their answers from $MAIL_FROM, a Google Workspace admin does this once:
    admin.google.com > Security > Access and data control > API controls > Domain-wide delegation > Add new
      Client ID:    $CLIENT
      OAuth scopes: https://www.googleapis.com/auth/gmail.send
  It allows sending only, as people in your own Workspace. Until it is done, /status shows "email":"failing" after a
  form tries, and your website sends its plain "new answer" notice instead.

MAIL
fi
