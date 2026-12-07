import * as fs from 'fs';
import * as path from 'path';
import { isLocalRequest, jsonOnly, localOnly } from '../console/server/localOnly';
import {
  assertModelsEnabled, baseModelId, checkHandler, checkModels, enableHandler, modelsToCheck, outcomeOf,
  type ModelAccessApi, type ModelAccessDeps,
} from '../console/server/modelAccess';
import { GuardError } from '../console/server/tenantGuard';

const SONNET = 'global.anthropic.claude-sonnet-5-5';
const HAIKU = 'global.anthropic.claude-haiku-5-5';
const TOKEN = 'secret-offer-token-123';

const awsError = (name: string, message: string, httpStatusCode: number | undefined = 400) =>
  Object.assign(new Error(message), { name, $metadata: { httpStatusCode } });
const MARKETPLACE_DENIED = awsError(
  'AccessDeniedException',
  'Model access is denied due to IAM user or service role is not authorized to perform the required AWS Marketplace actions (aws-marketplace:ViewSubscriptions, aws-marketplace:Subscribe) to enable access to this model.',
  403,
);

// A stub of the AWS calls: `converse` answers per model, in order (the last answer repeats)
function stubApi(opts: {
  availability?: Record<string, string>;
  converse?: Record<string, (Error | null)[]>;
  offers?: { token?: string; licenseUrl?: string }[] | Error;
  create?: Error;
} = {}) {
  const calls: string[] = [];
  const seen: Record<string, number> = {};
  const api: ModelAccessApi = {
    availability: async (id) => {
      calls.push(`availability ${id}`);
      return { agreement: opts.availability?.[id] ?? 'AVAILABLE', authorization: 'AUTHORIZED', entitlement: 'AVAILABLE', region: 'AVAILABLE' };
    },
    converse: async (id) => {
      calls.push(`converse ${id}`);
      const answers = opts.converse?.[id] ?? [null];
      const n = seen[id] ?? 0;
      seen[id] = n + 1;
      const e = answers[Math.min(n, answers.length - 1)];
      if (e) throw e;
    },
    offers: async (id) => {
      calls.push(`offers ${id}`);
      if (opts.offers instanceof Error) throw opts.offers;
      return opts.offers ?? [{ token: TOKEN, licenseUrl: 'https://example.com/eula' }];
    },
    createAgreement: async (id, token) => {
      calls.push(`create ${id} ${token}`);
      if (opts.create) throw opts.create;
    },
    sleep: async (ms) => { calls.push(`sleep ${ms}`); },
  };
  return { api, calls };
}

function deps(api: ModelAccessApi): ModelAccessDeps & { regions: string[] } {
  const regions: string[] = [];
  return {
    regions,
    api: (_profile, region) => { regions.push(region); return api; },
    identity: async () => ({ accountId: '123456789012', arn: 'arn:aws:sts::123456789012:assumed-role/Developer/alice' }),
    defaults: () => ({ modelRegion: 'us-east-1', modelIds: [SONNET, HAIKU] }),
    now: () => new Date('2026-12-07T13:40:00Z'),
  };
}

describe('modelsToCheck', () => {
  test('uses cdk.json when the context has no models, and adds each filter.modelIds once', () => {
    const s = modelsToCheck(
      { notifiers: { a: { filter: { topics: ['x'], modelIds: [HAIKU, 'us.amazon.nova-lite-v1:0'] } }, b: {} } },
      { modelRegion: 'us-west-2', modelIds: [SONNET, HAIKU] },
    );
    expect(s).toEqual({ region: 'us-west-2', modelIds: [SONNET, HAIKU], checkIds: [SONNET, HAIKU, 'us.amazon.nova-lite-v1:0'] });
  });

  test('the context overrides cdk.json', () => {
    expect(modelsToCheck({ modelRegion: 'ap-northeast-1', modelIds: [HAIKU] }, { modelIds: [SONNET] }))
      .toEqual({ region: 'ap-northeast-1', modelIds: [HAIKU], checkIds: [HAIKU] });
  });

  test.each([
    [{ modelIds: ['bad id'] }],
    [{ modelIds: [] }],
    [{ modelIds: 'x' }],
    [{ modelRegion: 'us-east-1; rm -rf /', modelIds: [SONNET] }],
    [{ modelIds: [SONNET], notifiers: { a: { filter: { modelIds: ['$(id)'] } } } }],
  ])('rejects a bad model ID or Region with 400: %j', (ctx) => {
    expect(() => modelsToCheck(ctx, {})).toThrow(GuardError);
    try { modelsToCheck(ctx, {}); } catch (e) { expect((e as GuardError).status).toBe(400); }
  });

  test('baseModelId drops the inference profile prefix', () => {
    expect(baseModelId(SONNET)).toBe('anthropic.claude-sonnet-5-5');
    expect(baseModelId('us.amazon.nova-lite-v1:0')).toBe('amazon.nova-lite-v1:0');
    expect(baseModelId('anthropic.claude-haiku-5-5')).toBe('anthropic.claude-haiku-5-5');
  });
});

describe('checkModels', () => {
  test('a model that answers is enabled', async () => {
    const { api } = stubApi();
    const models = await checkModels(api, [SONNET]);
    expect(models).toEqual([{ modelId: SONNET, baseModelId: 'anthropic.claude-sonnet-5-5', status: 'enabled', detail: '' }]);
    expect(outcomeOf(models)).toBe('enabled');
  });

  test('AVAILABLE is not trusted: a Marketplace AccessDenied on the call means not enabled yet', async () => {
    const { api, calls } = stubApi({ converse: { [HAIKU]: [MARKETPLACE_DENIED] } });
    const models = await checkModels(api, [SONNET, HAIKU]);
    expect(models[1]).toMatchObject({ status: 'not-enabled', licenseUrl: 'https://example.com/eula' });
    expect(outcomeOf(models)).toBe('consent');
    expect(calls).toContain('offers anthropic.claude-haiku-5-5');
    expect(calls.some((c) => c.startsWith('create'))).toBe(false);
    expect(JSON.stringify(models)).not.toContain(TOKEN);
  });

  test('NOT_AVAILABLE is not enabled without a call', async () => {
    const { api, calls } = stubApi({ availability: { 'anthropic.claude-haiku-5-5': 'NOT_AVAILABLE' } });
    const models = await checkModels(api, [HAIKU]);
    expect(models[0].status).toBe('not-enabled');
    expect(calls).not.toContain(`converse ${HAIKU}`);
  });

  test('an AccessDenied that is not about Marketplace asks for an administrator', async () => {
    const { api } = stubApi({ converse: { [HAIKU]: [awsError('AccessDeniedException', 'not authorized to perform bedrock:InvokeModel', 403)] } });
    const models = await checkModels(api, [HAIKU]);
    expect(models[0].status).toBe('denied');
    expect(outcomeOf(models)).toBe('request');
  });

  test('several offers (a private offer) ask for an administrator', async () => {
    const { api } = stubApi({ converse: { [HAIKU]: [MARKETPLACE_DENIED] }, offers: [{ token: 'a' }, { token: 'b' }] });
    const models = await checkModels(api, [HAIKU]);
    expect(models[0]).toMatchObject({ status: 'denied', detail: '2 offers (a private offer may exist)' });
  });

  test('throttling is retried', async () => {
    const throttled = awsError('ThrottlingException', 'Too many requests', 429);
    const { api, calls } = stubApi({ converse: { [SONNET]: [throttled, throttled, null] } });
    expect((await checkModels(api, [SONNET]))[0].status).toBe('enabled');
    expect(calls.filter((c) => c === `converse ${SONNET}`)).toHaveLength(3);
    expect(calls).toContain('sleep 5000');
  });

  test('throttling on every attempt leaves the model unchecked', async () => {
    const { api } = stubApi({ converse: { [SONNET]: [awsError('ThrottlingException', 'Too many requests', 429)] } });
    const models = await checkModels(api, [SONNET]);
    expect(models[0].status).toBe('unchecked');
    expect(outcomeOf(models)).toBe('retry');
  });

  test('a wrong model ID is an error, not retried', async () => {
    const { api, calls } = stubApi({ converse: { [SONNET]: [awsError('ValidationException', 'The provided model identifier is invalid.')] } });
    expect((await checkModels(api, [SONNET]))[0].status).toBe('error');
    expect(calls.filter((c) => c === `converse ${SONNET}`)).toHaveLength(1);
  });
});

describe('enableHandler', () => {
  const body = { profile: 'dev', cdkContext: { modelIds: [HAIKU] } };

  test.each([[undefined], ['true'], [1], [false]])('returns 400 without calling AWS when acceptTerms is %j', async (acceptTerms) => {
    const { api, calls } = stubApi({ converse: { [HAIKU]: [MARKETPLACE_DENIED] } });
    const r = await enableHandler(deps(api), { ...body, acceptTerms });
    expect(r.status).toBe(400);
    expect(calls).toEqual([]);
  });

  test('with acceptTerms, makes the agreement and calls until the model answers', async () => {
    const { api, calls } = stubApi({ converse: { [HAIKU]: [MARKETPLACE_DENIED, MARKETPLACE_DENIED, null] } });
    const r = await enableHandler(deps(api), { ...body, acceptTerms: true });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ outcome: 'enabled', acceptedAt: '2026-12-07T13:40:00.000Z' });
    expect(calls).toContain(`create anthropic.claude-haiku-5-5 ${TOKEN}`);
    expect(calls).toContain('sleep 10000');
    expect(JSON.stringify(r.body)).not.toContain(TOKEN);
  });

  test('a failed agreement asks for an administrator and does not show the offer token', async () => {
    const { api } = stubApi({
      converse: { [HAIKU]: [MARKETPLACE_DENIED] },
      create: awsError('AccessDeniedException', `User is not authorized to perform aws-marketplace:Subscribe with offer ${TOKEN}`, 403),
    });
    const r = await enableHandler(deps(api), { ...body, acceptTerms: true });
    expect(r.body.outcome).toBe('request');
    expect(JSON.stringify(r.body)).not.toContain(TOKEN);
    expect(String(r.body.request)).toContain('anthropic.claude-haiku-5-5');
  });

  test('makes no agreement when another model needs an administrator', async () => {
    const { api, calls } = stubApi({
      converse: { [HAIKU]: [MARKETPLACE_DENIED], [SONNET]: [awsError('AccessDeniedException', 'explicit deny', 403)] },
    });
    const r = await enableHandler(deps(api), { profile: 'dev', cdkContext: { modelIds: [SONNET, HAIKU] }, acceptTerms: true });
    expect(r.body.outcome).toBe('request');
    expect(calls.some((c) => c.startsWith('create'))).toBe(false);
  });
});

describe('checkHandler', () => {
  test('writes the request for an administrator with the account, Region and models', async () => {
    const { api } = stubApi({ converse: { [HAIKU]: [awsError('AccessDeniedException', 'explicit deny in a service control policy', 403)] } });
    const d = deps(api);
    const r = await checkHandler(d, { profile: 'dev', cdkContext: { modelRegion: 'us-west-2' } });
    expect(r.status).toBe(200);
    expect(d.regions).toEqual(['us-west-2']);
    const request = String(r.body.request);
    expect(request).toContain('Account: 123456789012    Model Region: us-west-2');
    expect(request).toContain(`| ${HAIKU} | anthropic.claude-haiku-5-5 | cannot be used:`);
    expect(request).not.toContain(SONNET);
    expect(request).toContain('bash deploy.sh --check-models-only');
  });

  test.each([[{ profile: '../x y' }], [{ profile: 'dev', cdkContext: [] }], [{ profile: 'dev', cdkContext: { modelIds: ['a b'] } }]])(
    'returns 400 for bad input without calling AWS: %j', async (b) => {
      const { api, calls } = stubApi();
      expect((await checkHandler(deps(api), b)).status).toBe(400);
      expect(calls).toEqual([]);
    });
});

test('assertModelsEnabled stops the deploy with 409 when a model is not enabled', async () => {
  const { api } = stubApi({ converse: { [HAIKU]: [MARKETPLACE_DENIED] } });
  await expect(assertModelsEnabled(api, { region: 'us-east-1', modelIds: [HAIKU], checkIds: [HAIKU] }))
    .rejects.toMatchObject({ status: 409, message: expect.stringContaining(`${HAIKU} (not enabled yet)`) });
  await expect(assertModelsEnabled(stubApi().api, { region: 'us-east-1', modelIds: [SONNET], checkIds: [SONNET] })).resolves.toBeUndefined();
});

describe('only the local UI reaches the model access routes', () => {
  // Runs the middleware the routes use, then the handler, as Express would
  async function request(headers: Record<string, string>, api: ModelAccessApi) {
    let status = 200;
    let body: unknown;
    const res = { status: (s: number) => { status = s; return { json: (b: unknown) => { body = b; } }; } };
    for (const mw of [localOnly, jsonOnly]) {
      let next = false;
      mw({ headers }, res, () => { next = true; });
      if (!next) return { status, body };
    }
    const r = await enableHandler(deps(api), { profile: 'dev', cdkContext: { modelIds: [HAIKU] }, acceptTerms: true });
    return { status: r.status, body: r.body };
  }
  const local = { host: 'localhost:5173', origin: 'http://localhost:5173', 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' };

  test('the UI on localhost:5173 can enable a model', async () => {
    const { api, calls } = stubApi({ converse: { [HAIKU]: [MARKETPLACE_DENIED, null] } });
    expect((await request(local, api)).status).toBe(200);
    expect(calls.some((c) => c.startsWith('create'))).toBe(true);
  });

  test.each([
    ['another site', { ...local, origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' }, 403],
    ['another site without an Origin header', { host: 'localhost:3456', 'sec-fetch-site': 'cross-site', 'content-type': 'application/json' }, 403],
    ['another local port', { ...local, origin: 'http://localhost:8080', 'sec-fetch-site': 'same-site' }, 403],
    ['a rebinding host name', { ...local, host: 'evil.example:3456' }, 403],
    ['a form post', { ...local, 'content-type': 'text/plain' }, 415],
  ])('%s cannot start a subscription', async (_name, headers, expected) => {
    const { api, calls } = stubApi({ converse: { [HAIKU]: [MARKETPLACE_DENIED, null] } });
    expect((await request(headers, api)).status).toBe(expected);
    expect(calls).toEqual([]);
  });

  test('a direct request from curl on this machine passes', () => {
    expect(isLocalRequest({ host: '127.0.0.1:3456' })).toBe(true);
  });
});

test('a deploy and an update check the models before they upload the source', () => {
  const src = fs.readFileSync(path.join(__dirname, '../console/server/index.ts'), 'utf-8');
  for (const route of ["app.post('/api/deploy',", "app.post('/api/deploy/update',"]) {
    const body = src.slice(src.indexOf(route));
    const check = body.indexOf('checkDeployModels(');
    expect(check).toBeGreaterThan(0);
    expect(check).toBeLessThan(body.indexOf('prepareSource('));
  }
});
