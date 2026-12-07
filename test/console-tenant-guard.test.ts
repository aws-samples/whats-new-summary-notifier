import {
  GuardError, assertNoRunningBuild, cleanupTenant, contextParameterNames, findRunningBuild,
  isMissingStackError, webhookParameterNames, type CleanupOps,
} from '../console/server/tenantGuard';

const NAMES = { cbProjectName: 'proj', roleName: 'proj-role', ssmParamName: '/WhatsNew/URL/a' };
const named = (name: string, message = name) => Object.assign(new Error(message), { name });

const ops = (overrides: Partial<CleanupOps> = {}): CleanupOps => ({
  runningBuild: jest.fn().mockResolvedValue(null),
  stackExists: jest.fn().mockResolvedValue(false),
  otherStacksParameterNames: jest.fn().mockResolvedValue([]),
  deleteProject: jest.fn().mockResolvedValue({}),
  deleteRole: jest.fn().mockResolvedValue({}),
  deleteParameter: jest.fn().mockResolvedValue({}),
  ...overrides,
});

describe('Console findRunningBuild', () => {
  test('returns the build that is in progress', async () => {
    const api = {
      listBuildIds: jest.fn().mockResolvedValue(['proj:2', 'proj:1']),
      buildStatuses: jest.fn().mockResolvedValue([{ id: 'proj:2', buildStatus: 'IN_PROGRESS' }, { id: 'proj:1', buildStatus: 'SUCCEEDED' }]),
    };
    await expect(findRunningBuild(api, 'proj')).resolves.toBe('proj:2');
    expect(api.buildStatuses).toHaveBeenCalledWith(['proj:2', 'proj:1']);
  });

  test('returns null when no build runs, or the project does not exist', async () => {
    const done = { listBuildIds: jest.fn().mockResolvedValue(['proj:1']), buildStatuses: jest.fn().mockResolvedValue([{ id: 'proj:1', buildStatus: 'FAILED' }]) };
    await expect(findRunningBuild(done, 'proj')).resolves.toBeNull();
    const none = { listBuildIds: jest.fn().mockResolvedValue([]), buildStatuses: jest.fn() };
    await expect(findRunningBuild(none, 'proj')).resolves.toBeNull();
    expect(none.buildStatuses).not.toHaveBeenCalled();
    const missing = { listBuildIds: jest.fn().mockRejectedValue(named('ResourceNotFoundException')), buildStatuses: jest.fn() };
    await expect(findRunningBuild(missing, 'proj')).resolves.toBeNull();
  });

  test('rethrows other errors, and assertNoRunningBuild refuses with 409', async () => {
    const denied = { listBuildIds: jest.fn().mockRejectedValue(named('AccessDeniedException')), buildStatuses: jest.fn() };
    await expect(findRunningBuild(denied, 'proj')).rejects.toThrow('AccessDeniedException');
    const running = { listBuildIds: jest.fn().mockResolvedValue(['proj:3']), buildStatuses: jest.fn().mockResolvedValue([{ id: 'proj:3', buildStatus: 'IN_PROGRESS' }]) };
    await expect(assertNoRunningBuild(running, 'proj')).rejects.toMatchObject({ status: 409 });
  });
});

describe('Console parameter names', () => {
  test('reads webhook parameter names from NOTIFIERS and the legacy variable', () => {
    expect(webhookParameterNames({
      NOTIFIERS: JSON.stringify({ a: { webhookUrlParameterName: '/WhatsNew/URL/a' }, b: { webhookUrlParameterName: '/WhatsNew/URL/a' }, c: {} }),
      SSM_APP_URL_NAME: '/WhatsNew/URL',
    })).toEqual(['/WhatsNew/URL/a', '/WhatsNew/URL']);
    expect(webhookParameterNames({ NOTIFIERS: 'not json' })).toEqual([]);
  });

  test('reads the names a CDK context uses', () => {
    expect(contextParameterNames({ notifiers: { a: { webhookUrlParameterName: '/x' }, b: { webhookUrlParameterName: '/x' }, c: { webhookUrlParameterName: '' } } })).toEqual(['/x']);
    expect(contextParameterNames({})).toEqual([]);
  });

  test('recognizes a missing stack', () => {
    expect(isMissingStackError(named('ValidationError', 'Stack with id X does not exist'))).toBe(true);
    expect(isMissingStackError(named('ValidationError', 'Rate exceeded'))).toBe(false);
  });
});

describe('Console cleanupTenant', () => {
  test('deletes the project, role and parameter after a destroy', async () => {
    const o = ops();
    await expect(cleanupTenant(o, NAMES)).resolves.toEqual({ ok: true, errors: [], kept: [] });
    expect(o.deleteProject).toHaveBeenCalled();
    expect(o.deleteRole).toHaveBeenCalled();
    expect(o.deleteParameter).toHaveBeenCalled();
  });

  test('deletes nothing while a build of the tenant runs', async () => {
    const o = ops({ runningBuild: jest.fn().mockResolvedValue('proj:9') });
    await expect(cleanupTenant(o, NAMES)).rejects.toBeInstanceOf(GuardError);
    expect(o.deleteProject).not.toHaveBeenCalled();
    expect(o.deleteRole).not.toHaveBeenCalled();
    expect(o.deleteParameter).not.toHaveBeenCalled();
  });

  test('deletes nothing when the stack exists again', async () => {
    const o = ops({ stackExists: jest.fn().mockResolvedValue(true) });
    await expect(cleanupTenant(o, NAMES)).rejects.toMatchObject({ status: 409 });
    expect(o.deleteProject).not.toHaveBeenCalled();
    expect(o.deleteParameter).not.toHaveBeenCalled();
  });

  test('keeps the parameter when another stack reads it', async () => {
    const o = ops({ otherStacksParameterNames: jest.fn().mockResolvedValue(['/WhatsNew/URL/a']) });
    const r = await cleanupTenant(o, NAMES);
    expect(r).toEqual({ ok: true, errors: [], kept: ['/WhatsNew/URL/a (read by another stack)'] });
    expect(o.deleteParameter).not.toHaveBeenCalled();
    expect(o.deleteProject).toHaveBeenCalled();
  });

  test('keeps the parameter and reports an error when other stacks cannot be checked', async () => {
    const o = ops({ otherStacksParameterNames: jest.fn().mockRejectedValue(new Error('Throttling')) });
    const r = await cleanupTenant(o, NAMES);
    expect(r.ok).toBe(false);
    expect(r.errors[0]).toMatch(/kept \/WhatsNew\/URL\/a.*Throttling/);
    expect(o.deleteParameter).not.toHaveBeenCalled();
  });

  test('returns ok false when a delete fails, and ignores resources already gone', async () => {
    const o = ops({
      deleteProject: jest.fn().mockRejectedValue(named('ResourceNotFoundException')),
      deleteRole: jest.fn().mockRejectedValue(named('AccessDenied', 'not authorized to perform iam:DeleteRole')),
      deleteParameter: jest.fn().mockRejectedValue(named('ParameterNotFound')),
    });
    const r = await cleanupTenant(o, NAMES);
    expect(r).toEqual({ ok: false, errors: ['IAM: not authorized to perform iam:DeleteRole'], kept: [] });
  });
});
