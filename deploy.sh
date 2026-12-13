#!/usr/bin/env bash
set -euo pipefail

#=============================================================================
# deploy.sh — Whats New Summary Notifier deployment via CodeBuild
#
# Usage:
#   Interactive (default):
#     bash deploy.sh
#
#   Non-interactive:
#     bash deploy.sh \
#       --webhook-url "https://hooks.slack.com/..." \
#       --destination slack \
#       --language japanese \
#       --tenant test \
#       --alarm-email ops@example.com
#
#   Destroy:
#     bash deploy.sh --destroy [--tenant test]
#=============================================================================

REPO_URL="https://github.com/aws-samples/whats-new-summary-notifier.git"
PROJECT_PREFIX="whats-new-summary-notifier"
CODEBUILD_IMAGE="aws/codebuild/amazonlinux-x86_64-standard:6.0"

# Defaults
TENANT=""
DESTINATION="slack"
LANGUAGE="japanese"
WEBHOOK_URL=""
SSM_PARAM_NAME=""
DESTROY=false
NON_INTERACTIVE=false
CONFIG_FILE=""
ALARM_EMAIL=""
ALARM_TOPIC_ARN=""
NO_NEW_ENTRIES_DAYS=""
MODEL_IDS_ARG=""
ACCEPT_MODEL_TERMS=false
CHECK_MODELS_ONLY=false
SKIP_MODEL_CHECK=false
NOTIFIER_FLAGS=false
USE_FILE_NOTIFIERS=false

# Defined before the argument loop below: -h calls it there.
usage() {
  cat <<'EOF'
Usage: bash deploy.sh [OPTIONS]

Options:
  --tenant NAME         Tenant name for multi-tenant deployment (optional)
  --destination TYPE    Notification destination: slack, teams or googlechat
                        (Google Chat is a preview; default: slack)
  --language LANG       Summary language: japanese or english (default: japanese)
                        Either option replaces the notifiers of the --config file
                        with one notifier built from the options
  --webhook-url URL     Webhook URL for notifications
  --ssm-param NAME      SSM Parameter Store name for the webhook URL (default: the
                        webhookUrlParameterName of the --config file's notifiers,
                        else auto-generated)
  --config FILE         Tenant config JSON file (e.g., tenants/test.json). Every
                        key in it is deployed; the options above and below win
                        over the file, and the file wins over cdk.json
  --alarm-email ADDR    Email the stack's alarms (ALARM and OK) to this address;
                        confirm the subscription email SNS sends after the deploy
  --alarm-topic-arn ARN Send the stack's alarms to this existing SNS topic instead
  --no-new-entries-days N
                        Also alarm when no new article arrives for N days (1-7)
                        Pass the same alarm options on every update: a deploy
                        without them removes the alarm notifications
  --model-ids ID,ID,... Models to summarize with (default: modelIds in the
                        --config file, else modelIds in cdk.json).
                        The checked list is the one deployed
  --accept-model-terms  Enable the models that are not enabled yet and accept
                        their license terms without asking
  --check-models-only   Check the models and stop: no subscription, no deploy
  --skip-model-check    Deploy without checking the models
  --destroy             Destroy the stack instead of deploying
  --non-interactive     Skip interactive prompts
  -h, --help            Show this help

Before it creates anything, deploy.sh calls each model once with your
credentials (a short request, billed at the model's normal rate). A first call
to a model that this account has not used yet subscribes the account to it and
accepts its license terms, as a first call from the Amazon Bedrock console does.

Exit codes: 0 done, 1 other failure, 3 models need your consent,
4 models cannot be enabled with your credentials (a request for your
administrator is written), 5 AWS CLI older than 2.27.42
EOF
}

#-----------------------------------------------------------------------------
# Parse CLI arguments
#-----------------------------------------------------------------------------
while [[ $# -gt 0 ]]; do
  case $1 in
    --tenant)         TENANT="$2"; shift 2 ;;
    --destination)    DESTINATION="$2"; NOTIFIER_FLAGS=true; shift 2 ;;
    --language)       LANGUAGE="$2"; NOTIFIER_FLAGS=true; shift 2 ;;
    --webhook-url)    WEBHOOK_URL="$2"; shift 2 ;;
    --ssm-param)      SSM_PARAM_NAME="$2"; shift 2 ;;
    --config)         CONFIG_FILE="$2"; shift 2 ;;
    --alarm-email)    ALARM_EMAIL="$2"; shift 2 ;;
    --alarm-topic-arn) ALARM_TOPIC_ARN="$2"; shift 2 ;;
    --no-new-entries-days) NO_NEW_ENTRIES_DAYS="$2"; shift 2 ;;
    --model-ids)      MODEL_IDS_ARG="$2"; shift 2 ;;
    --accept-model-terms) ACCEPT_MODEL_TERMS=true; shift ;;
    --check-models-only) CHECK_MODELS_ONLY=true; shift ;;
    --skip-model-check) SKIP_MODEL_CHECK=true; shift ;;
    --destroy)        DESTROY=true; shift ;;
    --non-interactive) NON_INTERACTIVE=true; shift ;;
    -h|--help)        usage; exit 0 ;;
    *)                echo "Unknown option: $1"; exit 1 ;;
  esac
done

#-----------------------------------------------------------------------------
# Interactive prompts
#-----------------------------------------------------------------------------
ask() {
  local prompt="$1" default="$2" var="$3"
  if [[ "${!var}" != "" ]]; then return; fi
  read -rp "$prompt [$default]: " input
  eval "$var=\"${input:-$default}\""
}

ask_required() {
  local prompt="$1" var="$2"
  if [[ "${!var}" != "" ]]; then return; fi
  while true; do
    read -rp "$prompt: " input
    if [[ -n "$input" ]]; then
      eval "$var=\"$input\""
      return
    fi
    echo "  This field is required."
  done
}

# The --config file is read here, on this machine: CodeBuild clones the source from GitHub,
# where the file usually does not exist, so its keys reach the stack only in CDK_CONTEXT_JSON
# (built below). Checked here so a broken file stops before anything is created.
if [[ -n "$CONFIG_FILE" ]]; then
  echo "Loading config from: $CONFIG_FILE"
  CONFIG_INFO=$(CONFIG_FILE="$CONFIG_FILE" python3 -c '
import json, os, re, sys
path = os.environ["CONFIG_FILE"]
try:
    d = json.load(open(path))
except (OSError, ValueError) as e:
    sys.exit("Cannot read the --config file %s (%s)" % (path, e))
if not isinstance(d, dict):
    sys.exit("The --config file %s must hold a JSON object" % path)
tenant = d.get("tenant", "")
if not isinstance(tenant, str):
    sys.exit("tenant in %s must be a string" % path)
for key in ("alarms", "summarizers"):
    if key in d and not isinstance(d[key], dict):
        sys.exit("%s in %s must be an object" % (key, path))
if "modelRegion" in d and not (isinstance(d["modelRegion"], str) and re.fullmatch(r"[a-z0-9-]+", d["modelRegion"])):
    sys.exit("modelRegion in %s must be a Region name" % path)
param = ""
if "notifiers" in d:
    n = d["notifiers"]
    if not isinstance(n, dict) or not n or not all(isinstance(v, dict) for v in n.values()):
        sys.exit("notifiers in %s must be an object of notifier objects" % path)
    params = {v.get("webhookUrlParameterName") for v in n.values()}
    if len(params) != 1 or not all(isinstance(p, str) and re.fullmatch(r"[A-Za-z0-9_./-]+", p) for p in params):
        sys.exit("Every notifier in %s must have the same webhookUrlParameterName, an SSM parameter name: deploy.sh stores one"
                 " webhook URL. For notifiers with several webhooks, use cdk deploy -c config=%s" % (path, path))
    param = params.pop()
print(tenant)
print("true" if "notifiers" in d else "false")
print(param)
') || exit 1
  TENANT="${TENANT:-$(sed -n 1p <<< "$CONFIG_INFO")}"
  # --destination and --language build one notifier from the options, as without a file
  if [[ "$(sed -n 2p <<< "$CONFIG_INFO")" == true && "$NOTIFIER_FLAGS" == false ]]; then
    USE_FILE_NOTIFIERS=true
    SSM_PARAM_NAME="${SSM_PARAM_NAME:-$(sed -n 3p <<< "$CONFIG_INFO")}"
  fi
fi

if [[ "$NON_INTERACTIVE" == false && "$DESTROY" == false && "$CHECK_MODELS_ONLY" == false ]]; then
  echo "============================================"
  echo " Whats New Summary Notifier - Deploy Setup"
  echo "============================================"
  echo ""

  ask "Tenant name (leave empty for default)" "" TENANT
  if [[ "$USE_FILE_NOTIFIERS" == true ]]; then
    echo ""
    echo "Notifiers: from $CONFIG_FILE (webhook URL parameter $SSM_PARAM_NAME)"
  else
    echo ""
    echo "Notification destination:"
    echo "  1) Slack"
    echo "  2) Microsoft Teams"
    echo "  3) Google Chat (preview)"
    case "$DESTINATION" in
      teams)      dest_default=2 ;;
      googlechat) dest_default=3 ;;
      *)          dest_default=1 ;;
    esac
    read -rp "Select [$dest_default]: " dest_choice
    case "${dest_choice:-$dest_default}" in
      2) DESTINATION="teams" ;;
      3) DESTINATION="googlechat" ;;
      *) DESTINATION="slack" ;;
    esac

    echo ""
    echo "Summary language:"
    echo "  1) Japanese"
    echo "  2) English"
    read -rp "Select [1]: " lang_choice
    case "${lang_choice:-1}" in
      2) LANGUAGE="english" ;;
      *) LANGUAGE="japanese" ;;
    esac
  fi

  echo ""
  ask_required "Webhook URL" WEBHOOK_URL

  if [[ -z "$ALARM_TOPIC_ARN" ]]; then
    echo ""
    ask "Email for alarm notifications (optional, Enter to skip)" "" ALARM_EMAIL
  fi
fi

# Checked here so a typo stops before anything is created. The stack checks again at synth.
if [[ -n "$ALARM_EMAIL" && -n "$ALARM_TOPIC_ARN" ]]; then
  echo "Use either --alarm-email or --alarm-topic-arn, not both"; exit 1
fi
if [[ -n "$ALARM_EMAIL" && ! "$ALARM_EMAIL" =~ ^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$ ]]; then
  echo "Not an email address: $ALARM_EMAIL"; exit 1
fi
# No {1,256} in the pattern: macOS regex allows at most 255 repetitions, so bash 3.2 there
# rejects every ARN. The topic name length (1-256) is checked separately.
ALARM_TOPIC_NAME="${ALARM_TOPIC_ARN##*:}"
if [[ -n "$ALARM_TOPIC_ARN" ]] && { [[ ! "$ALARM_TOPIC_ARN" =~ ^arn:aws[a-z-]*:sns:[a-z0-9-]+:[0-9]{12}:[A-Za-z0-9_-]+$ ]] || (( ${#ALARM_TOPIC_NAME} > 256 )); }; then
  echo "Not the ARN of an SNS standard topic: $ALARM_TOPIC_ARN"; exit 1
fi
if [[ -n "$NO_NEW_ENTRIES_DAYS" && ! "$NO_NEW_ENTRIES_DAYS" =~ ^[1-7]$ ]]; then
  echo "--no-new-entries-days must be a whole number from 1 to 7: $NO_NEW_ENTRIES_DAYS"; exit 1
fi

case "$DESTINATION" in
  slack|teams|googlechat) ;;
  *) echo "Unknown destination: $DESTINATION (use slack, teams or googlechat)"; exit 1 ;;
esac

if [[ "$CHECK_MODELS_ONLY" == true && ( "$SKIP_MODEL_CHECK" == true || "$DESTROY" == true ) ]]; then
  echo "--check-models-only cannot be used with --skip-model-check or --destroy"; exit 1
fi

# The models to deploy: --model-ids, else modelIds in the --config file, else modelIds in the
# cdk.json next to this script (modelRegion: the file, else cdk.json). They are passed to the
# build (CDK_CONTEXT_JSON below), so the models checked here are the models deployed even when
# the cdk.json that CodeBuild clones from GitHub differs.
if [[ "$DESTROY" == false ]]; then
  MODEL_SETTINGS=$(MODEL_IDS_ARG="$MODEL_IDS_ARG" CONFIG_PATH="$CONFIG_FILE" CDK_JSON="$(dirname "$0")/cdk.json" python3 -c '
import json, os, re, sys
arg, config, path = os.environ["MODEL_IDS_ARG"], os.environ["CONFIG_PATH"], os.environ["CDK_JSON"]
try:
    ctx = json.load(open(path)).get("context", {})
except (OSError, ValueError) as e:
    ctx = None
    cdk_error = e
# Read and checked above
file_ctx = json.load(open(config)) if config else {}
ids, source = None, "--model-ids"
if arg:
    ids = [i.strip() for i in arg.split(",") if i.strip()]
elif "modelIds" in file_ctx:
    ids, source = file_ctx["modelIds"], config
if ids is None:
    if ctx is None:
        sys.exit("Cannot read modelIds from %s (%s). Pass --model-ids." % (path, cdk_error))
    ids, source = ctx.get("modelIds"), path
if not isinstance(ids, list) or not ids or not all(isinstance(i, str) for i in ids):
    sys.exit("modelIds must be a non-empty list of model IDs (from %s)" % source)
ctx = ctx or {}
for i in ids:
    if not re.fullmatch(r"[A-Za-z0-9._:/-]+", i):
        sys.exit("Not a model ID: %s" % i)
print(file_ctx.get("modelRegion") or ctx.get("modelRegion") or "us-east-1")
print(",".join(ids))
') || exit 1
  MODEL_REGION=$(sed -n 1p <<< "$MODEL_SETTINGS")
  MODEL_IDS=$(sed -n 2p <<< "$MODEL_SETTINGS")
fi

#-----------------------------------------------------------------------------
# Derived values
#-----------------------------------------------------------------------------
if [[ -n "$TENANT" ]]; then
  SSM_PARAM_NAME="${SSM_PARAM_NAME:-/WhatsNew/URL/$TENANT}"
  CB_PROJECT_NAME="${PROJECT_PREFIX}-${TENANT}"
  STACK_NAME="WhatsNewSummaryNotifier-${TENANT}"
else
  SSM_PARAM_NAME="${SSM_PARAM_NAME:-/WhatsNew/URL}"
  CB_PROJECT_NAME="${PROJECT_PREFIX}"
  STACK_NAME="WhatsNewSummaryNotifierStack"
fi

case "$LANGUAGE" in
  english)  SUMMARIZER_NAME="AwsSolutionsArchitectEnglish" ;;
  *)        SUMMARIZER_NAME="AwsSolutionsArchitectJapanese" ;;
esac

CALLER_IDENTITY=$(aws sts get-caller-identity --query '[Account,Arn]' --output text)
read -r ACCOUNT_ID CALLER_ARN <<< "$CALLER_IDENTITY"

#-----------------------------------------------------------------------------
# Destroy mode
#-----------------------------------------------------------------------------
if [[ "$DESTROY" == true ]]; then
  echo "Destroying stack: $STACK_NAME"

  # Build override for destroy
  ENV_OVERRIDES=$(cat <<EOJSON
[
  {"name":"TENANT","value":"${TENANT}","type":"PLAINTEXT"},
  {"name":"DEPLOY_ACTION","value":"destroy","type":"PLAINTEXT"}
]
EOJSON
)

  BUILDSPEC_OVERRIDE=$(cat <<'EOBS'
version: 0.2
phases:
  install:
    runtime-versions:
      nodejs: 26
    commands:
      - npm ci
  build:
    commands:
      - |
        CDK_ARGS=""
        if [ -n "$TENANT" ]; then CDK_ARGS="-c tenant=$TENANT"; fi
        npx cdk destroy --force $CDK_ARGS
EOBS
)

  # --image-override: destroy does not update the project, so run it on the
  # same image as new projects even if the project was created with an older one.
  BUILD_ID=$(aws codebuild start-build \
    --project-name "$CB_PROJECT_NAME" \
    --environment-variables-override "$ENV_OVERRIDES" \
    --buildspec-override "$BUILDSPEC_OVERRIDE" \
    --image-override "$CODEBUILD_IMAGE" \
    --query 'build.id' --output text 2>/dev/null || echo "")

  if [[ -z "$BUILD_ID" ]]; then
    echo "CodeBuild project not found. Nothing to destroy."
    exit 0
  fi

  echo "Build started: $BUILD_ID"
  echo "Waiting for completion..."

  # The destroy build runs with the CodeBuild role, so the role and project
  # must stay until the build has finished.
  # A status read that fails counts as IN_PROGRESS, as in the deploy loop below.
  LAST_PHASE=""
  while true; do
    BUILD_STATE=$(aws codebuild batch-get-builds --ids "$BUILD_ID" \
      --query 'builds[0].[buildStatus,currentPhase]' --output text 2>/dev/null || echo "IN_PROGRESS")
    read -r STATUS PHASE <<< "$BUILD_STATE"
    if [[ "$STATUS" != "IN_PROGRESS" ]]; then
      break
    fi
    if [[ -n "${PHASE:-}" && "$PHASE" != "$LAST_PHASE" ]]; then
      echo "  Phase: $PHASE"
      LAST_PHASE="$PHASE"
    fi
    sleep 10
  done

  echo ""
  echo "============================================"
  echo " Destroy build finished: $STATUS"
  echo "============================================"

  if [[ "$STATUS" != "SUCCEEDED" ]]; then
    echo ""
    echo "Destroy failed. The CodeBuild project ($CB_PROJECT_NAME), IAM role"
    echo "(${CB_PROJECT_NAME}-role) and SSM parameter ($SSM_PARAM_NAME) were kept"
    echo "so that you can retry."
    echo "  Build logs: CloudWatch Logs group /aws/codebuild/${CB_PROJECT_NAME}, stream ${BUILD_ID#*:}"
    echo "Fix the cause shown in the logs, then run the same deploy.sh --destroy command again."
    exit 1
  fi
  echo ""

  # Cleanup CodeBuild project and role
  echo "Cleaning up CodeBuild project..."
  aws codebuild delete-project --name "$CB_PROJECT_NAME" 2>/dev/null || true
  aws iam delete-role-policy --role-name "${CB_PROJECT_NAME}-role" --policy-name deploy-policy 2>/dev/null || true
  aws iam delete-role --role-name "${CB_PROJECT_NAME}-role" 2>/dev/null || true

  echo "Cleanup SSM parameter..."
  aws ssm delete-parameter --name "$SSM_PARAM_NAME" 2>/dev/null || true

  echo "Done."
  exit 0
fi

#-----------------------------------------------------------------------------
# Build the CDK context for the build
#-----------------------------------------------------------------------------
# Every key of the --config file, then the options on top: the build passes this JSON as the
# last -c config=, so it wins over cdk.json and over any file at CONFIG_FILE in the source.
CDK_CONTEXT_JSON=$(CONFIG_PATH="$CONFIG_FILE" USE_FILE_NOTIFIERS="$USE_FILE_NOTIFIERS" TENANT="$TENANT" \
  DESTINATION="$DESTINATION" SUMMARIZER_NAME="$SUMMARIZER_NAME" SSM_PARAM_NAME="$SSM_PARAM_NAME" \
  ALARM_EMAIL="$ALARM_EMAIL" ALARM_TOPIC_ARN="$ALARM_TOPIC_ARN" NO_NEW_ENTRIES_DAYS="$NO_NEW_ENTRIES_DAYS" \
  MODEL_IDS="$MODEL_IDS" MODEL_REGION="$MODEL_REGION" python3 -c '
import json, os
e = os.environ
# Read and checked above
ctx = json.load(open(e["CONFIG_PATH"])) if e["CONFIG_PATH"] else {}
ctx.pop("config", None)
if e["USE_FILE_NOTIFIERS"] == "true":
    # All of them use one parameter (checked above); --ssm-param renames it
    for n in ctx["notifiers"].values():
        n["webhookUrlParameterName"] = e["SSM_PARAM_NAME"]
else:
    ctx["notifiers"] = {
        "AwsWhatsNew": {
            "destination": e["DESTINATION"],
            "summarizerName": e["SUMMARIZER_NAME"],
            "webhookUrlParameterName": e["SSM_PARAM_NAME"],
            "rssUrl": {"What'"'"'s new": "https://aws.amazon.com/about-aws/whats-new/recent/feed/"},
        }
    }
ctx["modelIds"] = e["MODEL_IDS"].split(",")
ctx["modelRegion"] = e["MODEL_REGION"]
if e["TENANT"]:
    ctx["tenant"] = e["TENANT"]
alarms = dict(ctx.get("alarms") or {})
# --alarm-email and --alarm-topic-arn replace where the file sends the alarms
if e["ALARM_EMAIL"] or e["ALARM_TOPIC_ARN"]:
    alarms.pop("email", None)
    alarms.pop("topicArn", None)
    if e["ALARM_EMAIL"]:
        alarms["email"] = e["ALARM_EMAIL"]
    else:
        alarms["topicArn"] = e["ALARM_TOPIC_ARN"]
if e["NO_NEW_ENTRIES_DAYS"]:
    alarms["noNewEntriesDays"] = int(e["NO_NEW_ENTRIES_DAYS"])
if alarms:
    ctx["alarms"] = alarms
else:
    ctx.pop("alarms", None)
print(json.dumps(ctx))
')

#-----------------------------------------------------------------------------
# Check the Bedrock models before anything is created
#-----------------------------------------------------------------------------
# Each model is called once with the deployer's credentials: a model sold through
# AWS Marketplace that is not enabled yet fails only when it is called, and the notify
# Lambda's role cannot enable it. GetFoundationModelAvailability is only a hint: it can
# report AVAILABLE for a model the account has not subscribed to, so only a call that
# succeeds counts as enabled. A model is enabled (an agreement with its public offer)
# only with --accept-model-terms or the "accept" answer.

# The models in modelIds and in each notifier's filter.modelIds (the topics check), once each
CHECK_IDS=()
while IFS= read -r id; do
  if [[ -n "$id" ]]; then CHECK_IDS+=("$id"); fi
done <<< "$(CDK_CONTEXT_JSON="$CDK_CONTEXT_JSON" python3 -c "
import json, os
ctx = json.loads(os.environ['CDK_CONTEXT_JSON'])
ids = list(ctx['modelIds'])
for n in ctx['notifiers'].values():
    f = n.get('filter')
    # A filter of the wrong shape is reported by the stack at synth
    if isinstance(f, dict) and isinstance(f.get('modelIds'), list):
        ids += [i for i in f['modelIds'] if isinstance(i, str)]
print('\n'.join(dict.fromkeys(ids)))
")"

# The foundation model ID behind a cross-Region inference profile ID
base_model_id() {
  case "$1" in
    global.*|us.*|us-gov.*|eu.*|apac.*|jp.*|au.*|ca.*) echo "${1#*.}" ;;
    *) echo "$1" ;;
  esac
}

aws_error_code() {
  sed -n 's/.*An error occurred (\([A-Za-z]*\)).*/\1/p' <<< "$1" | head -n 1
}

one_line() {
  tr '\n' ' ' <<< "$1" | sed 's/^ *//' | cut -c 1-300
}

# Sets MODEL_RESULT (ok, not-enabled, denied, error, unchecked) and MODEL_DETAIL.
# Throttling, 5xx and connection errors are retried; the others are final.
call_model() {
  local id="$1" attempt=1 out code
  while true; do
    if out=$(aws bedrock-runtime converse --region "$MODEL_REGION" --model-id "$id" \
        --messages '[{"role":"user","content":[{"text":"Reply with OK."}]}]' \
        --inference-config '{"maxTokens":16}' --query stopReason --output text 2>&1); then
      MODEL_RESULT="ok"; MODEL_DETAIL=""; return
    fi
    code=$(aws_error_code "$out")
    MODEL_DETAIL=$(one_line "$out")
    case "$code" in
      AccessDeniedException)
        if grep -qi marketplace <<< "$out"; then MODEL_RESULT="not-enabled"; else MODEL_RESULT="denied"; fi
        return ;;
      ThrottlingException|ServiceUnavailableException|InternalServerException|ModelNotReadyException)
        MODEL_RESULT="unchecked" ;;
      "")
        if grep -qiE 'could not connect|timed out|timeout|connection' <<< "$out"; then
          MODEL_RESULT="unchecked"
        else
          MODEL_RESULT="error"; return
        fi ;;
      *) MODEL_RESULT="error"; return ;;
    esac
    if (( attempt >= 4 )); then return; fi
    sleep $(( attempt * 5 ))
    attempt=$(( attempt + 1 ))
  done
}

# Sets MODEL_RESULT and MODEL_DETAIL for one model: the availability hint first, then a call
probe_model() {
  local id="$1" avail ag au en rg err
  avail=$(aws bedrock get-foundation-model-availability --region "$MODEL_REGION" \
    --model-id "$(base_model_id "$id")" \
    --query '[agreementAvailability.status,authorizationStatus,entitlementAvailability,regionAvailability,agreementAvailability.errorMessage]' \
    --output text 2>/dev/null || true)
  read -r ag au en rg err <<< "$avail"
  case "${ag:-}" in
    NOT_AVAILABLE) MODEL_RESULT="not-enabled"; MODEL_DETAIL="availability: NOT_AVAILABLE"; return ;;
    ERROR) MODEL_RESULT="denied"; MODEL_DETAIL="agreement error: ${err:-}"; return ;;
    PENDING) MODEL_RESULT="denied"; MODEL_DETAIL="agreement is being set up (PENDING); try again later"; return ;;
  esac
  if [[ "${au:-}" == NOT_AUTHORIZED || "${en:-}" == NOT_AVAILABLE || "${rg:-}" == NOT_AVAILABLE ]]; then
    MODEL_RESULT="denied"
    MODEL_DETAIL="not available to this account or Region (authorization $au, entitlement $en, Region $rg)"
    return
  fi
  call_model "$id"
}

result_label() {
  case "$1" in
    ok)          echo "enabled" ;;
    not-enabled) echo "not enabled yet" ;;
    denied)      echo "cannot be used: $2" ;;
    error)       echo "error: $2" ;;
    *)           echo "could not check: $2" ;;
  esac
}

# Writes the request for an administrator and prints its path
write_access_request() {
  local file i base
  file="model-access-request-${ACCOUNT_ID}-$(date -u +%Y%m%d).md"
  {
    echo "# Request to enable Amazon Bedrock models (Whats New Summary Notifier)"
    echo ""
    echo "Account: ${ACCOUNT_ID}    Model Region: ${MODEL_REGION}"
    echo "Requested by: ${CALLER_ARN}"
    echo "Created: $(date -u '+%Y-%m-%d %H:%M UTC')"
    echo ""
    echo "| Model ID (as configured) | Base model ID | Status |"
    echo "|---|---|---|"
    for i in "${!CHECK_IDS[@]}"; do
      [[ "${RESULTS[$i]}" == ok ]] && continue
      echo "| ${CHECK_IDS[$i]} | $(base_model_id "${CHECK_IDS[$i]}") | $(result_label "${RESULTS[$i]}" "${DETAILS[$i]}" | tr '|' '/') |"
    done
    echo ""
    echo "License terms: https://aws.amazon.com/legal/bedrock/third-party-models/"
    echo "Pricing: usage-based (https://aws.amazon.com/bedrock/pricing/). The subscription itself has no fee."
    echo "Marketplace product IDs: see the model cards (https://docs.aws.amazon.com/bedrock/latest/userguide/model-cards.html)."
    echo ""
    echo "## What we ask (one of these)"
    echo ""
    echo "A. Enable the models with your own credentials in this account and Region:"
    echo "   open each model in the Amazon Bedrock console playground and send one message, or run"
    echo ""
    echo '```bash'
    for i in "${!CHECK_IDS[@]}"; do
      [[ "${RESULTS[$i]}" == ok ]] && continue
      base=$(base_model_id "${CHECK_IDS[$i]}")
      echo "TOKEN=\$(aws bedrock list-foundation-model-agreement-offers --region ${MODEL_REGION} \\"
      echo "  --model-id ${base} --offer-type ALL --query 'offers[0].offerToken' --output text)"
      echo "aws bedrock create-foundation-model-agreement --region ${MODEL_REGION} --model-id ${base} --offer-token \"\$TOKEN\""
      echo "aws bedrock-runtime converse --region ${MODEL_REGION} --model-id ${CHECK_IDS[$i]} \\"
      echo "  --messages '[{\"role\":\"user\",\"content\":[{\"text\":\"Reply with OK.\"}]}]'"
    done
    echo '```'
    echo ""
    echo "B. Give the requester's role permission to subscribe through Amazon Bedrock"
    echo "   (\"For administrators\" in DEPLOY.md), and add the role to the exception of any"
    echo "   service control policy that denies aws-marketplace:Subscribe."
    echo "C. Subscribe from the management account and share the subscription with this account"
    echo "   through AWS License Manager (https://docs.aws.amazon.com/bedrock/latest/userguide/managed-entitlements.html)."
    echo ""
    echo "## After the models are enabled (requester)"
    echo ""
    echo "Run \`bash deploy.sh --check-models-only\` with the same options. When every model is"
    echo "enabled, run the same command without --check-models-only to deploy."
  } > "$file"
  echo "$file"
}

print_denied() {
  local i
  for i in "${!CHECK_IDS[@]}"; do
    if [[ "${RESULTS[$i]}" == denied ]]; then echo "  ${CHECK_IDS[$i]}: ${DETAILS[$i]}"; fi
  done
}

stop_for_request() {
  local file
  file=$(write_access_request)
  echo ""
  echo "Wrote $file. Give it to your administrator; after the models are enabled, run"
  echo "bash deploy.sh --check-models-only with the same options. Nothing was created."
  exit "$1"
}

if [[ "$SKIP_MODEL_CHECK" == true ]]; then
  echo ""
  echo "Skipping the Bedrock model check (--skip-model-check)."
else
  echo ""
  echo "Checking Bedrock model access in $MODEL_REGION (account $ACCOUNT_ID)..."
  echo "  Each model is called once with a short request, billed at the model's normal rate."
  RESULTS=(); DETAILS=()
  for i in "${!CHECK_IDS[@]}"; do
    probe_model "${CHECK_IDS[$i]}"
    RESULTS[i]="$MODEL_RESULT"; DETAILS[i]="$MODEL_DETAIL"
    printf '  %-42s %s\n' "${CHECK_IDS[$i]}" "$(result_label "$MODEL_RESULT" "$MODEL_DETAIL")"
  done

  results=" ${RESULTS[*]} "
  if [[ "$results" == *" error "* || "$results" == *" unchecked "* ]]; then
    echo ""
    echo "Could not check every model. Fix the model IDs (--model-ids, or modelIds in the --config file or cdk.json)"
    echo "or try again later; --skip-model-check deploys without the check. Nothing was created."
    exit 1
  fi
  if [[ "$results" == *" denied "* ]]; then
    echo ""
    echo "Your credentials cannot use every model, and enabling the others would not be enough."
    stop_for_request 4
  fi

  if [[ "$results" == *" not-enabled "* ]]; then
    if [[ "$CHECK_MODELS_ONLY" == true ]]; then
      echo ""
      echo "Some models are not enabled yet. Run deploy.sh without --check-models-only and accept"
      echo "their terms, or ask your administrator."
      stop_for_request 3
    fi

    # The model access commands need AWS CLI 2.27.42 or later
    CLI_VERSION=$(aws --version 2>&1 | sed -n 's|^aws-cli/\([0-9.]*\).*|\1|p')
    if ! printf '%s\n%s\n' "2.27.42" "${CLI_VERSION:-0}" | sort -V -C; then
      echo ""
      echo "AWS CLI ${CLI_VERSION:-(unknown)} is older than 2.27.42, which enabling the models needs."
      echo "Update it: https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html"
      exit 5
    fi

    # One public offer per model. Several offers mean a private offer, which an
    # administrator accepts: the public one would be billed at the public price.
    TOKENS=(); TERMS=()
    for i in "${!CHECK_IDS[@]}"; do
      [[ "${RESULTS[$i]}" == not-enabled ]] || continue
      if ! OFFERS=$(aws bedrock list-foundation-model-agreement-offers --region "$MODEL_REGION" \
          --model-id "$(base_model_id "${CHECK_IDS[$i]}")" --offer-type ALL \
          --query '[length(offers), offers[0].offerToken, offers[0].termDetails.legalTerm.url]' \
          --output text 2>&1); then
        RESULTS[i]="denied"; DETAILS[i]="cannot read its offers: $(one_line "$OFFERS")"
        continue
      fi
      read -r OFFER_COUNT "TOKENS[i]" "TERMS[i]" <<< "$OFFERS"
      if [[ "$OFFER_COUNT" != 1 ]]; then
        RESULTS[i]="denied"; DETAILS[i]="$OFFER_COUNT offers (a private offer may exist)"
      fi
    done
    if [[ " ${RESULTS[*]} " == *" denied "* ]]; then
      echo ""
      echo "Some models cannot be enabled here:"
      print_denied
      stop_for_request 4
    fi

    COUNT=0
    echo ""
    echo "These models are sold through AWS Marketplace. Enabling one subscribes this AWS"
    echo "account to it and accepts the model's license terms (EULA). You pay only for what"
    echo "you use (https://aws.amazon.com/bedrock/pricing/); the subscription has no fee."
    for i in "${!CHECK_IDS[@]}"; do
      [[ "${RESULTS[$i]}" == not-enabled ]] || continue
      COUNT=$(( COUNT + 1 ))
      echo "  ${CHECK_IDS[$i]}"
      if [[ -n "${TERMS[$i]:-}" && "${TERMS[$i]}" != None ]]; then
        echo "    License: ${TERMS[$i]} (valid for a few hours)"
      fi
    done
    echo "  All third-party model licenses: https://aws.amazon.com/legal/bedrock/third-party-models/"
    echo ""
    if [[ "$ACCEPT_MODEL_TERMS" == true ]]; then
      echo "Accepting the terms (--accept-model-terms)."
    elif [[ "$NON_INTERACTIVE" == true ]]; then
      echo "Not enabled: pass --accept-model-terms to accept these terms, or ask your administrator."
      stop_for_request 3
    else
      echo "Accept only if you may agree to these terms for your organization."
      read -rp "Type \"accept\" to enable $COUNT model(s), or press Enter to stop: " ANSWER || ANSWER=""
      if [[ "$ANSWER" != accept ]]; then
        echo "Not enabled."
        stop_for_request 3
      fi
    fi

    for i in "${!CHECK_IDS[@]}"; do
      [[ "${RESULTS[$i]}" == not-enabled ]] || continue
      printf '  Enabling %s ... ' "${CHECK_IDS[$i]}"
      if ! OUT=$(aws bedrock create-foundation-model-agreement --region "$MODEL_REGION" \
          --model-id "$(base_model_id "${CHECK_IDS[$i]}")" --offer-token "${TOKENS[$i]}" 2>&1); then
        RESULTS[i]="denied"; DETAILS[i]="cannot enable it: $(one_line "$OUT")"
        echo "failed"
        continue
      fi
      # The agreement is set up in the background, and calls can be denied for about 2 minutes
      for attempt in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18; do
        call_model "${CHECK_IDS[$i]}"
        [[ "$MODEL_RESULT" == not-enabled && "$attempt" -lt 18 ]] || break
        sleep 10
      done
      if [[ "$MODEL_RESULT" == ok ]]; then
        RESULTS[i]="ok"; echo "enabled (the call succeeded)"
      else
        RESULTS[i]="denied"; DETAILS[i]="enabled, but the call still fails: $MODEL_DETAIL"; echo "failed"
      fi
    done
    echo "Accepted by $CALLER_ARN at $(date -u +%Y-%m-%dT%H:%M:%SZ)"
    if [[ " ${RESULTS[*]} " == *" denied "* ]]; then
      print_denied
      stop_for_request 4
    fi
    echo "During the first 15 minutes a model can answer even when its subscription fails later."
    echo "To confirm, run bash deploy.sh --check-models-only with the same options after 15 minutes."
  fi

  if [[ "$CHECK_MODELS_ONLY" == true ]]; then
    echo ""
    echo "Every model can be called."
    exit 0
  fi
fi

#-----------------------------------------------------------------------------
# Store Webhook URL in SSM Parameter Store
#-----------------------------------------------------------------------------
echo ""
echo "Storing Webhook URL in SSM Parameter Store ($SSM_PARAM_NAME)..."
aws ssm put-parameter \
  --name "$SSM_PARAM_NAME" \
  --type "SecureString" \
  --value "$WEBHOOK_URL" \
  --overwrite > /dev/null

#-----------------------------------------------------------------------------
# Create CodeBuild service role
#-----------------------------------------------------------------------------
ROLE_NAME="${CB_PROJECT_NAME}-role"
echo "Creating CodeBuild service role ($ROLE_NAME)..."

TRUST_POLICY=$(cat <<EOJSON
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Principal": {"Service": "codebuild.amazonaws.com"},
    "Action": "sts:AssumeRole"
  }]
}
EOJSON
)

ROLE_ARN=$(aws iam create-role \
  --role-name "$ROLE_NAME" \
  --assume-role-policy-document "$TRUST_POLICY" \
  --query 'Role.Arn' --output text 2>/dev/null || \
  aws iam get-role --role-name "$ROLE_NAME" --query 'Role.Arn' --output text)

# The second statement lets `cdk bootstrap` (run in buildspec.yml) create,
# update and roll back the CDKToolkit version parameter
# (/cdk-bootstrap/<qualifier>/version). CloudFormation manages that parameter
# with the caller's permissions, so without it bootstrap fails in a Region that
# has no CDKToolkit stack yet.
# shortcut: the ARN assumes the aws partition; derive it from the caller ARN
# if this script needs to run in aws-cn or aws-us-gov.
DEPLOY_POLICY=$(cat <<EOJSON
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": [
        "logs:CreateLogGroup","logs:CreateLogStream","logs:PutLogEvents",
        "s3:*",
        "cloudformation:*",
        "iam:*",
        "lambda:*",
        "dynamodb:*",
        "events:*",
        "ssm:GetParameter*","ssm:DescribeParameters",
        "bedrock:*",
        "sts:AssumeRole",
        "ecr:*"
      ],
      "Resource": "*"
    },
    {
      "Effect": "Allow",
      "Action": [
        "ssm:PutParameter","ssm:GetParameters","ssm:DeleteParameter",
        "ssm:AddTagsToResource","ssm:RemoveTagsFromResource"
      ],
      "Resource": "arn:aws:ssm:*:${ACCOUNT_ID}:parameter/cdk-bootstrap/*"
    }
  ]
}
EOJSON
)

aws iam put-role-policy \
  --role-name "$ROLE_NAME" \
  --policy-name "deploy-policy" \
  --policy-document "$DEPLOY_POLICY"

echo "Waiting for IAM role propagation..."
sleep 10

#-----------------------------------------------------------------------------
# Create/Update CodeBuild project
#-----------------------------------------------------------------------------
echo "Creating CodeBuild project ($CB_PROJECT_NAME)..."

aws codebuild create-project \
  --name "$CB_PROJECT_NAME" \
  --source "{\"type\":\"GITHUB\",\"location\":\"$REPO_URL\",\"buildspec\":\"buildspec.yml\"}" \
  --artifacts '{"type":"NO_ARTIFACTS"}' \
  --environment "{\"type\":\"LINUX_CONTAINER\",\"image\":\"$CODEBUILD_IMAGE\",\"computeType\":\"BUILD_GENERAL1_MEDIUM\",\"privilegedMode\":true}" \
  --service-role "$ROLE_ARN" \
  --timeout-in-minutes 30 > /dev/null 2>&1 || \
aws codebuild update-project \
  --name "$CB_PROJECT_NAME" \
  --source "{\"type\":\"GITHUB\",\"location\":\"$REPO_URL\",\"buildspec\":\"buildspec.yml\"}" \
  --environment "{\"type\":\"LINUX_CONTAINER\",\"image\":\"$CODEBUILD_IMAGE\",\"computeType\":\"BUILD_GENERAL1_MEDIUM\",\"privilegedMode\":true}" \
  --service-role "$ROLE_ARN" > /dev/null

ENV_OVERRIDES=$(TENANT="$TENANT" CONFIG_FILE="$CONFIG_FILE" CDK_CONTEXT_JSON="$CDK_CONTEXT_JSON" python3 -c '
import json, os
print(json.dumps([{"name": k, "value": os.environ[k], "type": "PLAINTEXT"} for k in ("TENANT", "CONFIG_FILE", "CDK_CONTEXT_JSON")]))
')

#-----------------------------------------------------------------------------
# Start build
#-----------------------------------------------------------------------------
echo ""
echo "Starting CodeBuild deployment..."
echo "  Stack:       $STACK_NAME"
if [[ "$USE_FILE_NOTIFIERS" == true ]]; then
  echo "  Notifiers:   from $CONFIG_FILE"
else
  echo "  Destination: $DESTINATION"
  echo "  Language:    $LANGUAGE"
fi
if [[ -n "$CONFIG_FILE" ]]; then
  echo "  Config:      $CONFIG_FILE"
fi
echo "  SSM Param:   $SSM_PARAM_NAME"
echo "  Alarms:      $(CDK_CONTEXT_JSON="$CDK_CONTEXT_JSON" python3 -c '
import json, os
a = json.loads(os.environ["CDK_CONTEXT_JSON"]).get("alarms") or {}
print(a.get("email") or a.get("topicArn") or "(no notifications)")
')"
echo ""

BUILD_ID=$(aws codebuild start-build \
  --project-name "$CB_PROJECT_NAME" \
  --environment-variables-override "$ENV_OVERRIDES" \
  --query 'build.id' --output text)

echo "Build started: $BUILD_ID"
echo ""

#-----------------------------------------------------------------------------
# Tail build logs
#-----------------------------------------------------------------------------
LOG_GROUP="/aws/codebuild/${CB_PROJECT_NAME}"
# Extract build number from build ID (project:build-id)
BUILD_NUM="${BUILD_ID#*:}"

echo "Waiting for logs to become available..."
sleep 15

# Poll build status and stream logs
NEXT_TOKEN=""
while true; do
  STATUS=$(aws codebuild batch-get-builds --ids "$BUILD_ID" \
    --query 'builds[0].buildStatus' --output text 2>/dev/null || echo "IN_PROGRESS")

  # Try to get logs
  if [[ -z "$NEXT_TOKEN" ]]; then
    LOG_OUTPUT=$(aws logs get-log-events \
      --log-group-name "$LOG_GROUP" \
      --log-stream-name "$BUILD_NUM" \
      --start-from-head \
      --output json 2>/dev/null || echo '{"events":[],"nextForwardToken":""}')
  else
    LOG_OUTPUT=$(aws logs get-log-events \
      --log-group-name "$LOG_GROUP" \
      --log-stream-name "$BUILD_NUM" \
      --next-token "$NEXT_TOKEN" \
      --output json 2>/dev/null || echo '{"events":[],"nextForwardToken":""}')
  fi

  # Print new log lines
  echo "$LOG_OUTPUT" | python3 -c "
import sys, json
data = json.load(sys.stdin)
for e in data.get('events', []):
    print(e.get('message', ''), end='')
" 2>/dev/null || true

  NEW_TOKEN=$(echo "$LOG_OUTPUT" | python3 -c "import sys,json; print(json.load(sys.stdin).get('nextForwardToken',''))" 2>/dev/null || echo "")
  if [[ -n "$NEW_TOKEN" ]]; then
    NEXT_TOKEN="$NEW_TOKEN"
  fi

  if [[ "$STATUS" != "IN_PROGRESS" ]]; then
    echo ""
    echo "============================================"
    echo " Build finished: $STATUS"
    echo "============================================"
    if [[ "$STATUS" == "SUCCEEDED" ]]; then
      echo ""
      echo "Deployment successful!"
      echo "Stack: $STACK_NAME"
    else
      echo ""
      echo "Deployment failed. Check the logs above for details."
      exit 1
    fi
    break
  fi

  sleep 5
done
