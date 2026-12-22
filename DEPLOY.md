# Deployment Guide

## Quick Deploy (Recommended)

Deploy using [AWS CloudShell](https://console.aws.amazon.com/cloudshell/home) — no local tools required.

### 1. Create Webhook URL

#### For Slack
Refer to [Slack Workflow documentation](https://slack.com/help/articles/17542172840595-Build-a-workflow--Create-a-workflow-in-Slack). Create a workflow with 5 text variables: `rss_time`, `rss_link`, `rss_title`, `summary`, `detail`.

#### For Microsoft Teams
Microsoft retired Office 365 connectors in Teams, including the connector-based Incoming Webhook, in May 2026. Create the webhook with the Workflows app instead ([Create an Incoming Webhook](https://learn.microsoft.com/en-us/microsoftteams/platform/webhooks-and-connectors/how-to/add-incoming-webhook), [Send messages in Teams using incoming webhooks](https://support.microsoft.com/en-us/office/send-messages-in-teams-using-incoming-webhooks-323660ec-12ca-40b1-a1d3-a3df47e808c4)):

1. In Teams, go to the channel, select **More options (...)** next to it, and select **Workflows**.
2. Select the **Send webhook alerts to a channel** template. The notifier sends no sign-in token, so the templates "from specific people" and "from people in an org" do not work with it.
3. Choose the team and channel, select **Save**, and copy the webhook URL shown on the workflow's details page.

Posts appear under the Workflows bot. Anyone who has the URL can post to the channel, so keep it secret. The workflow belongs to the person who created it; add a co-owner so that it keeps working if that person leaves.

If you deployed with a connector URL before, it no longer works. Create a workflow as above and put its URL in the same SSM parameter (`/WhatsNew/URL`, or `/WhatsNew/URL/<tenant>`), for example by editing the parameter in Systems Manager Parameter Store or by running `bash deploy.sh` again. The notify Lambda reads the parameter for every article, so it uses the new URL without a redeploy.

#### For Google Chat (preview)
Google Chat support is a preview and has not been tested against a real Google Chat space yet. Refer to [Google Chat incoming webhooks](https://developers.google.com/workspace/chat/quickstart/webhooks): register a webhook in the space (Apps & integrations > Add webhooks) and copy its URL. Your Google Workspace organization must allow incoming webhooks. Keep the URL secret; it contains a token.

### 2. Enable the Bedrock models

The default models (`modelIds` in `cdk.json`) are sold through AWS Marketplace. The first call to such a model in an AWS account subscribes the account to it, and the caller needs the `aws-marketplace:Subscribe`, `aws-marketplace:Unsubscribe` and `aws-marketplace:ViewSubscriptions` permissions. The account also needs a valid payment method for AWS Marketplace purchases. The notify Lambda's role does not have these permissions, so when a model is not enabled yet, its calls fail with `AccessDeniedException` (a few calls can succeed during the first 15 minutes, while the subscription is being set up). The notify Lambda then summarizes with the next model in `modelIds`; when no model in the list can be called, the articles are not posted. Calling a model for the first time also accepts its license terms ([Serverless Third-Party Model License Agreements](https://aws.amazon.com/legal/bedrock/third-party-models/)). You pay only for what you use. See [Request access to models](https://docs.aws.amazon.com/bedrock/latest/userguide/model-access.html) for details.

`deploy.sh` and the Management Console check every model before a deploy and can enable it for you (see [deploy.sh checks the models first](#deploysh-checks-the-models-first) and [Model access](CONSOLE.md#model-access)). Before you deploy with `cdk deploy`, which does not check them, enable each model once with a user or role that has those permissions (for example, one with the `AmazonBedrockFullAccess` policy), in the Region set in `modelRegion` (default `us-east-1`), in one of these ways.

- In the Amazon Bedrock console, choose **Model catalog**, choose the model, open it in the playground and send one message.
- Or run these AWS CLI commands (version 2.27.42 or later). The list is the default `modelIds`; change it if you changed `modelIds`.

  ```bash
  for MODEL in anthropic.claude-sonnet-5-6 anthropic.claude-sonnet-5-5 anthropic.claude-haiku-5-5; do
    TOKEN=$(aws bedrock list-foundation-model-agreement-offers --region us-east-1 \
      --model-id "$MODEL" --query 'offers[0].offerToken' --output text)
    aws bedrock create-foundation-model-agreement --region us-east-1 \
      --model-id "$MODEL" --offer-token "$TOKEN"
  done
  for MODEL in global.anthropic.claude-sonnet-5-6 global.anthropic.claude-sonnet-5-5 global.anthropic.claude-haiku-5-5; do
    aws bedrock-runtime converse --region us-east-1 --model-id "$MODEL" \
      --messages '[{"role":"user","content":[{"text":"Reply with OK."}]}]' \
      --inference-config '{"maxTokens":16}' --query stopReason --output text
  done
  ```

  The second loop calls each model once (a short request, billed at the model's normal rate). A model is enabled when its call succeeds. If a call fails with `AccessDeniedException`, wait two minutes and run the second loop again. Do not wait for `get-foundation-model-availability` to report `AVAILABLE` instead: it can report `AVAILABLE` for a model that the account has not enabled. A call can also succeed during the first 15 minutes even when the subscription fails later, so run the second loop again 15 minutes later to be sure. These commands accept the public offer. If your organization has a private offer for a model, ask your administrator instead (see [For administrators](#for-administrators)).

In the agreement commands, use the model ID without the `global.` or `us.` prefix; call the model with the ID in `modelIds`. Enable every model in `modelIds`, not only the first one. When a call fails, for example with throttling or `AccessDeniedException`, the notify Lambda moves on to the next model, so one model that is not enabled does not stop the summaries while another works. It still adds one failed call to every article that reaches that model, and the summaries come from a model later in the list than you chose, so check the models before you deploy (`deploy.sh` and the Management Console do it for you) instead of relying on the fallback. Also enable the models in each notifier's `filter.modelIds` (`deploy.sh` and the Management Console check them too): when they cannot be called, the `topics` check fails and every article is posted. Anthropic models earlier than Claude Opus 4.7 (for example, Claude Haiku 4.5) also need the first-time use form, submitted once from the model catalog. After a model is enabled, the notify Lambda can call it without Marketplace permissions.

#### deploy.sh checks the models first

`deploy.sh` checks every model it deploys (`--model-ids`, else `modelIds` in the `--config` file, else `modelIds` in `cdk.json`, and each notifier's `filter.modelIds`) before it creates anything, by calling each model once with your credentials (a short request, billed at the model's normal rate). It passes the checked list to the build, so the deployed models are the checked ones. If a model has never been called in the account and your credentials may subscribe, this first call enables it and accepts its license terms, as a first call from the Amazon Bedrock console does; `--skip-model-check` skips the check.

When a model is not enabled yet, `deploy.sh` shows the license terms and asks you to type `accept`; in non-interactive mode it enables the models only with `--accept-model-terms` and otherwise stops with exit code 3. It enables a model with its public offer and calls it again to confirm. When your credentials cannot subscribe, or a model has more than one offer (a private offer), it stops with exit code 4 and writes `model-access-request-<account>-<date>.md` for your administrator. After the administrator has enabled the models, run `bash deploy.sh --check-models-only` with the same options, then deploy. A call can succeed during the first 15 minutes even when the subscription fails later, so after a model is enabled, run `--check-models-only` again 15 minutes later to be sure. Enabling a model needs AWS CLI 2.27.42 or later (exit code 5 otherwise).

#### For administrators

If your organization allows only administrators to subscribe to Marketplace products (for example, with a service control policy), the administrator does one of the following in the account and Region where the notifier runs.

- Enable the models yourself as above.
- Give the deployer's role the `AmazonBedrockFullAccess` policy, or a policy like this one for the CLI steps above. Its first statement is the same as in `AmazonBedrockFullAccess`: the role can subscribe to models sold through AWS Marketplace only through Amazon Bedrock. If a service control policy denies `aws-marketplace:Subscribe`, add the same role to its exception.

  ```json
  {
    "Version": "2012-10-17",
    "Statement": [
      {
        "Effect": "Allow",
        "Action": [
          "aws-marketplace:Subscribe",
          "aws-marketplace:ViewSubscriptions",
          "aws-marketplace:Unsubscribe"
        ],
        "Resource": "*",
        "Condition": { "StringEquals": { "aws:CalledViaLast": "bedrock.amazonaws.com" } }
      },
      {
        "Effect": "Allow",
        "Action": [
          "bedrock:GetFoundationModelAvailability",
          "bedrock:ListFoundationModelAgreementOffers",
          "bedrock:CreateFoundationModelAgreement"
        ],
        "Resource": "*"
      }
    ]
  }
  ```

- Subscribe from the management account and share the subscription through AWS License Manager with the organization, an organizational unit or the account ([Manage model subscriptions across your organization](https://docs.aws.amazon.com/bedrock/latest/userguide/managed-entitlements.html)). A grant to a single account must be accepted and activated in that account before it can call the model.

Subscriptions are per account: enable the models in every account where you deploy the notifier.

### 3. Deploy

Open [CloudShell](https://console.aws.amazon.com/cloudshell/home) and run:

```bash
git clone https://github.com/aws-samples/whats-new-summary-notifier.git
cd whats-new-summary-notifier
bash deploy.sh
```

The interactive wizard will ask for notification destination, language, and Webhook URL. Deployment runs via AWS CodeBuild (Docker and Node.js are handled automatically).

If you deployed before the stack created its own log groups, an update moves the Lambda logs to two new log groups whose names start with the stack name (see [Lambda logs](#lambda-logs)). The old `/aws/lambda/...` log groups stay and get no new events; their events expire after 14 days. Metric filters, subscription filters, and saved Logs Insights queries on the old log groups stop matching new logs, so point them at the new log groups.

#### Non-Interactive Mode

```bash
bash deploy.sh --non-interactive \
  --webhook-url "https://hooks.slack.com/..." \
  --destination slack \
  --language japanese
  # optional: --alarm-email ops@example.com  (see "Alarm notifications")
  # optional: --accept-model-terms  (see "deploy.sh checks the models first")
```

## Multi-Tenant Deployment

Use `--tenant` to deploy fully isolated stacks. Useful for testing without affecting production.

```bash
bash deploy.sh --tenant test \
  --webhook-url "https://hooks.slack.com/..." \
  --destination slack \
  --language japanese \
  --non-interactive
```

### Using Config Files

Create a tenant-specific config file under `tenants/`:

```bash
cp tenants/test.example.json tenants/myteam.json
```

```json
{
  "tenant": "myteam",
  "notifiers": {
    "AwsWhatsNew": {
      "destination": "slack",
      "summarizerName": "AwsSolutionsArchitectJapanese",
      "webhookUrlParameterName": "/WhatsNew/URL/myteam",
      "rssUrl": { "What's new": "https://aws.amazon.com/about-aws/whats-new/recent/feed/" }
    }
  }
}
```

Deploy with the config file:

```bash
bash deploy.sh --config tenants/myteam.json --webhook-url "https://..."
```

`deploy.sh` reads the file on your machine and sends every key in it to the build, so the file does not need to be in the repository that CodeBuild clones. Options win over the file, and the file wins over `cdk.json`:

- `--tenant` wins over `tenant`, and `--model-ids` over `modelIds` (without either, `modelIds` in `cdk.json` is used). `deploy.sh` checks the models it deploys, in the file's `modelRegion` when the file sets one.
- The file's `notifiers` are deployed as they are, and the webhook URL is stored in the SSM parameter they name in `webhookUrlParameterName` (`--ssm-param` renames it). Every notifier in the file must use the same parameter, because `deploy.sh` stores one webhook URL; for several webhooks, use `cdk deploy -c config=...`. `--destination` or `--language` replaces the file's notifiers with one notifier built from the options, as without a file, and the interactive wizard asks for them only when the file has no `notifiers`.
- `--alarm-email` and `--alarm-topic-arn` replace where the file's `alarms` send the notifications, and `--no-new-entries-days` replaces its `noNewEntriesDays`; the other alarm settings of the file stay.
- The other keys, such as `summarizers` and `lambdaLogFormat`, are deployed from the file.

When the file is missing or cannot be read as JSON, is not a JSON object, or has `modelIds`, `notifiers`, `alarms`, `summarizers` or `modelRegion` of the wrong shape, `deploy.sh` stops with exit code 1 before it calls AWS.

Or directly with CDK:

```bash
cdk deploy -c config=tenants/myteam.json
```

**Priority order** (highest first): `deploy.sh` options, then config file values, then `cdk.json` defaults. A key in the config file replaces the whole key in `cdk.json` (for example, `summarizers` in the file replaces every summarizer of `cdk.json`). Only tenant-specific differences need to be in the config file.

| Resource | Production | Test (`--tenant test`) |
|---|---|---|
| Stack Name | `WhatsNewSummaryNotifierStack` | `WhatsNewSummaryNotifier-test` |
| DynamoDB Table | Separate | Separate |
| Lambda Functions | Separate | Separate |
| EventBridge Rules | Separate | Separate |
| SSM Parameter | `/WhatsNew/URL` | `/WhatsNew/URL/test` |

## Deploy via Management Console

For a GUI-based deployment experience, use the [Management Console](CONSOLE.md):

```bash
npm run dev:console
```

The Management Console supports deploying, updating, and destroying tenants with a visual configuration editor, Bedrock model suggestions, and real-time build monitoring. It deploys from your local source code (no need to push to GitHub first).

Before a deploy or update starts, the console checks every model the same way `deploy.sh` does, and enables a model that is not enabled yet only after you tick the consent box. See [Model access](CONSOLE.md#model-access).

## Manual Deploy (Advanced)

For local deployment without CodeBuild.

**Prerequisites:** Node.js 22+, Docker, [AWS CDK CLI](https://docs.aws.amazon.com/cdk/v2/guide/getting_started.html)

```bash
npm install
cdk bootstrap   # first time only
cdk synth        # verify
cdk deploy
```

For multi-tenant: `cdk deploy -c tenant=test`

`cdk deploy` does not check the Bedrock models. Enable them first as described in [Enable the Bedrock models](#2-enable-the-bedrock-models).

## Configuration Reference

Settings are managed in `cdk.json` under `context`.

### Common Settings
| Key | Description |
|---|---|
| `modelRegion` | Source region for Bedrock API calls (default: `us-east-1`) |
| `modelIds` | Array of model IDs tried in order (fallback pool) |
| `lambdaLogFormat` | Optional. `JSON` writes both functions' logs as JSON; `TEXT` or no value keeps plain text (see [Lambda logs](#lambda-logs)) |

### summarizers
| Key | Description |
|---|---|
| `outputLanguage` | Output language for summaries |
| `persona` | Role/persona given to the model |

### notifiers
| Key | Description |
|---|---|
| `destination` | `slack`, `teams` or `googlechat` (Google Chat is a preview, not yet tested against a real space) |
| `summarizerName` | Name of the summarizer to use |
| `webhookUrlParameterName` | SSM Parameter Store name for Webhook URL |
| `rssUrl` | RSS feed URLs (multiple supported) |
| `schedule` | (Optional) CRON schedule for RSS polling |
| `filter` | (Optional) Post only some articles, see below |

**Schedule example** (every 15 minutes):
```json
"schedule": { "minute": "0/15", "hour": "*", "day": "*", "month": "*", "year": "*" }
```

### Filtering articles (optional)
Without `filter`, every new article is summarized and posted, as before. Add `filter` to a notifier to post only some of them:

```json
"filter": {
  "categories": ["general:products/amazon-bedrock", "marketing:marchitecture/artificial-intelligence"],
  "topics": ["Building applications with generative AI"],
  "modelIds": ["global.anthropic.claude-haiku-5-5"]
}
```

| Key | Description |
|---|---|
| `categories` | (Optional) RSS category tags. An article is kept when one of its tags equals a value, or starts with the value followed by `/` (`general:products` keeps every product tag). Case-insensitive. Articles without tags are kept. Checked by the crawler, with no Bedrock call |
| `topics` | (Optional) Topics in plain text. Before summarizing, the model is asked whether the text to be summarized (the article, or its RSS description; see "How articles are read") is about one of them; only a clear "no" skips the article (`summary_status` = `filtered`). When the check fails or the answer is unclear, the article is posted |
| `modelIds` | (Optional) Models for the `topics` check, tried in order. Defaults to `modelIds`. A smaller model keeps the extra cost low |

Each `topics` check is one more Bedrock call per article that passes `categories`. Changing or removing `filter` later does not post the articles that were filtered out before. `cdk synth` fails with a message when `filter` has the wrong shape or makes the settings too large for a Lambda environment (4 KB) or an EventBridge target input (8,192 characters).

When the same article (the same link) is in more than one `rssUrl` feed of a notifier, the crawler stores it once, from the first feed it reads the article from (the earlier one in `rssUrl` when both have it), and checks `categories` against that feed's tags only. If the feeds tag the article differently, it can be skipped even though the other feed's tags match. To avoid this, put in `categories` the tags that each of the feeds uses, or do not put feeds that carry the same articles in one notifier.

### How articles are read
The notify Lambda opens each article URL from the RSS feed and summarizes the text of its `<main>` element, or `<article>`, or `<body>` (without navigation, headers, footers and scripts), up to 50,000 characters. When the page cannot be fetched or has less than 200 characters of text, the RSS description of the entry is summarized instead; when neither is available, the article is not posted and its item gets `summary_status` = `failed`. `summary_source` in the DynamoDB item shows which one was used.

Requests send a `whats-new-summary-notifier` User-Agent and go only to public `http`/`https` addresses (checked again on every redirect, at most 5), with a 10-second timeout, a 20-second limit for the whole download and a 5 MB size limit.

### When an article is not notified
Some failures before the post may not happen again on a later attempt: Bedrock throttling or a 5xx error, a webhook that answers 429 or 5xx, a connection that cannot be made, or a timeout. For these, the notify Lambda fails, and Lambda retries the article up to 2 times. When the last attempt fails too, the item gets `summary_status` = `failed` and a `failure_reason` that starts with `retries exhausted:`. An article that has waited in the stream for more than 6 hours is not retried. The notify Lambda counts its attempts in the item's `notify_attempts`, and does nothing for a stream record whose item already has a `summary_status`, so a record delivered twice is not posted twice. Before the post, it saves the summary in the item's `pending` attribute; a retry posts that summary without fetching, checking or summarizing the article again, and the `completed` write removes `pending`. The Management Console does not show `pending`.

Any other failure (no text to summarize, a webhook 4xx, no model in `modelIds` that can be called) is written to the DynamoDB item as `summary_status` = `failed` with a `failure_reason`, and the article is not retried. When every model fails, the `failure_reason` is the last model's error, and the log lines show the errors of the others. A `failure_reason` with `AccessDeniedException` that mentions AWS Marketplace means the model is not enabled in the account; see [Enable the Bedrock models](#2-enable-the-bedrock-models). When the webhook request was sent but no answer came back within 10 seconds, the article is also marked `failed`, because it may already have been posted. When a `failed` or `filtered` status cannot be written to DynamoDB, the notify Lambda fails, so the article is retried rather than left without a status. The notify Lambda starts a post only with at least 45 seconds left before its timeout, and after the post it tries the `completed` write again while there is time. For the rare cases where an article is posted twice, see [Delivery is at least once](#delivery-is-at-least-once).

When the retries do not help, Lambda sends a message about the failed stream record (not the article itself) to the SQS queue whose name contains `NotifyFailureQueue`, which keeps messages for 14 days. The stack creates two CloudWatch alarms: one when that queue has a message, and one when the notify Lambda is more than 30 minutes behind the stream (`IteratorAge`). They have no actions unless you set `alarms` (see "Alarm notifications"). To find articles that were not posted, look for items whose `summary_status` is `failed`, or is not set on an item without a `filter_result` (for example, a record older than 6 hours).

### Delivery is at least once

The stack is built so that no new article is lost, even if that means posting an article twice in rare cases. It does not look in the chat channel for an earlier post of the same article. An article can be posted twice, or be in the channel while its item is marked `failed` or has no status, in these cases:

- **The webhook answers 5xx after the message was posted.** A proxy or gateway in front of the chat service can return 502 or 504 after the service has already shown the message. The notify Lambda treats every webhook 5xx as "not posted" and retries the article (see "When an article is not notified"), so the article can be posted again, up to 2 more times. The retry on 5xx is what gets an article through when the service really was unavailable. If you see the same article twice often, check the delivery logs of the webhook or the proxy in front of it.
- **The webhook does not answer.** When the request was sent but no status came back within 10 seconds, the article is not retried, so it is not posted twice. Its item gets `summary_status` = `failed` with a `failure_reason` that says `the message may have been posted`, and the article may already be in the channel. Before you post such an article by hand, look for it in the channel. If that `failed` status cannot be written either, the notify Lambda fails and the article is retried, so it can be posted twice.
- **The notify Lambda stops between the post and the `completed` write.** When the invocation ends with an error after the post, for example because the function runs out of memory or time, Lambda retries the record. The item has no `summary_status` yet, so the retry posts the article again.
- **The `completed` write fails.** After the post, the notify Lambda tries the `completed` write up to 3 times while there is time. When every try fails, it logs `was posted, but the completed status could not be written` at the ERROR level and ends without an error, so Lambda does not retry the record and the article is posted once. The item keeps `pending` and has no `summary_status`, so it looks like an article that was not posted; look in the channel or the log before you post it by hand. The article is posted again only if Lambda delivers the same stream record once more, which [event source mappings can do in rare cases](https://docs.aws.amazon.com/lambda/latest/dg/invocation-eventsourcemapping.html).
- **The stack is deployed again after a destroy, or a notifier is renamed.** The crawler finds the articles of the last 7 days as new and posts them once more; see [Deploying again after destroy](#deploying-again-after-destroy).

### Alarm notifications (optional)
Without `alarms`, the stack's CloudWatch alarms have no actions and nobody is told when they go into ALARM. Add `alarms` to `cdk.json` (or to a tenant config file) to send an email, or a message to your own SNS topic, when any of the stack's alarms goes into ALARM and when it returns to OK:

```json
"alarms": { "email": "ops@example.com" }
```

```json
"alarms": { "topicArn": "arn:aws:sns:us-east-1:<account ID>:my-alarm-topic" }
```

| Key | Description |
|---|---|
| `email` | The stack creates an SNS topic and an email subscription to it. The topic only accepts requests over TLS and only lets CloudWatch alarms of this account publish to it. It is not encrypted at rest: CloudWatch alarms cannot publish to a topic encrypted with the AWS managed key `alias/aws/sns`, and the notifications carry alarm names, states and thresholds only |
| `topicArn` | An existing SNS standard topic in the stack's Region (for example one that forwards to Slack with Amazon Q Developer in chat applications). The stack only adds it to the alarms' actions and does not change the topic or its policy, so the topic policy must let `cloudwatch.amazonaws.com` publish. Use this for a topic encrypted with a customer managed key; the key policy must also let `cloudwatch.amazonaws.com` use `kms:Decrypt` and `kms:GenerateDataKey*` |
| `noNewEntriesDays` | Also create an alarm that goes into ALARM when no new article reached the notify Lambda for this many days in a row (1 to 7). It counts the articles of all notifiers of the stack together, so it does not tell which feed stopped. It catches what the crawler alarm cannot: a feed whose articles carry no date and are skipped, a moved feed, a disabled schedule rule. A new alarm waits 2 days before it evaluates, so a new stack is not in ALARM before its first crawl. What's New has new articles almost every day; for feeds with quiet weeks, leave it out or use a larger number |

Set `email` or `topicArn`, not both; `noNewEntriesDays` works with either of them, or alone (the alarm then has no actions). `cdk synth` stops with a message when the value has the wrong shape or the topic is in another Region. With `deploy.sh`, pass `--alarm-email <address>` or `--alarm-topic-arn <ARN>` (the interactive wizard also asks for an email) and optionally `--no-new-entries-days <N>`; the script sends them to the build as `alarms`, on top of `alarms` in the `--config` file. Pass the same options on every update, or keep `alarms` in the `--config` file: an update without either removes the notifications. The Management Console has an "Alarm notifications" section in the GUI editor, and an update pre-fills it with the setting the stack was deployed with.

- **Confirm the subscription.** After the deploy, SNS sends a confirmation email to the address. Nothing is delivered until someone clicks the link in it (check the spam folder). SNS deletes a subscription that is not confirmed within 48 hours. Deploying again with the same address does not send a new confirmation email, because the stack's subscription resource has not changed: change `email` to another value (or remove it) and deploy, then set it back and deploy again, or subscribe the address again in the SNS console (that subscription is then outside the stack).
- **Test it.** After confirming, `aws cloudwatch set-alarm-state --alarm-name <alarm name> --state-value ALARM --state-reason test` sends one notification; the alarm returns to its real state at the next evaluation.
- **Actions added by hand.** Without `alarms`, the update does not change the existing alarms, so an action you added in the CloudWatch console stays. Once you set `alarms`, CloudFormation rewrites the alarms with the stack's actions only, and an action added by hand is removed: put that topic in `topicArn` instead.
- **Do not commit an email address to a public fork.** Put `alarms` in a tenant config file that you do not commit (`cdk deploy -c config=tenants/myteam.json`), or pass it on the command line: `cdk deploy -c alarms='{"email":"ops@example.com"}'`.

### Lambda logs
Each Lambda function writes to a log group that the stack creates and keeps for 14 days. CloudFormation names it: `<stack name>-NotifyNewEntryLogGroup...` for the notify Lambda and `<stack name>-NewsCrawlerLogGroup...` for the crawler. To find them:

```bash
aws logs describe-log-groups --log-group-name-prefix WhatsNewSummaryNotifier --query 'logGroups[].logGroupName'
```

For 14 days after an update from an earlier version, older events are still in `/aws/lambda/<stack name>-NotifyNewEntry...` and `/aws/lambda/<stack name>-newsCrawler...`. Select both log groups in Logs Insights to search across the update.

Set `"lambdaLogFormat": "JSON"` in `cdk.json` or a tenant config file to get the logs as JSON. Each application log line then has `timestamp`, `level`, `message` and `requestId` (and `errorType` and `stackTrace` for an exception), so you can search them in Logs Insights, for example `filter level = "ERROR"`, and Lambda's application and system log levels apply (both `INFO`) ([JSON and plain text log formats](https://docs.aws.amazon.com/lambda/latest/dg/monitoring-cloudwatchlogs-logformat.html)). The metric lines and the crawler's line with the whole feed stay as they are. JSON lines are larger, so the logs take a little more storage. Changing the format does not change logs that were already written.

### Metrics
For every stream record it processes, the notify Lambda writes one log line in the CloudWatch embedded metric format (EMF). CloudWatch turns it into six metrics in the `WhatsNewSummaryNotifier` namespace, with one dimension, `FunctionName` (the notify Lambda's name, so every stack has its own). Each is 0 or 1 per record:

| Metric | 1 when | Alarm |
|---|---|---|
| `Notified` | The article was posted | - |
| `Filtered` | `filter.categories` or the `topics` check left the article out | - |
| `Failed` | The article was given up and its item has `summary_status` = `failed` (a webhook 4xx, no access to the model, no text, retries exhausted) | Sum over 1 hour >= 1 |
| `RelevanceFailOpen` | The `topics` check got no valid answer from any model, so the article was posted without the check | Sum over 1 hour >= 1, only when a notifier has `filter.topics` |
| `ModelFallback` | Summarizing moved on to the next model in `modelIds` (for example, throttling, `AccessDeniedException` or an unexpected output) | `ModelFallback / (Notified + Failed)` over 1 hour >= 0.5 |
| `DescriptionFallback` | The article page could not be used, so the RSS description was summarized | - |

`Notified + Filtered + Failed` is the number of articles that finished in a period, so you can graph `ModelFallback` or `DescriptionFallback` as a share of it. The `ModelFallbackAlarm` goes into ALARM when at least half of the articles that were summarized in an hour (`Notified + Failed`; articles left out by a filter are not summarized) fell back to a later model. A model in `modelIds` that is not enabled shows up there and not in `Failed` while a later model works, so search the notify Lambda log for `falling back to next model` to see which model and why. In a quiet hour, one throttled call can be enough. A retried record writes a line each time, with only the degradation counts. The metrics do not say which article, notifier or model; the log lines around the EMF line do. Bedrock token counts, latency and throttling are already in the `AWS/Bedrock` namespace per model, so they are not counted again. Cost in us-east-1: six custom metrics, $0.30 each per month ($1.80 per stack), and $0.10 per metric in an alarm per month ($0.30 for `ModelFallbackAlarm`, which reads three metrics) ([CloudWatch pricing](https://aws.amazon.com/cloudwatch/pricing/)).

### When a crawl fails
The crawler reads every RSS feed of a notifier, then fails when any feed could not be fetched (including a host that does not answer for 15 seconds) or parsed, or an article could not be written to DynamoDB (an article that is already stored is not a failure). Each article is checked against the 7-day window by its own date (`pubDate`, or Atom `updated`); an article without a readable date is skipped with a log line at level WARNING (`skip an entry without a readable date`) and does not fail the crawl. Lambda retries a failed crawl twice, 1 and then 2 more minutes later, and then drops it. The next hourly crawl reads the last 7 days of the feed again, so no article is lost when the problem is fixed within a few days.

The stack's alarm on the crawler's `AsyncEventsDropped` metric goes into ALARM when a crawl is dropped (it has actions only when you set `alarms`). Search the crawler's log group for `ERROR` to see which feed failed and why: the line at level ERROR names the feed and the error. Before this alarm was added, such a crawl ended without an error: if one of your feeds is already broken, the alarm goes into ALARM soon after the update.

## Destroy

```bash
bash deploy.sh --destroy                # default stack
bash deploy.sh --destroy --tenant test  # specific tenant
```

The script deletes the CDK stack with a CodeBuild build and waits for that build to finish. When the build succeeds, it cleans up the CodeBuild project, IAM role, and SSM parameter. When the build fails, it keeps them and exits with an error, so you can check the build logs and run the same command again.

If the script stops while it waits for the build (you press Ctrl+C, close the terminal, or the CloudShell session ends), the build keeps running in CodeBuild, but the cleanup does not run, so the CodeBuild project, IAM role, and SSM parameter stay. Run the same `deploy.sh --destroy` command again. It starts another destroy build, which succeeds even when the stack is already gone, and then cleans up the three resources.

For manual cleanup: `cdk destroy` or `cdk destroy -c tenant=test`

Do not start another deploy, update or destroy of the same tenant, from `deploy.sh` or the Management Console, before the current build has finished. They share one CodeBuild project per tenant, and a deploy or update rewrites the project's source before it starts its build, so a build started at the same time can run with the source of the other one.

### What remains after destroy

Deleting the stack does not delete everything. These resources stay in the account and Region.

| Resource | Name | Why it stays |
|---|---|---|
| DynamoDB table (the RSS history) | `<stack name>-WhatsNewRSSHistory...` | The table uses the CDK default removal policy `RETAIN`, so CloudFormation skips it (`DELETE_SKIPPED`) |
| Lambda log groups (2) | `<stack name>-NotifyNewEntryLogGroup...`, `<stack name>-NewsCrawlerLogGroup...` | Their removal policy keeps the logs when the stack is deleted (`DELETE_SKIPPED`) |
| Older Lambda log groups (3, only for stacks first deployed before the stack created its own log groups) | `/aws/lambda/<stack name>-NotifyNewEntry...`, `-newsCrawler...`, `-LogRetention...` | They were created outside the stack by the earlier `logRetention` setting |
| CodeBuild log group | `/aws/codebuild/whats-new-summary-notifier[-<tenant>]` | CodeBuild creates it; `deploy.sh` deletes the project but not its logs |
| CDKToolkit stack and its assets bucket | `CDKToolkit`, `cdk-hnb659fds-assets-<account>-<region>` | Created by `cdk bootstrap` and shared by every CDK app in the account and Region. Deleting CDKToolkit also keeps the bucket (`DELETE_SKIPPED`) |
| Management Console source bucket (only when you used the [Management Console](CONSOLE.md)) | `wnsn-deploy-<account>-<region>-an` | Shared by every tenant the console deployed in the account and Region. The console's cleanup does not delete it; source zips under `source/` are deleted after 7 days by its lifecycle rule. An empty bucket has no storage charge |

`<stack name>` is `WhatsNewSummaryNotifierStack`, or `WhatsNewSummaryNotifier-<tenant>` for a tenant (long names are shortened in the log group names). To remove them, after the destroy has finished:

```bash
# DynamoDB table (this deletes the stored articles and their summaries)
aws dynamodb list-tables --query "TableNames[?contains(@, 'WhatsNewRSSHistory')]"
aws dynamodb delete-table --table-name <table name>

# Log groups
aws logs describe-log-groups --log-group-name-prefix WhatsNewSummaryNotifier --query 'logGroups[].logGroupName'
aws logs describe-log-groups --log-group-name-prefix /aws/lambda/WhatsNewSummaryNotifier --query 'logGroups[].logGroupName'
aws logs describe-log-groups --log-group-name-prefix /aws/codebuild/whats-new-summary-notifier --query 'logGroups[].logGroupName'
aws logs delete-log-group --log-group-name <log group name>

# Management Console source bucket: only when no tenant in this Region was deployed with the console
aws codebuild list-projects --query "projects[?starts_with(@, 'whats-new-summary-notifier')]"
aws s3api head-bucket --bucket wnsn-deploy-<account>-<region>-an --expected-bucket-owner <account>
aws s3 rm s3://wnsn-deploy-<account>-<region>-an/source/ --recursive
aws s3api delete-bucket --bucket wnsn-deploy-<account>-<region>-an --expected-bucket-owner <account>
```

Delete CDKToolkit only when no other CDK app in the account and Region uses it. The assets bucket is versioned, so delete every object version and delete marker before you delete the bucket (for example, empty it in the S3 console, then delete it). The console's source bucket is not versioned unless you turned versioning on; if you did, its expired zips stay as noncurrent versions (which are charged), and you must delete every version and delete marker before you can delete the bucket. The tables and log groups of other tenants and other stacks may match the same prefixes, so check each name before you delete it.

### Deploying again after destroy

A stack deployed again after a destroy gets a new, empty DynamoDB table (the old table stays but is not used). Its first crawl finds every article of the last 7 days as new, so those articles are posted to the channel once more. This happens once, and no article is lost. Renaming a notifier has the same effect for that notifier, because the stored articles are keyed by notifier name.

- To change settings, update the stack instead of destroying it: run `deploy.sh` again for the same tenant, or click **Update** in the Management Console. An update keeps the table.
- If you have to destroy and deploy again, tell the channel to expect the articles of the last week again.
