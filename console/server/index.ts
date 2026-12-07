import express from 'express';
import rateLimit from 'express-rate-limit';
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
import { loadSharedConfigFiles } from '@smithy/shared-ini-file-loader';
import { fromIni } from '@aws-sdk/credential-provider-ini';
import {
  CloudFormationClient,
  ListStacksCommand,
  DescribeStacksCommand,
  ListStackResourcesCommand,
  GetTemplateCommand,
} from '@aws-sdk/client-cloudformation';
import {
  DynamoDBClient,
  ListTablesCommand,
  ScanCommand,
} from '@aws-sdk/client-dynamodb';
import { STSClient, GetCallerIdentityCommand } from '@aws-sdk/client-sts';
import { LambdaClient, GetFunctionConfigurationCommand, InvokeCommand } from '@aws-sdk/client-lambda';
import { SSMClient, GetParameterCommand, PutParameterCommand, DeleteParameterCommand, DescribeParametersCommand } from '@aws-sdk/client-ssm';
import {
  CodeBuildClient,
  CreateProjectCommand,
  UpdateProjectCommand,
  StartBuildCommand,
  BatchGetBuildsCommand,
  DeleteProjectCommand,
  ListBuildsForProjectCommand,
} from '@aws-sdk/client-codebuild';
import {
  IAMClient,
  CreateRoleCommand,
  GetRoleCommand,
  PutRolePolicyCommand,
  DeleteRolePolicyCommand,
  DeleteRoleCommand,
} from '@aws-sdk/client-iam';
import { CloudWatchLogsClient, GetLogEventsCommand } from '@aws-sdk/client-cloudwatch-logs';
import {
  BedrockClient,
  ListFoundationModelsCommand,
  ListInferenceProfilesCommand,
  GetFoundationModelAvailabilityCommand,
  ListFoundationModelAgreementOffersCommand,
  CreateFoundationModelAgreementCommand,
} from '@aws-sdk/client-bedrock';
import { BedrockRuntimeClient, ConverseCommand } from '@aws-sdk/client-bedrock-runtime';
import {
  S3Client,
  CreateBucketCommand,
  PutObjectCommand,
  HeadBucketCommand,
  PutPublicAccessBlockCommand,
  PutBucketLifecycleConfigurationCommand,
  type BucketLocationConstraint,
} from '@aws-sdk/client-s3';
import { execSync } from 'child_process';
import { crawlerFailure, type InvokeResult } from './crawlerResult';
import { CODEBUILD_IMAGE, ensureCodeBuildProject as ensureProject } from './codebuild';
import { alarmsFromTemplate, type AlarmSettings } from './alarms';
import { lambdaLogFormatFromTemplate } from './log-format';
import {
  GuardError, assertNoRunningBuild, cleanupTenant, contextParameterNames, findRunningBuild,
  isAlreadyGone, isMissingStackError, webhookParameterNames, type BuildLookup,
} from './tenantGuard';
import { API_PORT, UI_PORT, jsonOnly, localOnly } from './localOnly';
import {
  assertModelsEnabled, checkHandler, enableHandler, modelsToCheck,
  type ModelAccessApi, type ModelAccessDeps,
} from './modelAccess';

const app = express();
// Serve only the local UI: reject other Host headers (DNS rebinding) and cross-site requests
app.use(localOnly);
app.use(express.json());
app.use(rateLimit({ windowMs: 60 * 1000, max: 120 }));

// Safely extract string from query param (may be string | string[] | undefined)
const qs = (v: unknown): string => (Array.isArray(v) ? v[0] : v as string) ?? '';

// Deploy constants
const PROJECT_PREFIX = 'whats-new-summary-notifier';
const PROJECT_ROOT = path.resolve(__dirname, '../..');

const CACHE_DIR = path.resolve(__dirname, '../../tenants/.cache');
const CACHE_TTL_MS = 60 * 60 * 1000;

function getCachePath(profile: string) {
  const safe = profile.replace(/[^a-zA-Z0-9_+-]/g, '_');
  const p = path.join(CACHE_DIR, `${safe}.json`);
  // Ensure resolved path stays within CACHE_DIR
  if (!path.resolve(p).startsWith(path.resolve(CACHE_DIR))) throw new Error('Invalid profile name');
  return p;
}

function readCache(profile: string) {
  const p = getCachePath(profile);
  if (!fs.existsSync(p)) return null;
  try {
    const data = JSON.parse(fs.readFileSync(p, 'utf-8'));
    if (Date.now() - data.timestamp < CACHE_TTL_MS) return data;
  } catch { /* ignore corrupt cache */ }
  return null;
}

function writeCache(profile: string, stacks: unknown[]) {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  fs.writeFileSync(getCachePath(profile), JSON.stringify({ timestamp: Date.now(), stacks }, null, 2) + '\n');
}

const STACK_PREFIX = 'WhatsNewSummaryNotifier';
const REGIONS = [
  'us-east-1', 'us-east-2', 'us-west-1', 'us-west-2',
  'ap-northeast-1', 'ap-northeast-2', 'ap-northeast-3',
  'ap-southeast-1', 'ap-southeast-2', 'ap-south-1',
  'eu-central-1', 'eu-west-1', 'eu-west-2', 'eu-west-3', 'eu-north-1',
  'sa-east-1', 'ca-central-1',
];

// ─── Existing endpoints ───

app.get('/api/profiles', async (_req, res) => {
  try {
    const files = await loadSharedConfigFiles();
    const names = new Set([
      ...Object.keys(files.credentialsFile ?? {}),
      ...Object.keys(files.configFile ?? {}),
    ]);
    res.json([...names].sort());
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/account', async (req, res) => {
  const profile = (req.query.profile as string) || 'default';
  try {
    const sts = new STSClient({ credentials: fromIni({ profile }) });
    const { Account, Arn } = await sts.send(new GetCallerIdentityCommand({}));
    res.json({ accountId: Account, arn: Arn });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/stacks', async (req, res) => {
  const profile = (req.query.profile as string) || 'default';
  const forceRefresh = req.query.refresh === 'true';
  const credentials = fromIni({ profile });

  if (!forceRefresh) {
    const cached = readCache(profile);
    if (cached) return res.json(cached.stacks);
  }

  const results: any[] = [];

  await Promise.all(
    REGIONS.map(async (region) => {
      try {
        const cf = new CloudFormationClient({ region, credentials });
        const { StackSummaries } = await cf.send(
          new ListStacksCommand({ StackStatusFilter: ['CREATE_COMPLETE', 'UPDATE_COMPLETE'] })
        );
        for (const s of StackSummaries ?? []) {
          if (!s.StackName?.startsWith(STACK_PREFIX)) continue;
          const { Stacks } = await cf.send(new DescribeStacksCommand({ StackName: s.StackName }));
          const stack = Stacks?.[0];

          let envVars: Record<string, string> = {};
          try {
            const { StackResourceSummaries } = await cf.send(
              new ListStackResourcesCommand({ StackName: s.StackName })
            );
            const lambdas = (StackResourceSummaries ?? []).filter(
              (r) => r.ResourceType === 'AWS::Lambda::Function'
            );
            const lambda = new LambdaClient({ region, credentials });
            for (const l of lambdas) {
              if (!l.PhysicalResourceId) continue;
              try {
                const fn = await lambda.send(
                  new GetFunctionConfigurationCommand({ FunctionName: l.PhysicalResourceId })
                );
                const vars = fn.Environment?.Variables ?? {};
                if (vars['MODEL_IDS'] || vars['MODEL_ID'] || vars['NOTIFIERS'] || vars['APP']) {
                  envVars = { ...envVars, ...vars };
                }
              } catch { /* skip */ }
            }
          } catch { /* ignore */ }

          let alarms: AlarmSettings = {};
          let lambdaLogFormat: string | undefined;
          try {
            const { TemplateBody } = await cf.send(new GetTemplateCommand({ StackName: s.StackName }));
            alarms = alarmsFromTemplate(TemplateBody);
            lambdaLogFormat = lambdaLogFormatFromTemplate(TemplateBody);
          } catch { /* ignore */ }

          const tenant =
            s.StackName === 'WhatsNewSummaryNotifierStack'
              ? '(default)'
              : s.StackName.replace('WhatsNewSummaryNotifier-', '');

          results.push({
            stackName: s.StackName,
            region,
            tenant,
            status: s.StackStatus,
            createdAt: s.CreationTime,
            updatedAt: s.LastUpdatedTime,
            parameters: stack?.Parameters ?? [],
            outputs: stack?.Outputs ?? [],
            tags: stack?.Tags ?? [],
            envVars,
            alarms,
            lambdaLogFormat,
          });
        }
      } catch { /* skip */ }
    })
  );
  const sorted = results.sort((a, b) => a.region.localeCompare(b.region));
  writeCache(profile, sorted);
  res.json(sorted);
});

app.get('/api/cache-status', (req, res) => {
  const profile = (req.query.profile as string) || 'default';
  const cached = readCache(profile);
  if (!cached) return res.json({ valid: false });
  res.json({ valid: true, age: Date.now() - cached.timestamp, stacks: cached.stacks });
});

app.get('/api/ssm', async (req, res) => {
  const profile = (req.query.profile as string) || 'default';
  const region = req.query.region as string;
  const name = req.query.name as string;
  if (!region || !name) return res.status(400).json({ error: 'region and name required' });
  try {
    const ssm = new SSMClient({ region, credentials: fromIni({ profile }) });
    const { Parameter } = await ssm.send(
      new GetParameterCommand({ Name: name, WithDecryption: true })
    );
    res.json({
      name: Parameter?.Name,
      type: Parameter?.Type,
      version: Parameter?.Version,
      lastModified: Parameter?.LastModifiedDate,
      value: Parameter?.Value,
    });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/ddb/tables', async (req, res) => {
  const profile = (req.query.profile as string) || 'default';
  const region = req.query.region as string;
  if (!region) return res.status(400).json({ error: 'region required' });
  try {
    const ddb = new DynamoDBClient({ region, credentials: fromIni({ profile }) });
    const { TableNames } = await ddb.send(new ListTablesCommand({}));
    res.json((TableNames ?? []).filter((t) => t.includes('RSSHistory')));
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/ddb', async (req, res) => {
  const profile = (req.query.profile as string) || 'default';
  const region = req.query.region as string;
  const tableName = req.query.table as string;
  if (!region || !tableName) return res.status(400).json({ error: 'region and table required' });
  try {
    const ddb = new DynamoDBClient({ region, credentials: fromIni({ profile }) });
    const { Items, Count } = await ddb.send(new ScanCommand({ TableName: tableName, Limit: 50 }));
    res.json({ items: Items ?? [], count: Count ?? 0 });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/export-tenant', (req, res) => {
  const { tenant, region, accountId, config } = req.body;
  if (!config) return res.status(400).json({ error: 'config required' });
  const dir = path.resolve(__dirname, '../../tenants/exported');
  fs.mkdirSync(dir, { recursive: true });
  const parts = [accountId || 'unknown', region || 'unknown', tenant || 'default'];
  const filename = `${parts.join('_').replace(/[^a-zA-Z0-9_+-]/g, '_')}.json`;
  const filePath = path.resolve(dir, filename);
  if (!filePath.startsWith(dir)) return res.status(400).json({ error: 'Invalid path' }); // nosemgrep: path-traversal
  fs.writeFileSync(filePath, JSON.stringify(config, null, 2) + '\n');
  res.json({ path: `tenants/exported/${filename}` });
});

// ─── Deploy helpers ───

function deriveNames(tenant: string) {
  const hasTenant = tenant && tenant !== '(default)';
  return {
    ssmParamName: hasTenant ? `/WhatsNew/URL/${tenant}` : '/WhatsNew/URL',
    cbProjectName: hasTenant ? `${PROJECT_PREFIX}-${tenant}` : PROJECT_PREFIX,
    stackName: hasTenant ? `WhatsNewSummaryNotifier-${tenant}` : 'WhatsNewSummaryNotifierStack',
    roleName: hasTenant ? `${PROJECT_PREFIX}-${tenant}-role` : `${PROJECT_PREFIX}-role`,
  };
}

const TRUST_POLICY = JSON.stringify({
  Version: '2012-10-17',
  Statement: [{ Effect: 'Allow', Principal: { Service: 'codebuild.amazonaws.com' }, Action: 'sts:AssumeRole' }],
});

const DEPLOY_POLICY = JSON.stringify({
  Version: '2012-10-17',
  Statement: [{
    Effect: 'Allow',
    Action: [
      'logs:CreateLogGroup', 'logs:CreateLogStream', 'logs:PutLogEvents',
      's3:*', 'cloudformation:*', 'iam:*', 'lambda:*', 'dynamodb:*',
      'events:*', 'ssm:*',
      'bedrock:*', 'sts:AssumeRole', 'ecr:*',
    ],
    Resource: '*',
  }],
});

async function ensureIamRole(iam: IAMClient, roleName: string): Promise<string> {
  try {
    const { Role } = await iam.send(new CreateRoleCommand({
      RoleName: roleName,
      AssumeRolePolicyDocument: TRUST_POLICY,
    }));
    // New role — attach policy and wait for propagation
    await iam.send(new PutRolePolicyCommand({
      RoleName: roleName, PolicyName: 'deploy-policy', PolicyDocument: DEPLOY_POLICY,
    }));
    await new Promise((r) => setTimeout(r, 10000));
    return Role!.Arn!;
  } catch (e: any) {
    if (e.name === 'EntityAlreadyExistsException') {
      // Ensure policy is up to date
      await iam.send(new PutRolePolicyCommand({
        RoleName: roleName, PolicyName: 'deploy-policy', PolicyDocument: DEPLOY_POLICY,
      }));
      const { Role } = await iam.send(new GetRoleCommand({ RoleName: roleName }));
      return Role!.Arn!;
    }
    throw e;
  }
}

function ensureCodeBuildProject(cb: CodeBuildClient, name: string, roleArn: string, s3Bucket: string, s3Key: string) {
  return ensureProject({
    createProject: (input) => cb.send(new CreateProjectCommand(input)),
    updateProject: (input) => cb.send(new UpdateProjectCommand(input)),
  }, name, roleArn, s3Bucket, s3Key);
}

// Regions where S3 account regional namespace buckets cannot be created
const UNSUPPORTED_SOURCE_REGIONS = new Set(['me-south-1', 'me-central-1']);

// Source bucket in the account regional namespace: only this account can create it
function sourceBucketName(accountId: string, region: string) {
  if (UNSUPPORTED_SOURCE_REGIONS.has(region)) {
    throw new Error(`Console deploy is not supported in ${region}. Use deploy.sh instead (see DEPLOY.md).`);
  }
  return `wnsn-deploy-${accountId}-${region}-an`;
}

async function ensureS3Bucket(s3: S3Client, bucket: string, accountId: string, region: string) {
  try {
    await s3.send(new HeadBucketCommand({ Bucket: bucket, ExpectedBucketOwner: accountId }));
    return;
  } catch (e: any) {
    const status = e.$metadata?.httpStatusCode;
    if (status === 403) {
      throw new Error(`Source bucket ${bucket} is not owned by account ${accountId} or is not accessible. Deploy stopped.`);
    }
    if (status !== 404) throw e;
  }
  await s3.send(new CreateBucketCommand({
    Bucket: bucket,
    BucketNamespace: 'account-regional',
    ...(region === 'us-east-1' ? {} : { CreateBucketConfiguration: { LocationConstraint: region as BucketLocationConstraint } }),
  }));
  await s3.send(new PutPublicAccessBlockCommand({
    Bucket: bucket,
    ExpectedBucketOwner: accountId,
    PublicAccessBlockConfiguration: {
      BlockPublicAcls: true, IgnorePublicAcls: true, BlockPublicPolicy: true, RestrictPublicBuckets: true,
    },
  }));
  await s3.send(new PutBucketLifecycleConfigurationCommand({
    Bucket: bucket,
    ExpectedBucketOwner: accountId,
    LifecycleConfiguration: {
      Rules: [{ ID: 'expire-source', Status: 'Enabled', Filter: { Prefix: 'source/' }, Expiration: { Days: 7 } }],
    },
  }));
}

async function uploadSource(s3: S3Client, bucket: string, key: string, accountId: string): Promise<string> {
  const zipData = execSync( // nosemgrep: dangerous-exec-cmd
    'zip -r - . -x ".git/*" "node_modules/*" "cdk.out/*" "console/*" ".cache/*" "tenants/.cache/*" ".ash/*" ".pytest_cache/*" ".ruff_cache/*" "__pycache__/*" "doc/*"',
    { cwd: PROJECT_ROOT, maxBuffer: 100 * 1024 * 1024 }
  );
  await s3.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: zipData, ExpectedBucketOwner: accountId }));
  try { return execSync('git rev-parse --short HEAD', { cwd: PROJECT_ROOT }).toString().trim(); } catch { return 'unknown'; } // nosemgrep: dangerous-exec-cmd
}

function buildDefaultConfig(destination: string, language: string, ssmParamName: string) {
  const summarizerName = language === 'english' ? 'AwsSolutionsArchitectEnglish' : 'AwsSolutionsArchitectJapanese';
  return {
    notifiers: {
      AwsWhatsNew: {
        destination,
        summarizerName,
        webhookUrlParameterName: ssmParamName,
        rssUrl: { "What's new": 'https://aws.amazon.com/about-aws/whats-new/recent/feed/' },
      },
    },
  };
}

// ─── Tenant checks before a build starts and before cleanup ───

function buildLookup(cb: CodeBuildClient): BuildLookup {
  return {
    listBuildIds: async (projectName) =>
      (await cb.send(new ListBuildsForProjectCommand({ projectName, sortOrder: 'DESCENDING' }))).ids ?? [],
    buildStatuses: async (ids) => (await cb.send(new BatchGetBuildsCommand({ ids }))).builds ?? [],
  };
}

async function stackExists(cf: CloudFormationClient, stackName: string): Promise<boolean> {
  try {
    const { Stacks } = await cf.send(new DescribeStacksCommand({ StackName: stackName }));
    return (Stacks ?? []).some((s) => s.StackStatus !== 'DELETE_COMPLETE');
  } catch (e) {
    if (isMissingStackError(e)) return false;
    throw e;
  }
}

// Stop before any change when a notifier would read a webhook parameter that does not
// exist: the stack only references the parameter by name, so the build would succeed and
// the notifier would fail on every run. `written` is the parameter this request stores.
async function assertParametersExist(ssm: SSMClient, ctx: { notifiers?: Record<string, any> }, written?: string) {
  const names = contextParameterNames(ctx).filter((n) => n !== written);
  if (names.length === 0) return;
  const { Parameters } = await ssm.send(new DescribeParametersCommand({
    ParameterFilters: [{ Key: 'Name', Option: 'Equals', Values: names }],
    MaxResults: 50,
  }));
  const found = new Set((Parameters ?? []).map((p) => p.Name));
  const missing = names.filter((n) => !found.has(n));
  if (missing.length) {
    throw new GuardError(`SSM parameter not found: ${missing.join(', ')}. Enter a Webhook URL or choose an existing parameter.`, 400);
  }
}

// Webhook parameter names read by the WhatsNewSummaryNotifier stacks in the Region other than stackName.
// shortcut: reads the first page of each stack's resources (100), enough for this stack's size.
async function otherStacksParameterNames(cf: CloudFormationClient, lambda: LambdaClient, stackName: string): Promise<string[]> {
  const names = new Set<string>();
  let NextToken: string | undefined;
  do {
    const page = await cf.send(new ListStacksCommand({ NextToken }));
    for (const s of page.StackSummaries ?? []) {
      if (!s.StackName?.startsWith(STACK_PREFIX) || s.StackName === stackName || s.StackStatus === 'DELETE_COMPLETE') continue;
      const { StackResourceSummaries } = await cf.send(new ListStackResourcesCommand({ StackName: s.StackName }));
      for (const r of StackResourceSummaries ?? []) {
        if (r.ResourceType !== 'AWS::Lambda::Function' || !r.PhysicalResourceId) continue;
        try {
          const fn = await lambda.send(new GetFunctionConfigurationCommand({ FunctionName: r.PhysicalResourceId }));
          for (const n of webhookParameterNames(fn.Environment?.Variables ?? {})) names.add(n);
        } catch (e) {
          if (!isAlreadyGone(e)) throw e;
        }
      }
    }
    NextToken = page.NextToken;
  } while (NextToken);
  return [...names];
}

const errorStatus = (e: unknown) => (e instanceof GuardError ? e.status : 500);

// ─── Bedrock model access ───

function modelAccessApi(credentials: ReturnType<typeof fromIni>, region: string): ModelAccessApi {
  const bedrock = new BedrockClient({ region, credentials });
  const runtime = new BedrockRuntimeClient({ region, credentials });
  return {
    availability: async (modelId) => {
      const r = await bedrock.send(new GetFoundationModelAvailabilityCommand({ modelId }));
      return {
        agreement: r.agreementAvailability?.status,
        errorMessage: r.agreementAvailability?.errorMessage,
        authorization: r.authorizationStatus,
        entitlement: r.entitlementAvailability,
        region: r.regionAvailability,
      };
    },
    converse: async (modelId) => {
      await runtime.send(new ConverseCommand({
        modelId,
        messages: [{ role: 'user', content: [{ text: 'Reply with OK.' }] }],
        inferenceConfig: { maxTokens: 16 },
      }));
    },
    offers: async (modelId) => {
      const r = await bedrock.send(new ListFoundationModelAgreementOffersCommand({ modelId, offerType: 'ALL' }));
      return (r.offers ?? []).map((o) => ({ token: o.offerToken, licenseUrl: o.termDetails?.legalTerm?.url }));
    },
    createAgreement: async (modelId, offerToken) => {
      await bedrock.send(new CreateFoundationModelAgreementCommand({ modelId, offerToken }));
    },
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  };
}

// modelRegion and modelIds in the cdk.json the console uploads with the source
function cdkJsonModels(): { modelRegion?: unknown; modelIds?: unknown } {
  try {
    const ctx = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'cdk.json'), 'utf-8')).context ?? {};
    return { modelRegion: ctx.modelRegion, modelIds: ctx.modelIds };
  } catch {
    return {};
  }
}

const modelAccessDeps: ModelAccessDeps = {
  api: (profile, region) => modelAccessApi(fromIni({ profile }), region),
  identity: async (profile) => {
    const { Account, Arn } = await new STSClient({ credentials: fromIni({ profile }) }).send(new GetCallerIdentityCommand({}));
    return { accountId: Account ?? '', arn: Arn ?? '' };
  },
  defaults: cdkJsonModels,
  now: () => new Date(),
};

// Before a deploy creates anything: write the models into the context, so the models
// checked are the models deployed, and stop when one of them cannot be called.
async function checkDeployModels(credentials: ReturnType<typeof fromIni>, ctx: Record<string, any>, skip: boolean) {
  const settings = modelsToCheck(ctx, cdkJsonModels());
  ctx.modelRegion = settings.region;
  ctx.modelIds = settings.modelIds;
  if (!skip) await assertModelsEnabled(modelAccessApi(credentials, settings.region), settings);
}

app.post('/api/bedrock/model-access/check', jsonOnly, async (req, res) => {
  const r = await checkHandler(modelAccessDeps, req.body);
  res.status(r.status).json(r.body);
});

app.post('/api/bedrock/model-access/enable', jsonOnly, async (req, res) => {
  const r = await enableHandler(modelAccessDeps, req.body);
  res.status(r.status).json(r.body);
});

// ─── Deploy endpoints ───

// Helper: upload source and get S3 location
async function prepareSource(credentials: ReturnType<typeof fromIni>, accountId: string, region: string) {
  const bucket = sourceBucketName(accountId, region);
  const s3 = new S3Client({ region, credentials });
  const key = `source/${Date.now()}.zip`;
  await ensureS3Bucket(s3, bucket, accountId, region);
  const commitHash = await uploadSource(s3, bucket, key, accountId);
  return { bucket, key, commitHash };
}

// New tenant deploy
app.post('/api/deploy', async (req, res) => {
  const { tenant = '', destination = 'slack', language = 'japanese', webhookUrl, profile = 'default', cdkContext, region: reqRegion, skipSsm, ssmParamName: customSsmName, skipModelCheck } = req.body;
  if (!skipSsm && !webhookUrl) return res.status(400).json({ error: 'webhookUrl required (or check "Use existing SSM parameter")' });
  const credentials = fromIni({ profile });
  const { ssmParamName: defaultSsmName, cbProjectName, roleName } = deriveNames(tenant);
  const ssmParamName = customSsmName || defaultSsmName;

  try {
    const sts = new STSClient({ credentials });
    const { Account } = await sts.send(new GetCallerIdentityCommand({}));
    const defaultRegion = (sts.config as any)?.region?.() ?? 'us-east-1';
    const resolvedRegion = reqRegion || (typeof defaultRegion === 'string' ? defaultRegion : await defaultRegion);

    // A context edited in the GUI may hold only some keys (for example only alarms); the form
    // still decides the notifier, as it does when no context is sent
    const ctx = { ...buildDefaultConfig(destination, language, ssmParamName), ...(cdkContext ?? {}) };
    const writeSsm = !skipSsm && webhookUrl;
    const cb = new CodeBuildClient({ region: resolvedRegion, credentials });
    const ssm = new SSMClient({ region: resolvedRegion, credentials });

    // 0. Stop before any change if a build of this tenant runs, a webhook parameter is
    // missing, or a Bedrock model cannot be called
    await assertNoRunningBuild(buildLookup(cb), cbProjectName);
    await assertParametersExist(ssm, ctx, writeSsm ? ssmParamName : undefined);
    await checkDeployModels(credentials, ctx, skipModelCheck === true);

    // 1. Check the source bucket owner and upload source first, so a stop here creates nothing else
    const { bucket, key, commitHash } = await prepareSource(credentials, Account!, resolvedRegion);

    // 2. Store webhook URL in SSM (skip if using existing)
    if (writeSsm) {
      await ssm.send(new PutParameterCommand({
        Name: ssmParamName, Type: 'SecureString', Value: webhookUrl, Overwrite: true,
      }));
    }

    // 3. Ensure IAM role and CodeBuild project
    const iam = new IAMClient({ region: resolvedRegion, credentials });
    const roleArn = await ensureIamRole(iam, roleName);
    await ensureCodeBuildProject(cb, cbProjectName, roleArn, bucket, key);

    // 4. Start build
    const { build } = await cb.send(new StartBuildCommand({
      projectName: cbProjectName,
      environmentVariablesOverride: [
        { name: 'TENANT', value: tenant || '', type: 'PLAINTEXT' },
        { name: 'CONFIG_FILE', value: '', type: 'PLAINTEXT' },
        { name: 'CDK_CONTEXT_JSON', value: JSON.stringify(ctx), type: 'PLAINTEXT' },
        { name: 'COMMIT_HASH', value: commitHash, type: 'PLAINTEXT' },
      ],
    }));

    res.json({ buildId: build!.id, projectName: cbProjectName, region: resolvedRegion });
  } catch (e: any) {
    res.status(errorStatus(e)).json({ error: e.message });
  }
});

// Update existing tenant
app.post('/api/deploy/update', async (req, res) => {
  const { tenant = '', destination = 'slack', language = 'japanese', webhookUrl, profile = 'default', region, cdkContext, skipSsm, ssmParamName: customSsmName, skipModelCheck } = req.body;
  const credentials = fromIni({ profile });
  const { ssmParamName: defaultSsmName, cbProjectName, stackName } = deriveNames(tenant);
  const ssmParamName = customSsmName || defaultSsmName;
  const targetRegion = region || 'us-east-1';

  try {
    // A context edited in the GUI may hold only some keys (for example only alarms); the form
    // still decides the notifier, as it does when no context is sent
    const ctx = { ...buildDefaultConfig(destination, language, ssmParamName), ...(cdkContext ?? {}) };
    const writeSsm = !skipSsm && webhookUrl;
    const cb = new CodeBuildClient({ region: targetRegion, credentials });
    const ssm = new SSMClient({ region: targetRegion, credentials });

    // Stop before any change if a build of this tenant runs, the stack is gone (an update
    // would deploy it again), a webhook parameter is missing, or a Bedrock model cannot be called
    await assertNoRunningBuild(buildLookup(cb), cbProjectName);
    if (!(await stackExists(new CloudFormationClient({ region: targetRegion, credentials }), stackName))) {
      throw new GuardError(`Stack ${stackName} does not exist in ${targetRegion}. Scan again, or use Deploy New Tenant.`, 404);
    }
    await assertParametersExist(ssm, ctx, writeSsm ? ssmParamName : undefined);
    await checkDeployModels(credentials, ctx, skipModelCheck === true);

    // Re-upload source first (checks the bucket owner), then update SSM and the project
    const sts = new STSClient({ credentials });
    const { Account } = await sts.send(new GetCallerIdentityCommand({}));
    const { bucket, key, commitHash } = await prepareSource(credentials, Account!, targetRegion);
    if (writeSsm) {
      await ssm.send(new PutParameterCommand({
        Name: ssmParamName, Type: 'SecureString', Value: webhookUrl, Overwrite: true,
      }));
    }
    const iam = new IAMClient({ region: targetRegion, credentials });
    const roleArn = await ensureIamRole(iam, deriveNames(tenant).roleName);
    await ensureCodeBuildProject(cb, cbProjectName, roleArn, bucket, key);

    const { build } = await cb.send(new StartBuildCommand({
      projectName: cbProjectName,
      environmentVariablesOverride: [
        { name: 'TENANT', value: tenant || '', type: 'PLAINTEXT' },
        { name: 'CONFIG_FILE', value: '', type: 'PLAINTEXT' },
        { name: 'CDK_CONTEXT_JSON', value: JSON.stringify(ctx), type: 'PLAINTEXT' },
        { name: 'COMMIT_HASH', value: commitHash, type: 'PLAINTEXT' },
      ],
    }));

    res.json({ buildId: build!.id, projectName: cbProjectName, region: targetRegion });
  } catch (e: any) {
    res.status(errorStatus(e)).json({ error: e.message });
  }
});

// Destroy stack
app.post('/api/deploy/destroy', async (req, res) => {
  const { tenant = '', profile = 'default', region, confirmTenant } = req.body;
  const actualTenant = tenant === '(default)' ? '' : tenant;
  const expectedConfirm = tenant === '(default)' ? 'default' : tenant;

  if (confirmTenant !== expectedConfirm) {
    return res.status(400).json({ error: `Tenant name mismatch. Expected "${expectedConfirm}", got "${confirmTenant}"` });
  }

  const credentials = fromIni({ profile });
  const { cbProjectName } = deriveNames(actualTenant);
  const targetRegion = region || 'us-east-1';

  try {
    const cb = new CodeBuildClient({ region: targetRegion, credentials });
    await assertNoRunningBuild(buildLookup(cb), cbProjectName);
    // Upload the current source so the build never runs a zip left by an earlier deploy
    const sts = new STSClient({ credentials });
    const { Account } = await sts.send(new GetCallerIdentityCommand({}));
    const { bucket, key } = await prepareSource(credentials, Account!, targetRegion);
    const destroyBuildspec = [
      'version: 0.2',
      'phases:',
      '  install:',
      '    runtime-versions:',
      '      nodejs: 26',
      '    commands:',
      '      - npm ci',
      '  build:',
      '    commands:',
      '      - |',
      '        CDK_ARGS=""',
      '        if [ -n "$TENANT" ]; then CDK_ARGS="-c tenant=$TENANT"; fi',
      '        npx cdk destroy --force $CDK_ARGS',
    ].join('\n');

    const { build } = await cb.send(new StartBuildCommand({
      projectName: cbProjectName,
      sourceTypeOverride: 'S3',
      sourceLocationOverride: `${bucket}/${key}`,
      buildspecOverride: destroyBuildspec,
      // Destroy does not update the project, so run it on the same image as new
      // projects even if the project was created with an older one
      imageOverride: CODEBUILD_IMAGE,
      environmentVariablesOverride: [
        { name: 'TENANT', value: actualTenant, type: 'PLAINTEXT' },
        { name: 'DEPLOY_ACTION', value: 'destroy', type: 'PLAINTEXT' },
      ],
    }));

    res.json({ buildId: build!.id, projectName: cbProjectName, region: targetRegion });
  } catch (e: any) {
    res.status(errorStatus(e)).json({ error: e.message });
  }
});

// Post-destroy cleanup
app.post('/api/deploy/cleanup', async (req, res) => {
  const { tenant = '', profile = 'default', region } = req.body;
  const actualTenant = tenant === '(default)' ? '' : tenant;
  const credentials = fromIni({ profile });
  const names = deriveNames(actualTenant);
  const targetRegion = region || 'us-east-1';
  const cb = new CodeBuildClient({ region: targetRegion, credentials });
  const cf = new CloudFormationClient({ region: targetRegion, credentials });
  const iam = new IAMClient({ region: targetRegion, credentials });
  const ssm = new SSMClient({ region: targetRegion, credentials });

  try {
    const result = await cleanupTenant({
      runningBuild: () => findRunningBuild(buildLookup(cb), names.cbProjectName),
      stackExists: () => stackExists(cf, names.stackName),
      otherStacksParameterNames: () =>
        otherStacksParameterNames(cf, new LambdaClient({ region: targetRegion, credentials }), names.stackName),
      deleteProject: () => cb.send(new DeleteProjectCommand({ name: names.cbProjectName })),
      deleteRole: async () => {
        try {
          await iam.send(new DeleteRolePolicyCommand({ RoleName: names.roleName, PolicyName: 'deploy-policy' }));
        } catch (e) {
          if (!isAlreadyGone(e)) throw e;
        }
        await iam.send(new DeleteRoleCommand({ RoleName: names.roleName }));
      },
      deleteParameter: () => ssm.send(new DeleteParameterCommand({ Name: names.ssmParamName })),
    }, names);
    res.status(result.ok ? 200 : 500).json(result);
  } catch (e: any) {
    res.status(errorStatus(e)).json({ ok: false, error: e.message, errors: [], kept: [] });
  }
});

// Build status
app.get('/api/deploy/status', async (req, res) => {
  const buildId = qs(req.query.buildId);
  const profile = qs(req.query.profile) || 'default';
  const region = qs(req.query.region);
  if (!buildId) return res.status(400).json({ error: 'buildId required' });
  try {
    const credentials = fromIni({ profile });
    const cb = new CodeBuildClient({ region: region || undefined, credentials });
    const { builds } = await cb.send(new BatchGetBuildsCommand({ ids: [buildId] }));
    const b = builds?.[0];
    if (!b) return res.status(404).json({ error: 'Build not found' });
    res.json({
      status: b.buildStatus,
      startTime: b.startTime,
      endTime: b.endTime,
      phases: b.phases?.map((p) => ({ name: p.phaseType, status: p.phaseStatus, duration: p.durationInSeconds })),
    });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// Build logs
app.get('/api/deploy/logs', async (req, res) => {
  const buildId = qs(req.query.buildId);
  const profile = qs(req.query.profile) || 'default';
  const nextToken = qs(req.query.nextToken);
  const region = qs(req.query.region);
  if (!buildId) return res.status(400).json({ error: 'buildId required' });
  try {
    const credentials = fromIni({ profile });
    // buildId format: "projectName:buildUUID"
    const colonIdx = buildId.indexOf(':');
    const projectName = buildId.substring(0, colonIdx);
    const buildNum = buildId.substring(colonIdx + 1);
    const logGroup = `/aws/codebuild/${projectName}`;
    const logStream = buildNum;

    const cwl = new CloudWatchLogsClient({ region: region || undefined, credentials });
    const params: any = {
      logGroupName: logGroup,
      logStreamName: logStream,
      startFromHead: true,
    };
    if (nextToken) params.nextToken = nextToken;

    const result = await cwl.send(new GetLogEventsCommand(params));
    res.json({
      events: (result.events ?? []).map((e) => ({ timestamp: e.timestamp, message: e.message })),
      nextToken: result.nextForwardToken,
    });
  } catch (e: any) {
    // Logs may not be available yet
    if (e.name === 'ResourceNotFoundException') {
      return res.json({ events: [], nextToken: null });
    }
    res.status(500).json({ error: e.message });
  }
});

// List SSM parameters matching /WhatsNew/ prefix
app.get('/api/ssm/list', async (req, res) => {
  const profile = (req.query.profile as string) || 'default';
  const region = req.query.region as string;
  if (!region) return res.status(400).json({ error: 'region required' });
  try {
    const ssm = new SSMClient({ region, credentials: fromIni({ profile }) });
    const { Parameters } = await ssm.send(new DescribeParametersCommand({
      ParameterFilters: [{ Key: 'Name', Option: 'BeginsWith', Values: ['/WhatsNew/'] }],
      MaxResults: 50,
    }));
    res.json((Parameters ?? []).map((p) => ({ name: p.Name, type: p.Type, lastModified: p.LastModifiedDate })));
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// Invoke RSS crawler Lambda for testing
app.post('/api/invoke-crawler', async (req, res) => {
  const { stackName, region, profile = 'default' } = req.body;
  if (!stackName || !region) return res.status(400).json({ error: 'stackName and region required' });
  try {
    const credentials = fromIni({ profile });
    const cf = new CloudFormationClient({ region, credentials });
    const { StackResourceSummaries } = await cf.send(new ListStackResourcesCommand({ StackName: stackName }));
    const crawler = (StackResourceSummaries ?? []).find(
      (r) => r.ResourceType === 'AWS::Lambda::Function' && r.LogicalResourceId?.toLowerCase().includes('crawler')
    );
    if (!crawler?.PhysicalResourceId) return res.status(404).json({ error: 'Crawler Lambda not found in stack' });
    // Get notifiers config from notify Lambda env vars
    const lambda = new LambdaClient({ region, credentials });
    const notifyFn = (StackResourceSummaries ?? []).find(
      (r) => r.ResourceType === 'AWS::Lambda::Function' && r.LogicalResourceId?.toLowerCase().includes('notify')
    );
    let notifiers: Record<string, any> = {};
    if (notifyFn?.PhysicalResourceId) {
      const fn = await lambda.send(new GetFunctionConfigurationCommand({ FunctionName: notifyFn.PhysicalResourceId }));
      try { notifiers = JSON.parse(fn.Environment?.Variables?.['NOTIFIERS'] ?? '{}'); } catch { /* */ }
    }
    const entries = Object.entries(notifiers);
    if (entries.length === 0) return res.status(400).json({ error: 'No notifiers config found in stack' });
    // Invoke crawler once per notifier (same payload as EventBridge)
    const results: InvokeResult[] = [];
    for (const [notifierName, notifier] of entries) {
      const r = await lambda.send(new InvokeCommand({
        FunctionName: crawler.PhysicalResourceId,
        InvocationType: 'RequestResponse',
        Payload: new TextEncoder().encode(JSON.stringify({ notifierName, notifier })),
      }));
      results.push({
        notifierName, statusCode: r.StatusCode, functionError: r.FunctionError,
        payload: r.Payload ? new TextDecoder().decode(r.Payload) : '',
      });
    }
    // A crawler exception still returns StatusCode 200, so report FunctionError as a failure
    const failure = crawlerFailure(results);
    if (failure) return res.status(502).json({ error: failure, functionName: crawler.PhysicalResourceId, results });
    res.json({ functionName: crawler.PhysicalResourceId, results });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// Bedrock model list (foundation models + CRIS inference profiles)
app.get('/api/bedrock/models', async (req, res) => {
  const profile = (req.query.profile as string) || 'default';
  const region = (req.query.region as string) || 'us-east-1';
  try {
    const bedrock = new BedrockClient({ region, credentials: fromIni({ profile }) });
    const [fmRes, ipRes] = await Promise.all([
      bedrock.send(new ListFoundationModelsCommand({ byOutputModality: 'TEXT', byInferenceType: 'ON_DEMAND' })),
      bedrock.send(new ListInferenceProfilesCommand({ typeEquals: 'SYSTEM_DEFINED' })),
    ]);
    const models = (fmRes.modelSummaries ?? [])
      .filter((m) => m.modelId && m.modelLifecycle?.status !== 'LEGACY')
      .map((m) => ({ modelId: m.modelId!, modelName: m.modelName!, provider: m.providerName!, type: 'foundation' as const }));
    const cris = (ipRes.inferenceProfileSummaries ?? [])
      .filter((p) => p.inferenceProfileId && p.status === 'ACTIVE')
      .map((p) => ({ modelId: p.inferenceProfileId!, modelName: p.inferenceProfileName!, provider: 'Cross-Region (CRIS)', type: 'cris' as const }));
    const all = [...cris, ...models].sort((a, b) => a.type.localeCompare(b.type) || a.provider.localeCompare(b.provider) || a.modelName.localeCompare(b.modelName));
    res.json(all);
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// Loopback only: the API uses your AWS credentials and has no authentication (see localOnly.ts)
app.listen(API_PORT, '127.0.0.1', () =>
  console.log(`API server: http://127.0.0.1:${API_PORT}\nOpen http://localhost:${UI_PORT} in your browser`)
);
