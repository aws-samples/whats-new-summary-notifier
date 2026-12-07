# Management Console

**[日本語はこちら](CONSOLE_ja.md)**

The Management Console is a local web application for managing Whats New Summary Notifier deployments. It provides a GUI for deploying new tenants, updating configurations, monitoring build jobs, and inspecting DynamoDB data — all from your browser.

## Prerequisites

- Node.js 22.12+
- AWS CLI configured with one or more named profiles
- The profile must have permissions for CloudFormation, Lambda, DynamoDB, SSM, CodeBuild, IAM, S3, and Bedrock
- To check the models before a deploy ([Model access](#model-access)), the profile calls each model (`bedrock:InvokeModel`) and reads `bedrock:GetFoundationModelAvailability`. To enable a model there, it also needs `bedrock:ListFoundationModelAgreementOffers`, `bedrock:CreateFoundationModelAgreement` and the AWS Marketplace permissions in [Enable the Bedrock models](DEPLOY.md#2-enable-the-bedrock-models)

## Getting Started

```bash
npm run dev:console
```

Open [http://localhost:5173](http://localhost:5173) in your browser. The Express API server runs on port 3456 and the Vite dev server proxies API requests to it.

## Features

### 1. Profile Selection & Stack Discovery

Select an AWS CLI profile from the dropdown. The console will:
- Display the AWS account ID
- Load cached stack data (if available)
- Click **🔍 Scan Regions** to search all AWS regions for deployed `WhatsNewSummaryNotifier*` stacks

### 2. Stack Overview

Each discovered stack shows:
- Region, tenant name, stack name, status, last updated time
- Action buttons: **▼ Details**, **📊 DDB**, **📤 Export**, **🔄 Update**, **▶️ Test**, **🗑️ Destroy**

### 3. Deploy New Tenant

Click **+ Deploy New Tenant** in the header to open the deploy modal.

Deploy, update, and destroy stop with an error while another build of the same tenant runs, including one started by `deploy.sh`.

**Basic fields:**
- **Tenant Name** — leave empty for default stack
- **Deploy Region** — select from dropdown or use profile default

**Webhook URL registration:**
- Enter a Webhook URL and optionally specify a custom SSM Parameter name
- Or check **Use existing SSM parameter** to select from a dropdown of existing `/WhatsNew/*` parameters in the target region

**Configuration editor (GUI / JSON tabs):**

The **🛠️ GUI Editor** tab provides structured forms for:

| Section | Fields |
|---|---|
| 🤖 Model Configuration | Model Region (dropdown), Model IDs (with Bedrock + CRIS model suggestions) |
| 📝 Summarizers | Name, output language, persona (define before Notifiers) |
| 🔔 Notifiers | Name, destination (Slack/Teams/Google Chat (preview)), summarizer (dropdown from defined summarizers), SSM param name (dropdown of existing + manual input), RSS URLs. An optional `filter` is shown read-only; edit it in the JSON tab |
| 🚨 Alarm notifications | Optional email, or the ARN of an existing SNS topic, for the stack's alarms, and the days for the no-new-article alarm (`alarms`; see [Alarm notifications](DEPLOY.md#alarm-notifications-optional)) |

The **📝 JSON** tab allows direct editing of the configuration JSON. Changes sync bidirectionally between tabs.

You can also:
- **📁 Load file** — browse for a tenant JSON file
- **Drag & drop** a JSON file onto the editor

#### Model access

The models sold through AWS Marketplace must be enabled in the account before the notify Lambda can call them (see [Enable the Bedrock models](DEPLOY.md#2-enable-the-bedrock-models)). The **🔑 Model access** box under the editor checks them the same way `deploy.sh` does, and **🚀 Deploy** and **🔄 Update** stay disabled until every model passes.

- **Check models** calls each model once with the selected profile, in `modelRegion`: the `modelIds` of the editor (or of `cdk.json` when the editor has none) and each notifier's `filter.modelIds`. Each call is a short request billed at the model's normal rate. A model is enabled only when its call succeeds, because `GetFoundationModelAvailability` can report `AVAILABLE` for a model the account has not enabled. If a model has never been called in the account and the profile may subscribe, this call enables it and accepts its license terms, as a first call from the Amazon Bedrock console does.
- When a model is not enabled yet, the box shows the license terms and pricing. **Enable** stays disabled until you tick the box that you have read the terms and may accept them for your organization. The console then accepts the model's public offer (`CreateFoundationModelAgreement`) with the selected profile and calls the model until it answers. A call can succeed during the first 15 minutes even when the subscription fails later, so choose **Check models** again 15 minutes later to be sure.
- When the profile cannot use or enable a model, or a model has more than one offer (a private offer), choose **Copy request for your administrator** and give the request to your administrator; it is the same request `deploy.sh` writes. After the models are enabled, choose **Check models** again.
- When you change the models or the profile, check again. A deploy or update also checks the models before it uploads anything and stops with an error if one cannot be called, so nothing is created. The checked `modelIds` and `modelRegion` are passed to the build.
- If the profile cannot call the models, tick **Deploy without checking the models** to skip the check, as `deploy.sh --skip-model-check` does.

### 4. Update Existing Tenant

Click **🔄 Update** on a stack row. The modal pre-fills with the current configuration reconstructed from Lambda environment variables, and the alarm notifications and the log format (`lambdaLogFormat`) read from the stack's CloudFormation template. Edit any field and deploy. Clearing the alarm notifications and deploying removes them. The update stops before any change if the stack no longer exists (scan again) or a webhook SSM parameter it reads is missing.

### 5. Destroy Tenant

Click **🗑 Destroy** on a stack row. A confirmation dialog requires you to type the tenant name exactly. After the destroy build succeeds, the CodeBuild project, IAM role, and SSM parameter are automatically cleaned up. The cleanup deletes nothing while a build of the tenant runs or its stack exists, and keeps the SSM parameter if another stack in the Region reads it. The stack's DynamoDB table and log groups, the CodeBuild log group, CDKToolkit and the console's [source bucket](#source-bucket) stay; see [What remains after destroy](DEPLOY.md#what-remains-after-destroy).

### 6. Build Console

When a deploy/update/destroy is triggered, a build console panel appears at the bottom of the screen:
- Real-time log streaming from CloudWatch Logs (3-second polling)
- Status badge: 🔵 IN_PROGRESS / 🟢 SUCCEEDED / 🔴 FAILED
- **Minimizable** — click the header bar or ▼/▲ button
- **Persistent** — build state is saved to localStorage and survives page refresh
- On success: stack list auto-refreshes; on destroy success: resources are cleaned up, and a failed cleanup is shown as an error
- One build at a time: while a build runs, **Deploy New Tenant**, **Update**, and **Destroy** are disabled

### 7. Test (Invoke Crawler)

Click **▶️ Test** on a stack row to manually trigger the RSS crawler Lambda. A browser confirmation dialog appears first. The crawler is invoked once per notifier with the same payload as EventBridge, triggering the full pipeline: RSS fetch → DynamoDB write → Bedrock summarization → Webhook notification. If the crawler raises an error for a notifier (for example, a feed that cannot be read), the Test shows it as failed with the error message.

### 8. DynamoDB Preview

Click **📊 DDB** on a stack row to browse the RSS history table. Each item shows:
- Title (linked), publish time, category, notifier name
- Summary status badge (completed / pending)
- Model ID, latency, input/output token counts
- Summary text (green highlight)
- Detail text (collapsible)

### 9. Stack Details

Click **▼ Details** to expand:
- Model configuration (region, model IDs)
- Summarizers and Notifiers configuration (JSON)
- SSM parameters (click **Load** to decrypt and view)
- Raw CloudFormation parameters and outputs

### 10. Export Tenant Config

Click **📤 Export** to save the stack's configuration as a JSON file to `tenants/exported/`. The exported file can be used with `deploy.sh --config` or loaded back into the Management Console.

## How It Works

The Management Console runs entirely on your local machine:

1. **Express API server** (port 3456) uses your AWS CLI credentials via `fromIni()` to call AWS APIs. It listens on `127.0.0.1` only and accepts requests only from the local UI (port 5173 or 3456 on `localhost` / `127.0.0.1`); requests that the browser marks as sent by another site are refused. The routes that check and enable the models accept only JSON bodies, so another web page cannot start a subscription
2. **React frontend** (port 5173) proxies API requests to the Express server
3. **Deploy flow**: The Bedrock models are checked ([Model access](#model-access)) → Local source code is zipped (excluding `.git`, `node_modules`, etc.) → uploaded to S3 → CodeBuild project created/updated → build started with CDK context as environment variables. Destroy uploads the source the same way before starting its build.
4. **No data leaves your machine** except AWS API calls to your own account

## Source Bucket

The console uploads the source zip to `wnsn-deploy-<account-id>-<region>-an`, a bucket in the [S3 account regional namespace](https://docs.aws.amazon.com/AmazonS3/latest/userguide/gpbucketnamespaces.html) that only your account can create. Every S3 request to this bucket checks that it is owned by your account, and the deploy stops if it is not.

- On first use in a Region, the console creates the bucket with all four Block Public Access settings and a rule that deletes source zips under `source/` after 7 days. The profile needs `s3:CreateBucket`, `s3:PutBucketPublicAccessBlock`, and `s3:PutLifecycleConfiguration` for this step.
- The account regional namespace is not available in Middle East (Bahrain) `me-south-1` and Middle East (UAE) `me-central-1`. Console deploys stop in these Regions; use `deploy.sh` (see [DEPLOY.md](DEPLOY.md)), which builds from the GitHub source.

### If you deployed with an earlier version of the console

Earlier versions used `wnsn-deploy-<account-id>-<region>` (without `-an`). Deployed stacks do not use this bucket and keep working. Your next deploy, update, or destroy from the console uses the new bucket. After that, you can delete the old bucket.

To confirm the old bucket belongs to your account, run:

```bash
aws s3api head-bucket --bucket wnsn-deploy-<account-id>-<region> --expected-bucket-owner <account-id> --region <region>
```

If this returns `403` (Forbidden), the bucket is not owned by your account or you cannot access it. Review the build history of the `whats-new-summary-notifier*` CodeBuild projects and the CloudTrail activity of the `whats-new-summary-notifier*-role` IAM roles in that Region. A `404` (Not Found) means the bucket does not exist.

## Configuration Priority

When deploying via the Management Console:

1. GUI/JSON editor values are written to a temp config file
2. Passed to CDK via `-c config=/tmp/cdk-context-config.json`
3. Config file values **override** `cdk.json` defaults

## Known limitations

- **Use the console in one browser tab.** All tabs save the build panel under one localStorage key. When you start builds in two tabs and reload one of them, that tab shows the build of the other tab instead of its own. Close the other tabs before you deploy, update or destroy.
- **One build per tenant at a time.** A deploy, update and destroy of a tenant use the same CodeBuild project, and a deploy or update rewrites the project's source before it starts its build. Wait until the build of a tenant has finished before you start another deploy, update or destroy of the same tenant, from the console or from `deploy.sh`; otherwise a build can run with the source of the other one. See [Destroy](DEPLOY.md#destroy).
- **Deploy a new tenant once, and wait.** The first deploy of a tenant creates its IAM role and waits 10 seconds for the role to become usable. A second deploy of the same new tenant started in those seconds does not wait, and its build can fail to start with an error message. Wait a few seconds and deploy again.
- **Test marks only the last stack.** The **▶️ Test** button shows ⏳ and is disabled only for the stack you clicked last. When you click **▶️ Test** on another stack, the first stack's button is enabled again while its crawl may still be running, and clicking it starts another crawl. The extra crawl does not post anything twice, because articles that are already stored are not written again. Wait for the result of one Test before you start another.
