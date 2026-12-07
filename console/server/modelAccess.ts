// Checks that the Bedrock models a deploy uses can be called, and enables them with the
// deployer's consent. It follows deploy.sh ("Check the Bedrock models before anything is
// created"): GetFoundationModelAvailability is only a hint, because it can report AVAILABLE
// for a model this account has not subscribed to, so only a call that succeeds counts as
// enabled. Kept free of SDK imports so the root Jest suite can test it without
// console/node_modules; index.ts passes the SDK calls in as a ModelAccessApi.

import { GuardError } from './tenantGuard';

export interface Availability {
  agreement?: string;
  errorMessage?: string;
  authorization?: string;
  entitlement?: string;
  region?: string;
}

export interface Offer {
  token?: string;
  licenseUrl?: string;
}

// The AWS calls, made with the credentials of the selected profile in the model Region
export interface ModelAccessApi {
  availability(baseModelId: string): Promise<Availability>;
  // Resolves when the model answers, throws the SDK error otherwise
  converse(modelId: string): Promise<void>;
  offers(baseModelId: string): Promise<Offer[]>;
  createAgreement(baseModelId: string, offerToken: string): Promise<void>;
  sleep(ms: number): Promise<void>;
}

// enabled: a call succeeded. not-enabled: sold through AWS Marketplace and not enabled in
// this account yet (consent can enable it). denied: these credentials cannot use or enable
// it (an administrator has to act). error: the request is wrong (for example, the model
// ID). unchecked: throttled or unreachable after retries.
export type ModelStatus = 'enabled' | 'not-enabled' | 'denied' | 'error' | 'unchecked';

export interface ModelResult {
  modelId: string;
  baseModelId: string;
  status: ModelStatus;
  detail: string;
  licenseUrl?: string;
}

// enabled: every model can be called. consent: some models need the deployer's consent.
// request: an administrator has to enable some models. retry: some models could not be checked.
export type Outcome = 'enabled' | 'consent' | 'request' | 'retry';

export interface ModelSettings {
  region: string;
  // modelIds deployed for summaries
  modelIds: string[];
  // modelIds and each notifier's filter.modelIds (the topics check), once each
  checkIds: string[];
}

// Same characters as deploy.sh accepts; the length keeps a request small
const MODEL_ID = /^[A-Za-z0-9._:/-]{1,256}$/;
const REGION = /^[a-z]{2}(-[a-z]+)+-\d{1,2}$/;
const PROFILE = /^[A-Za-z0-9_.+@-]{1,128}$/;

export function isValidProfile(profile: unknown): profile is string {
  return typeof profile === 'string' && PROFILE.test(profile);
}

function idList(value: unknown, what: string): string[] {
  if (!Array.isArray(value) || value.length === 0 || !value.every((i) => typeof i === 'string' && MODEL_ID.test(i))) {
    throw new GuardError(`${what} must be a non-empty list of model IDs`, 400);
  }
  return value;
}

// The models a deploy uses: the context's modelIds and modelRegion, or the ones in cdk.json
// next to the console (the source the console uploads), and each notifier's filter.modelIds.
export function modelsToCheck(
  ctx: { modelRegion?: unknown; modelIds?: unknown; notifiers?: unknown },
  defaults: { modelRegion?: unknown; modelIds?: unknown },
): ModelSettings {
  const region = ctx.modelRegion || defaults.modelRegion || 'us-east-1';
  if (typeof region !== 'string' || !REGION.test(region)) throw new GuardError('modelRegion is not a Region name', 400);
  const modelIds = idList(ctx.modelIds ?? defaults.modelIds, 'modelIds');
  const ids = [...modelIds];
  const notifiers = ctx.notifiers && typeof ctx.notifiers === 'object' ? Object.entries(ctx.notifiers) : [];
  for (const [name, n] of notifiers) {
    const filterIds = (n as any)?.filter?.modelIds;
    if (filterIds !== undefined) ids.push(...idList(filterIds, `notifiers.${name}.filter.modelIds`));
  }
  return { region, modelIds, checkIds: [...new Set(ids)] };
}

// The foundation model ID behind a cross-Region inference profile ID
export function baseModelId(id: string): string {
  return /^(global|us|us-gov|eu|apac|jp|au|ca)\./.test(id) ? id.slice(id.indexOf('.') + 1) : id;
}

const RETRIED = new Set(['ThrottlingException', 'ServiceUnavailableException', 'InternalServerException', 'ModelNotReadyException']);

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 300);
}

function errorText(e: any): string {
  return oneLine(`${e?.name ?? 'Error'}: ${e?.message ?? e}`);
}

// One Converse call, with throttling, 5xx and connection errors retried (4 attempts)
async function callModel(api: ModelAccessApi, id: string): Promise<{ status: ModelStatus; detail: string }> {
  for (let attempt = 1; ; attempt++) {
    let e: any;
    try {
      await api.converse(id);
      return { status: 'enabled', detail: '' };
    } catch (err) {
      e = err;
    }
    const detail = errorText(e);
    if (e?.name === 'AccessDeniedException') {
      return { status: /marketplace/i.test(String(e?.message)) ? 'not-enabled' : 'denied', detail };
    }
    // An error with no HTTP status did not reach Bedrock (a connection or timeout error)
    const retried = RETRIED.has(e?.name) || e?.$metadata?.httpStatusCode === undefined || e.$metadata.httpStatusCode >= 500;
    if (!retried) return { status: 'error', detail };
    if (attempt >= 4) return { status: 'unchecked', detail };
    await api.sleep(attempt * 5000);
  }
}

// The availability hint first, then a call
async function probeModel(api: ModelAccessApi, id: string): Promise<ModelResult> {
  const base = baseModelId(id);
  const result = (status: ModelStatus, detail: string): ModelResult => ({ modelId: id, baseModelId: base, status, detail });
  let a: Availability = {};
  try {
    a = await api.availability(base);
  } catch { /* only a hint: the call below decides */ }
  if (a.agreement === 'NOT_AVAILABLE') return result('not-enabled', 'availability: NOT_AVAILABLE');
  if (a.agreement === 'ERROR') return result('denied', `agreement error: ${oneLine(a.errorMessage ?? '')}`);
  if (a.agreement === 'PENDING') return result('denied', 'agreement is being set up (PENDING); try again later');
  if (a.authorization === 'NOT_AUTHORIZED' || a.entitlement === 'NOT_AVAILABLE' || a.region === 'NOT_AVAILABLE') {
    return result('denied', `not available to this account or Region (authorization ${a.authorization}, entitlement ${a.entitlement}, Region ${a.region})`);
  }
  const { status, detail } = await callModel(api, id);
  return result(status, detail);
}

export function outcomeOf(models: ModelResult[]): Outcome {
  const has = (s: ModelStatus) => models.some((m) => m.status === s);
  if (has('error') || has('unchecked')) return 'retry';
  if (has('denied')) return 'request';
  return has('not-enabled') ? 'consent' : 'enabled';
}

// Checks every model. For a model that is not enabled, reads its offers: one public offer
// can be accepted here; several offers mean a private offer, which an administrator accepts
// (the public one would be billed at the public price). Offer tokens stay in `tokens` and
// are never returned to the browser.
async function inspect(api: ModelAccessApi, ids: string[]) {
  const models = await Promise.all(ids.map((id) => probeModel(api, id)));
  const tokens = new Map<string, string>();
  await Promise.all(models.filter((m) => m.status === 'not-enabled').map(async (m) => {
    let offers: Offer[];
    try {
      offers = await api.offers(m.baseModelId);
    } catch (e) {
      m.status = 'denied';
      m.detail = `cannot read its offers: ${errorText(e)}`;
      return;
    }
    if (offers.length !== 1 || !offers[0].token) {
      m.status = 'denied';
      m.detail = `${offers.length} offers (a private offer may exist)`;
      return;
    }
    tokens.set(m.modelId, offers[0].token);
    if (offers[0].licenseUrl) m.licenseUrl = offers[0].licenseUrl;
  }));
  return { models, tokens };
}

export async function checkModels(api: ModelAccessApi, ids: string[]): Promise<ModelResult[]> {
  return (await inspect(api, ids)).models;
}

// Enables the models that need consent: an agreement with the model's one public offer,
// then calls until the model answers (calls can be denied for about 2 minutes after the
// agreement). Models are checked again first, so a stale page cannot enable anything else.
export async function enableModels(api: ModelAccessApi, ids: string[]): Promise<ModelResult[]> {
  const { models, tokens } = await inspect(api, ids);
  if (outcomeOf(models) !== 'consent') return models;
  await Promise.all(models.filter((m) => m.status === 'not-enabled').map(async (m) => {
    const token = tokens.get(m.modelId)!;
    try {
      await api.createAgreement(m.baseModelId, token);
    } catch (e) {
      m.status = 'denied';
      m.detail = `cannot enable it: ${errorText(e).split(token).join('<offer token>')}`;
      return;
    }
    let r = await callModel(api, m.modelId);
    for (let attempt = 1; r.status === 'not-enabled' && attempt < 18; attempt++) {
      await api.sleep(10000);
      r = await callModel(api, m.modelId);
    }
    m.status = r.status === 'enabled' ? 'enabled' : 'denied';
    m.detail = r.status === 'enabled' ? '' : `enabled, but the call still fails: ${r.detail}`;
  }));
  return models;
}

export function statusLabel(m: Pick<ModelResult, 'status' | 'detail'>): string {
  switch (m.status) {
    case 'enabled': return 'enabled';
    case 'not-enabled': return 'not enabled yet';
    case 'denied': return `cannot be used: ${m.detail}`;
    case 'error': return `error: ${m.detail}`;
    default: return `could not check: ${m.detail}`;
  }
}

// The request for an administrator, the same as deploy.sh writes
export function accessRequest(a: { accountId: string; callerArn: string; region: string; models: ModelResult[]; now: Date }): string {
  const open = a.models.filter((m) => m.status !== 'enabled');
  const commands = open.flatMap((m) => [
    `TOKEN=$(aws bedrock list-foundation-model-agreement-offers --region ${a.region} \\`,
    `  --model-id ${m.baseModelId} --offer-type ALL --query 'offers[0].offerToken' --output text)`,
    `aws bedrock create-foundation-model-agreement --region ${a.region} --model-id ${m.baseModelId} --offer-token "$TOKEN"`,
    `aws bedrock-runtime converse --region ${a.region} --model-id ${m.modelId} \\`,
    `  --messages '[{"role":"user","content":[{"text":"Reply with OK."}]}]'`,
  ]);
  return [
    '# Request to enable Amazon Bedrock models (Whats New Summary Notifier)',
    '',
    `Account: ${a.accountId}    Model Region: ${a.region}`,
    `Requested by: ${a.callerArn}`,
    `Created: ${a.now.toISOString().slice(0, 16).replace('T', ' ')} UTC`,
    '',
    '| Model ID (as configured) | Base model ID | Status |',
    '|---|---|---|',
    ...open.map((m) => `| ${m.modelId} | ${m.baseModelId} | ${statusLabel(m).replace(/\|/g, '/')} |`),
    '',
    'License terms: https://aws.amazon.com/legal/bedrock/third-party-models/',
    'Pricing: usage-based (https://aws.amazon.com/bedrock/pricing/). The subscription itself has no fee.',
    'Marketplace product IDs: see the model cards (https://docs.aws.amazon.com/bedrock/latest/userguide/model-cards.html).',
    '',
    '## What we ask (one of these)',
    '',
    'A. Enable the models with your own credentials in this account and Region:',
    '   open each model in the Amazon Bedrock console playground and send one message, or run',
    '',
    '```bash',
    ...commands,
    '```',
    '',
    'B. Give the requester\'s role permission to subscribe through Amazon Bedrock',
    '   ("For administrators" in DEPLOY.md), and add the role to the exception of any',
    '   service control policy that denies aws-marketplace:Subscribe.',
    'C. Subscribe from the management account and share the subscription with this account',
    '   through AWS License Manager (https://docs.aws.amazon.com/bedrock/latest/userguide/managed-entitlements.html).',
    '',
    '## After the models are enabled (requester)',
    '',
    'Choose **Check models** under Model access in the Management Console (or run',
    '`bash deploy.sh --check-models-only` with the same options). When every model is',
    'enabled, deploy.',
    '',
  ].join('\n');
}

// ─── Route handlers (index.ts maps them to Express routes) ───

export interface ModelAccessDeps {
  api(profile: string, region: string): ModelAccessApi;
  identity(profile: string): Promise<{ accountId: string; arn: string }>;
  // modelRegion and modelIds in cdk.json next to the console
  defaults(): { modelRegion?: unknown; modelIds?: unknown };
  now(): Date;
}

export interface RouteResult {
  status: number;
  body: Record<string, unknown>;
}

// The body holds the profile and the deploy dialog's CDK context (the GUI or JSON editor)
function readBody(body: any, defaults: { modelRegion?: unknown; modelIds?: unknown }): { profile: string; settings: ModelSettings } {
  const profile = body?.profile ?? 'default';
  if (!isValidProfile(profile)) throw new GuardError('profile is not a profile name', 400);
  const ctx = body?.cdkContext ?? {};
  if (typeof ctx !== 'object' || ctx === null || Array.isArray(ctx)) throw new GuardError('cdkContext must be an object', 400);
  return { profile, settings: modelsToCheck(ctx, defaults) };
}

async function respond(deps: ModelAccessDeps, body: any, run: (api: ModelAccessApi, ids: string[]) => Promise<ModelResult[]>): Promise<RouteResult> {
  try {
    const { profile, settings } = readBody(body, deps.defaults());
    const { accountId, arn } = await deps.identity(profile);
    const models = await run(deps.api(profile, settings.region), settings.checkIds);
    const outcome = outcomeOf(models);
    const request = outcome === 'request'
      ? accessRequest({ accountId, callerArn: arn, region: settings.region, models, now: deps.now() })
      : undefined;
    return { status: 200, body: { accountId, callerArn: arn, region: settings.region, models, outcome, request } };
  } catch (e: any) {
    return { status: e instanceof GuardError ? e.status : 500, body: { error: e?.message ?? String(e) } };
  }
}

// POST /api/bedrock/model-access/check: calls each model once (a call can start the
// automatic subscription of a model this account has not used, as the Bedrock console does)
export function checkHandler(deps: ModelAccessDeps, body: any): Promise<RouteResult> {
  return respond(deps, body, checkModels);
}

// POST /api/bedrock/model-access/enable: accepts the terms only when the body says so
export async function enableHandler(deps: ModelAccessDeps, body: any): Promise<RouteResult> {
  if (body?.acceptTerms !== true) {
    return { status: 400, body: { error: 'acceptTerms must be true: enabling a model accepts its license terms' } };
  }
  const result = await respond(deps, body, enableModels);
  if (result.status === 200) result.body.acceptedAt = deps.now().toISOString();
  return result;
}

// Stops a deploy before anything is created when a model cannot be called
export async function assertModelsEnabled(api: ModelAccessApi, settings: ModelSettings): Promise<void> {
  const models = await checkModels(api, settings.checkIds);
  const open = models.filter((m) => m.status !== 'enabled');
  if (open.length === 0) return;
  throw new GuardError(
    `Bedrock models in ${settings.region} cannot be called yet: ${open.map((m) => `${m.modelId} (${statusLabel(m)})`).join('; ')}. ` +
    'Check them under Model access in the deploy dialog. Nothing was created.',
    409,
  );
}
