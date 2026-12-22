import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// deploy.sh runs against a stub `aws`: each rule answers the calls whose arguments contain all
// of its `match` words, with its responses in order (the last one repeats). Every call is logged.
interface Response {
  code?: number;
  stdout?: string;
  stderr?: string;
}
interface Rule {
  match: string[];
  responses: Response[];
}

const STUB = `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.STUB_LOG, JSON.stringify(args) + '\\n');
const rules = JSON.parse(fs.readFileSync(process.env.STUB_RULES, 'utf-8'));
const state = fs.existsSync(process.env.STUB_STATE) ? JSON.parse(fs.readFileSync(process.env.STUB_STATE, 'utf-8')) : {};
const i = rules.findIndex((r) => r.match.every((m) => args.includes(m)));
if (i < 0) process.exit(0);
const n = state[i] ?? 0;
state[i] = n + 1;
fs.writeFileSync(process.env.STUB_STATE, JSON.stringify(state));
const r = rules[i].responses[Math.min(n, rules[i].responses.length - 1)];
process.stdout.write(r.stdout ?? '');
process.stderr.write(r.stderr ?? '');
process.exit(r.code ?? 0);
`;

const ACCOUNT = '123456789012';
const DEFAULT_IDS = ['global.anthropic.claude-sonnet-5-6', 'global.anthropic.claude-sonnet-5-5', 'global.anthropic.claude-haiku-5-5'];
const HAIKU = 'global.anthropic.claude-haiku-5-5';
const ok = (stdout = ''): Response => ({ stdout });
const awsError = (code: string, message: string, operation = 'Converse'): Response => ({
  code: 254,
  stderr: `\nAn error occurred (${code}) when calling the ${operation} operation: ${message}\n`,
});
const MARKETPLACE_DENIED = awsError(
  'AccessDeniedException',
  'Model access is denied due to IAM user or service role is not authorized to perform the required AWS Marketplace actions (aws-marketplace:ViewSubscriptions, aws-marketplace:Subscribe) to enable access to this model.'
);

const DEFAULT_RULES: Rule[] = [
  { match: ['sts', 'get-caller-identity'], responses: [ok(`${ACCOUNT}\tarn:aws:sts::${ACCOUNT}:assumed-role/Developer/alice\n`)] },
  { match: ['--version'], responses: [ok('aws-cli/2.31.4 Python/3.13.7 Linux/6.1 exe/x86_64.amzn.2023\n')] },
  { match: ['get-foundation-model-availability'], responses: [ok('AVAILABLE\tAUTHORIZED\tAVAILABLE\tAVAILABLE\tNone\n')] },
  { match: ['bedrock-runtime', 'converse'], responses: [ok('end_turn\n')] },
  { match: ['list-foundation-model-agreement-offers'], responses: [ok('1\toffer-token-1\thttps://example.com/eula\n')] },
  { match: ['create-foundation-model-agreement'], responses: [ok('{}\n')] },
  { match: ['iam', 'create-role'], responses: [ok(`arn:aws:iam::${ACCOUNT}:role/whats-new-summary-notifier-role\n`)] },
  { match: ['codebuild', 'start-build'], responses: [ok('whats-new-summary-notifier:build-1\n')] },
  { match: ['codebuild', 'batch-get-builds'], responses: [ok('SUCCEEDED\n')] },
  { match: ['logs', 'get-log-events'], responses: [ok('{"events":[],"nextForwardToken":""}')] },
];

interface Result {
  status: number | null;
  stdout: string;
  calls: string[][];
  cwd: string;
}

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

function run(rules: Rule[], args: string[], input?: string): Result {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wnsn-model-check-'));
  dirs.push(dir);
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'aws'), STUB, { mode: 0o755 });
  // The waits in deploy.sh (retries, IAM propagation, build polling) return at once
  fs.writeFileSync(path.join(bin, 'sleep'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'rules.json'), JSON.stringify([...rules, ...DEFAULT_RULES]));
  const log = path.join(dir, 'calls.log');
  const r = spawnSync('bash', [path.join(__dirname, '..', 'deploy.sh'), ...args], {
    cwd: dir,
    encoding: 'utf-8',
    input,
    env: {
      PATH: `${bin}:${process.env.PATH ?? ''}`,
      AWS_CONFIG_FILE: '/nonexistent',
      AWS_SHARED_CREDENTIALS_FILE: '/nonexistent',
      STUB_LOG: log,
      STUB_RULES: path.join(dir, 'rules.json'),
      STUB_STATE: path.join(dir, 'state.json'),
    },
  });
  const calls = fs.existsSync(log)
    ? fs
        .readFileSync(log, 'utf-8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as string[])
    : [];
  return { status: r.status, stdout: r.stdout + r.stderr, calls, cwd: dir };
}

const deployArgs = ['--non-interactive', '--webhook-url', 'https://hooks.slack.com/services/T/B/x'];
const isCall = (c: string[], ...words: string[]) => words.every((w) => c.includes(w));
const callsOf = (r: Result, ...words: string[]) => r.calls.filter((c) => isCall(c, ...words));
const modelOf = (c: string[]) => c[c.indexOf('--model-id') + 1];
const firstIndex = (r: Result, ...words: string[]) => r.calls.findIndex((c) => isCall(c, ...words));
const createdAnything = (r: Result) => r.calls.some((c) => ['ssm', 'iam', 'codebuild'].includes(c[0]));
const requestFiles = (r: Result) => fs.readdirSync(r.cwd).filter((f) => f.startsWith('model-access-request-'));

function configFile(content: unknown): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wnsn-config-'));
  dirs.push(dir);
  const file = path.join(dir, 'tenant.json');
  fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  return file;
}

function deployedContext(r: Result): Record<string, unknown> {
  const build = callsOf(r, 'codebuild', 'start-build')[0];
  const overrides = JSON.parse(build[build.indexOf('--environment-variables-override') + 1]) as { name: string; value: string }[];
  return JSON.parse(overrides.find((o) => o.name === 'CDK_CONTEXT_JSON')!.value);
}

describe('deploy.sh Bedrock model check', () => {
  test('enabled models: each is called once, then the checked list is deployed', () => {
    const r = run([], deployArgs);
    expect(r.status).toBe(0);
    expect(callsOf(r, 'converse').map(modelOf)).toEqual(DEFAULT_IDS);
    expect(callsOf(r, 'create-foundation-model-agreement')).toHaveLength(0);
    expect(firstIndex(r, 'ssm', 'put-parameter')).toBeGreaterThan(firstIndex(r, 'converse'));
    expect(deployedContext(r)).toMatchObject({ modelIds: DEFAULT_IDS, modelRegion: 'us-east-1' });
    expect(requestFiles(r)).toEqual([]);
  });

  test('--model-ids is the list checked and deployed', () => {
    const r = run([], [...deployArgs, '--model-ids', 'us.openai.gpt-6.1-sol,global.anthropic.claude-haiku-5-5']);
    expect(r.status).toBe(0);
    expect(callsOf(r, 'converse').map(modelOf)).toEqual(['us.openai.gpt-6.1-sol', HAIKU]);
    expect(callsOf(r, 'get-foundation-model-availability').map(modelOf)).toEqual(['openai.gpt-6.1-sol', 'anthropic.claude-haiku-5-5']);
    expect(deployedContext(r)).toMatchObject({ modelIds: ['us.openai.gpt-6.1-sol', HAIKU] });
  });

  describe('--config file modelIds', () => {
    const FILE_IDS = ['us.openai.gpt-6.1-sol', HAIKU];

    test('the file modelIds are checked and deployed', () => {
      const r = run([], [...deployArgs, '--config', configFile({ tenant: 'team', modelIds: FILE_IDS })]);
      expect(r.status).toBe(0);
      expect(callsOf(r, 'converse').map(modelOf)).toEqual(FILE_IDS);
      expect(deployedContext(r)).toMatchObject({ modelIds: FILE_IDS, modelRegion: 'us-east-1' });
    });

    test('--model-ids wins over the file', () => {
      const file = configFile({ modelIds: FILE_IDS });
      const r = run([], [...deployArgs, '--config', file, '--model-ids', 'global.anthropic.claude-sonnet-5']);
      expect(r.status).toBe(0);
      expect(callsOf(r, 'converse').map(modelOf)).toEqual(['global.anthropic.claude-sonnet-5']);
      expect(deployedContext(r)).toMatchObject({ modelIds: ['global.anthropic.claude-sonnet-5'] });
    });

    test('a file without modelIds uses cdk.json', () => {
      const r = run([], [...deployArgs, '--config', configFile({ tenant: 'team' })]);
      expect(r.status).toBe(0);
      expect(callsOf(r, 'converse').map(modelOf)).toEqual(DEFAULT_IDS);
      expect(deployedContext(r)).toMatchObject({ modelIds: DEFAULT_IDS });
    });

    test.each([
      ['a string', { modelIds: HAIKU }],
      ['an empty list', { modelIds: [] }],
      ['a list with a non-string', { modelIds: [HAIKU, 1] }],
      ['an ID that is not a model ID', { modelIds: ['a b'] }],
    ])('modelIds that is %s stops with exit 1 before any AWS call', (_, content) => {
      const r = run([], [...deployArgs, '--config', configFile(content)]);
      expect(r.status).toBe(1);
      expect(r.stdout).toMatch(/modelIds must be a non-empty list of model IDs \(from .*tenant\.json\)|Not a model ID/);
      expect(r.calls).toEqual([]);
    });

    test('a file that is not JSON stops with exit 1 before any AWS call', () => {
      const r = run([], [...deployArgs, '--config', configFile('{ not json')]);
      expect(r.status).toBe(1);
      expect(r.calls).toEqual([]);
    });

    test('--skip-model-check still deploys the file modelIds', () => {
      const r = run([], [...deployArgs, '--config', configFile({ modelIds: FILE_IDS }), '--skip-model-check']);
      expect(r.status).toBe(0);
      expect(callsOf(r, 'converse')).toHaveLength(0);
      expect(deployedContext(r)).toMatchObject({ modelIds: FILE_IDS });
    });
  });

  test('an ID that is not a model ID stops before any AWS call', () => {
    const r = run([], [...deployArgs, '--model-ids', 'a b']);
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/Not a model ID/);
    expect(r.calls).toEqual([]);
  });

  test('not enabled, with --accept-model-terms: enables it with the public offer and calls it again', () => {
    const r = run([{ match: ['converse', HAIKU], responses: [MARKETPLACE_DENIED, MARKETPLACE_DENIED, ok('end_turn\n')] }], [...deployArgs, '--accept-model-terms']);
    expect(r.status).toBe(0);
    const create = callsOf(r, 'create-foundation-model-agreement');
    expect(create).toHaveLength(1);
    expect(modelOf(create[0])).toBe('anthropic.claude-haiku-5-5');
    expect(create[0][create[0].indexOf('--offer-token') + 1]).toBe('offer-token-1');
    expect(callsOf(r, 'list-foundation-model-agreement-offers')[0]).toEqual(expect.arrayContaining(['--offer-type', 'ALL']));
    // denied, then after the agreement denied once more while it is set up, then enabled
    expect(callsOf(r, 'converse', HAIKU)).toHaveLength(3);
    expect(r.stdout).toMatch(/Accepted by arn:aws:sts::123456789012:assumed-role\/Developer\/alice/);
    expect(r.stdout).toMatch(/--check-models-only with the same options after 15 minutes/);
    expect(firstIndex(r, 'ssm', 'put-parameter')).toBeGreaterThan(firstIndex(r, 'create-foundation-model-agreement'));
  });

  test('not enabled, no flag, non-interactive: stops with exit 3 and writes the request', () => {
    const r = run([{ match: ['converse', HAIKU], responses: [MARKETPLACE_DENIED] }], deployArgs);
    expect(r.status).toBe(3);
    expect(r.stdout).toMatch(/pass --accept-model-terms/);
    expect(callsOf(r, 'create-foundation-model-agreement')).toHaveLength(0);
    expect(createdAnything(r)).toBe(false);
    const files = requestFiles(r);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^model-access-request-123456789012-\d{8}\.md$/);
    const request = fs.readFileSync(path.join(r.cwd, files[0]), 'utf-8');
    expect(request).toContain(`| ${HAIKU} | anthropic.claude-haiku-5-5 | not enabled yet |`);
    expect(request).not.toContain('claude-sonnet-5-5');
    expect(request).toContain('--model-id anthropic.claude-haiku-5-5 --offer-type ALL');
  });

  test('NOT_AVAILABLE: asks for consent before calling the model', () => {
    const r = run([{ match: ['get-foundation-model-availability', 'anthropic.claude-haiku-5-5'], responses: [ok('NOT_AVAILABLE\tAUTHORIZED\tAVAILABLE\tAVAILABLE\tNone\n')] }], deployArgs);
    expect(r.status).toBe(3);
    expect(callsOf(r, 'converse', HAIKU)).toHaveLength(0);
  });

  test.each([
    ['accept\n', 0, 1],
    ['\n', 3, 0],
  ])('not enabled, interactive answer %j: exit %d', (answer, status, creates) => {
    // tenant, destination, language and alarm email take their defaults; the URL is given
    const r = run([{ match: ['converse', HAIKU], responses: [MARKETPLACE_DENIED, ok('end_turn\n')] }], ['--webhook-url', 'https://hooks.slack.com/services/T/B/x'], `\n\n\n\n${answer}`);
    expect(r.status).toBe(status);
    // read -p prints its prompt only to a terminal, so the line before it is checked
    expect(r.stdout).toMatch(/Accept only if you may agree to these terms/);
    expect(r.stdout).toContain('License: https://example.com/eula');
    expect(callsOf(r, 'create-foundation-model-agreement')).toHaveLength(creates);
  });

  test('no permission to subscribe: the agreement is denied, exit 4 with the request', () => {
    const r = run(
      [
        { match: ['converse', HAIKU], responses: [MARKETPLACE_DENIED] },
        {
          match: ['create-foundation-model-agreement'],
          responses: [awsError('AccessDeniedException', 'with an explicit deny in a service control policy', 'CreateFoundationModelAgreement')],
        },
      ],
      [...deployArgs, '--accept-model-terms']
    );
    expect(r.status).toBe(4);
    expect(createdAnything(r)).toBe(false);
    const request = fs.readFileSync(path.join(r.cwd, requestFiles(r)[0]), 'utf-8');
    expect(request).toContain('Requested by: arn:aws:sts::123456789012:assumed-role/Developer/alice');
    expect(request).toMatch(/cannot be used: cannot enable it: .*explicit deny/);
  });

  test('denied without Marketplace in the message: exit 4 without asking for consent', () => {
    const r = run([{ match: ['converse', HAIKU], responses: [awsError('AccessDeniedException', 'not authorized to perform: bedrock:InvokeModel')] }], [...deployArgs, '--accept-model-terms']);
    expect(r.status).toBe(4);
    expect(callsOf(r, 'list-foundation-model-agreement-offers')).toHaveLength(0);
    expect(createdAnything(r)).toBe(false);
  });

  test('several offers: exit 4 without enabling', () => {
    const r = run(
      [
        { match: ['converse', HAIKU], responses: [MARKETPLACE_DENIED] },
        { match: ['list-foundation-model-agreement-offers'], responses: [ok('2\tt1\tNone\n')] },
      ],
      [...deployArgs, '--accept-model-terms']
    );
    expect(r.status).toBe(4);
    expect(r.stdout).toMatch(/2 offers \(a private offer may exist\)/);
    expect(callsOf(r, 'create-foundation-model-agreement')).toHaveLength(0);
  });

  test('AWS CLI older than 2.27.42: exit 5 before enabling', () => {
    const r = run(
      [
        { match: ['converse', HAIKU], responses: [MARKETPLACE_DENIED] },
        { match: ['--version'], responses: [ok('aws-cli/2.27.9 Python/3.11 Linux/6 exe/x86_64\n')] },
      ],
      [...deployArgs, '--accept-model-terms']
    );
    expect(r.status).toBe(5);
    expect(callsOf(r, 'create-foundation-model-agreement')).toHaveLength(0);
  });

  test('throttling: retried, then deployed', () => {
    const throttled = awsError('ThrottlingException', 'Too many requests, please wait before trying again.');
    const r = run([{ match: ['converse', HAIKU], responses: [throttled, throttled, ok('end_turn\n')] }], deployArgs);
    expect(r.status).toBe(0);
    expect(callsOf(r, 'converse', HAIKU)).toHaveLength(3);
  });

  test('throttling that does not end: exit 1, nothing created', () => {
    const r = run([{ match: ['converse', HAIKU], responses: [awsError('ThrottlingException', 'Too many requests')] }], deployArgs);
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/could not check/);
    expect(callsOf(r, 'converse', HAIKU)).toHaveLength(4);
    expect(createdAnything(r)).toBe(false);
  });

  test('--check-models-only: checks and stops, never subscribes', () => {
    const enabled = run([], ['--check-models-only']);
    expect(enabled.status).toBe(0);
    expect(enabled.stdout).toMatch(/Every model can be called/);
    expect(createdAnything(enabled)).toBe(false);

    const notEnabled = run([{ match: ['converse', HAIKU], responses: [MARKETPLACE_DENIED] }], ['--check-models-only', '--accept-model-terms']);
    expect(notEnabled.status).toBe(3);
    expect(callsOf(notEnabled, 'create-foundation-model-agreement')).toHaveLength(0);
    expect(requestFiles(notEnabled)).toHaveLength(1);
  });

  test('--skip-model-check: no model call, the list is still deployed', () => {
    const r = run([], [...deployArgs, '--skip-model-check']);
    expect(r.status).toBe(0);
    expect(callsOf(r, 'converse')).toHaveLength(0);
    expect(deployedContext(r)).toMatchObject({ modelIds: DEFAULT_IDS });
  });

  test('--destroy does not check the models', () => {
    const r = run([], ['--destroy']);
    expect(r.status).toBe(0);
    expect(callsOf(r, 'converse')).toHaveLength(0);
  });
});

describe('deploy.sh --config file keys', () => {
  const NOTIFIER = {
    destination: 'teams',
    summarizerName: 'Custom',
    webhookUrlParameterName: '/WhatsNew/URL/team',
    rssUrl: { feed: 'https://example.com/feed' },
    filter: { modelIds: ['us.amazon.nova-3-lite'] },
  };
  const FILE = {
    tenant: 'team',
    modelRegion: 'us-west-2',
    // Quotes and backslashes must reach the build unchanged
    summarizers: { Custom: { outputLanguage: 'English.', persona: 'an "SA" \\ in AWS' } },
    notifiers: { Feed: NOTIFIER },
    alarms: { email: 'ops@example.com', noNewEntriesDays: 3 },
    lambdaLogFormat: 'JSON',
  };
  const envOf = (r: Result, name: string) => {
    const build = callsOf(r, 'codebuild', 'start-build')[0];
    const overrides = JSON.parse(build[build.indexOf('--environment-variables-override') + 1]) as { name: string; value: string }[];
    return overrides.find((o) => o.name === name)?.value;
  };
  const ssmName = (r: Result, ...words: string[]) => {
    const c = callsOf(r, 'ssm', ...words)[0];
    return c[c.indexOf('--name') + 1];
  };

  test('keys that only the file sets reach the build context', () => {
    const r = run([], [...deployArgs, '--config', configFile(FILE)]);
    expect(r.status).toBe(0);
    expect(deployedContext(r)).toEqual({ ...FILE, modelIds: DEFAULT_IDS });
    expect(envOf(r, 'TENANT')).toBe('team');
    // The file's modelRegion and the notifier's filter.modelIds are checked too
    expect(callsOf(r, 'converse').map(modelOf)).toEqual([...DEFAULT_IDS, 'us.amazon.nova-3-lite']);
    expect(callsOf(r, 'converse').every((c) => c[c.indexOf('--region') + 1] === 'us-west-2')).toBe(true);
    // The webhook URL goes into the parameter the file's notifiers read
    expect(ssmName(r, 'put-parameter')).toBe('/WhatsNew/URL/team');
    expect(r.stdout).toContain('Alarms:      ops@example.com');
  });

  test('options win over the file', () => {
    const r = run(
      [],
      [...deployArgs, '--config', configFile(FILE), '--tenant', 'other', '--destination', 'slack', '--alarm-topic-arn', 'arn:aws:sns:us-east-1:123456789012:ops']
    );
    expect(r.status).toBe(0);
    const ctx = deployedContext(r);
    expect(ctx.tenant).toBe('other');
    // --destination builds one notifier instead of the file's
    expect(ctx.notifiers).toEqual({
      AwsWhatsNew: expect.objectContaining({ destination: 'slack', summarizerName: 'AwsSolutionsArchitectJapanese', webhookUrlParameterName: '/WhatsNew/URL/other' }),
    });
    // --alarm-topic-arn replaces the file's email and keeps its other alarm settings
    expect(ctx.alarms).toEqual({ topicArn: 'arn:aws:sns:us-east-1:123456789012:ops', noNewEntriesDays: 3 });
    expect(ctx).toMatchObject({ summarizers: FILE.summarizers, lambdaLogFormat: 'JSON', modelRegion: 'us-west-2' });
    expect(envOf(r, 'TENANT')).toBe('other');
  });

  test('--ssm-param renames the parameter of the file notifiers', () => {
    const r = run([], [...deployArgs, '--config', configFile(FILE), '--ssm-param', '/Custom/Hook']);
    expect(r.status).toBe(0);
    expect(deployedContext(r).notifiers).toEqual({ Feed: { ...NOTIFIER, webhookUrlParameterName: '/Custom/Hook' } });
    expect(ssmName(r, 'put-parameter')).toBe('/Custom/Hook');
  });

  test('cdk.json values stay for the keys the file does not set', () => {
    const r = run([], [...deployArgs, '--config', configFile({ tenant: 'team' })]);
    expect(r.status).toBe(0);
    const ctx = deployedContext(r);
    expect(ctx).toMatchObject({ tenant: 'team', modelIds: DEFAULT_IDS, modelRegion: 'us-east-1' });
    expect(ctx).not.toHaveProperty('summarizers');
    expect(ctx).not.toHaveProperty('alarms');
    expect(ssmName(r, 'put-parameter')).toBe('/WhatsNew/URL/team');
  });

  test('interactive: the file notifiers are used without asking for destination and language', () => {
    // only the alarm email is asked (Enter); the tenant comes from the file
    const r = run([], ['--webhook-url', 'https://hooks.slack.com/services/T/B/x', '--config', configFile(FILE)], '\n');
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/Notifiers: from .*tenant\.json/);
    expect(r.stdout).not.toMatch(/Notification destination:/);
    expect(deployedContext(r).notifiers).toEqual({ Feed: NOTIFIER });
  });

  test('--destroy deletes the parameter the file notifiers read', () => {
    const r = run([], ['--destroy', '--config', configFile(FILE)]);
    expect(r.status).toBe(0);
    expect(ssmName(r, 'delete-parameter')).toBe('/WhatsNew/URL/team');
  });

  test.each([
    ['a missing file', null, /Cannot read the --config file/],
    ['not JSON', '{ not json', /Cannot read the --config file/],
    ['not an object', [1], /must hold a JSON object/],
    ['notifiers that are not an object', { notifiers: [NOTIFIER] }, /notifiers in .* must be an object of notifier objects/],
    [
      'notifiers with two webhook parameters',
      { notifiers: { A: NOTIFIER, B: { ...NOTIFIER, webhookUrlParameterName: '/Other' } } },
      /must have the same webhookUrlParameterName/,
    ],
    ['alarms that are not an object', { alarms: 'ops@example.com' }, /alarms in .* must be an object/],
    ['a modelRegion that is not a Region', { modelRegion: 'us east' }, /modelRegion in .* must be a Region name/],
  ])('%s stops with exit 1 before any AWS call', (_, content, message) => {
    const file = content === null ? path.join(os.tmpdir(), 'wnsn-no-such-config.json') : configFile(content);
    for (const args of [deployArgs, ['--destroy']]) {
      const r = run([], [...args, '--config', file]);
      expect(r.status).toBe(1);
      expect(r.stdout).toMatch(message);
      expect(r.calls).toEqual([]);
    }
  });
});
