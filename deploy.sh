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

# Defined before the argument loop below: -h calls it there.
usage() {
  cat <<'EOF'
Usage: bash deploy.sh [OPTIONS]

Options:
  --tenant NAME         Tenant name for multi-tenant deployment (optional)
  --destination TYPE    Notification destination: slack, teams or googlechat
                        (Google Chat is a preview; default: slack)
  --language LANG       Summary language: japanese or english (default: japanese)
  --webhook-url URL     Webhook URL for notifications
  --ssm-param NAME      SSM Parameter Store name (default: auto-generated)
  --config FILE         Tenant config JSON file (e.g., tenants/test.json)
  --alarm-email ADDR    Email the stack's alarms (ALARM and OK) to this address;
                        confirm the subscription email SNS sends after the deploy
  --alarm-topic-arn ARN Send the stack's alarms to this existing SNS topic instead
  --no-new-entries-days N
                        Also alarm when no new article arrives for N days (1-7)
                        Pass the same alarm options on every update: a deploy
                        without them removes the alarm notifications
  --destroy             Destroy the stack instead of deploying
  --non-interactive     Skip interactive prompts
  -h, --help            Show this help
EOF
}

#-----------------------------------------------------------------------------
# Parse CLI arguments
#-----------------------------------------------------------------------------
while [[ $# -gt 0 ]]; do
  case $1 in
    --tenant)         TENANT="$2"; shift 2 ;;
    --destination)    DESTINATION="$2"; shift 2 ;;
    --language)       LANGUAGE="$2"; shift 2 ;;
    --webhook-url)    WEBHOOK_URL="$2"; shift 2 ;;
    --ssm-param)      SSM_PARAM_NAME="$2"; shift 2 ;;
    --config)         CONFIG_FILE="$2"; shift 2 ;;
    --alarm-email)    ALARM_EMAIL="$2"; shift 2 ;;
    --alarm-topic-arn) ALARM_TOPIC_ARN="$2"; shift 2 ;;
    --no-new-entries-days) NO_NEW_ENTRIES_DAYS="$2"; shift 2 ;;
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

if [[ -n "$CONFIG_FILE" && -f "$CONFIG_FILE" ]]; then
  echo "Loading config from: $CONFIG_FILE"
  TENANT="${TENANT:-$(python3 -c "import json; d=json.load(open('$CONFIG_FILE')); print(d.get('tenant',''))")}"
fi

if [[ "$NON_INTERACTIVE" == false && "$DESTROY" == false ]]; then
  echo "============================================"
  echo " Whats New Summary Notifier - Deploy Setup"
  echo "============================================"
  echo ""

  ask "Tenant name (leave empty for default)" "" TENANT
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

ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)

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

#-----------------------------------------------------------------------------
# Build CDK context override JSON
#-----------------------------------------------------------------------------
NOTIFIERS_JSON=$(cat <<EOJSON
{
  "AwsWhatsNew": {
    "destination": "$DESTINATION",
    "summarizerName": "$SUMMARIZER_NAME",
    "webhookUrlParameterName": "$SSM_PARAM_NAME",
    "rssUrl": {"What's new": "https://aws.amazon.com/about-aws/whats-new/recent/feed/"}
  }
}
EOJSON
)

CDK_CONTEXT_JSON=$(ALARM_EMAIL="$ALARM_EMAIL" ALARM_TOPIC_ARN="$ALARM_TOPIC_ARN" NO_NEW_ENTRIES_DAYS="$NO_NEW_ENTRIES_DAYS" python3 -c "
import json, os
ctx = {
    'notifiers': json.loads('''$NOTIFIERS_JSON''')
}
alarms = {k: v for k, v in (('email', os.environ['ALARM_EMAIL']), ('topicArn', os.environ['ALARM_TOPIC_ARN'])) if v}
if os.environ['NO_NEW_ENTRIES_DAYS']:
    alarms['noNewEntriesDays'] = int(os.environ['NO_NEW_ENTRIES_DAYS'])
if alarms:
    ctx['alarms'] = alarms
print(json.dumps(ctx))
")

ENV_OVERRIDES=$(cat <<EOJSON
[
  {"name":"TENANT","value":"${TENANT}","type":"PLAINTEXT"},
  {"name":"CONFIG_FILE","value":"${CONFIG_FILE}","type":"PLAINTEXT"},
  {"name":"CDK_CONTEXT_JSON","value":$(python3 -c "import json; print(json.dumps('''$CDK_CONTEXT_JSON'''))"),"type":"PLAINTEXT"}
]
EOJSON
)

#-----------------------------------------------------------------------------
# Start build
#-----------------------------------------------------------------------------
echo ""
echo "Starting CodeBuild deployment..."
echo "  Stack:       $STACK_NAME"
echo "  Destination: $DESTINATION"
echo "  Language:    $LANGUAGE"
echo "  SSM Param:   $SSM_PARAM_NAME"
echo "  Alarms:      ${ALARM_EMAIL:-${ALARM_TOPIC_ARN:-(no notifications)}}"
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
