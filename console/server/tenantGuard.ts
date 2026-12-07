// Checks the Console runs before it starts a build for a tenant and before it deletes a
// tenant's resources after destroy. Kept free of SDK imports so the root Jest suite can
// test it without console/node_modules.

export class GuardError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export interface BuildLookup {
  // IDs of the project's builds, newest first. Throws ResourceNotFoundException when the
  // project does not exist.
  listBuildIds(projectName: string): Promise<string[]>;
  buildStatuses(ids: string[]): Promise<{ id?: string; buildStatus?: string }[]>;
}

// shortcut: looks at the newest 100 builds (one BatchGetBuilds call); a running build is
// always among the newest, so paging further is not needed unless builds are queued in bulk.
export async function findRunningBuild(api: BuildLookup, projectName: string): Promise<string | null> {
  let ids: string[];
  try {
    ids = await api.listBuildIds(projectName);
  } catch (e: any) {
    if (e?.name === 'ResourceNotFoundException') return null;
    throw e;
  }
  if (ids.length === 0) return null;
  const builds = await api.buildStatuses(ids.slice(0, 100));
  return builds.find((b) => b.buildStatus === 'IN_PROGRESS')?.id ?? null;
}

// Refuse to start a build while another build of the same tenant runs, whether the Console
// or deploy.sh started it: two builds on one stack run cdk deploy and cdk destroy together.
export async function assertNoRunningBuild(api: BuildLookup, projectName: string) {
  const running = await findRunningBuild(api, projectName);
  if (running) throw new GuardError(`Build ${running} is still running for this tenant. Wait for it to finish.`, 409);
}

// CloudFormation DescribeStacks reports a missing stack as a ValidationError.
export function isMissingStackError(e: any): boolean {
  return e?.name === 'ValidationError' && /does not exist/.test(String(e?.message));
}

// Delete calls that fail only because the resource is already gone.
export function isAlreadyGone(e: any): boolean {
  return ['ResourceNotFoundException', 'NoSuchEntityException', 'NoSuchEntity', 'ParameterNotFound'].includes(e?.name);
}

// Names of the webhook parameters a stack's Lambda functions read, from their environment.
export function webhookParameterNames(envVars: Record<string, string | undefined>): string[] {
  const names = new Set<string>();
  try {
    const notifiers = JSON.parse(envVars['NOTIFIERS'] ?? '{}');
    for (const n of Object.values<any>(notifiers ?? {})) {
      if (typeof n?.webhookUrlParameterName === 'string') names.add(n.webhookUrlParameterName);
    }
  } catch { /* not JSON: no names */ }
  if (envVars['SSM_APP_URL_NAME']) names.add(envVars['SSM_APP_URL_NAME']);
  return [...names];
}

// Webhook parameters a CDK context's notifiers read.
export function contextParameterNames(ctx: { notifiers?: Record<string, any> }): string[] {
  return [...new Set(Object.values(ctx.notifiers ?? {})
    .map((n) => n?.webhookUrlParameterName)
    .filter((n): n is string => typeof n === 'string' && n !== ''))];
}

export interface CleanupOps {
  runningBuild(): Promise<string | null>;
  stackExists(): Promise<boolean>;
  // Webhook parameter names read by the other WhatsNewSummaryNotifier stacks in the Region
  otherStacksParameterNames(): Promise<string[]>;
  deleteProject(): Promise<unknown>;
  deleteRole(): Promise<unknown>;
  deleteParameter(): Promise<unknown>;
}

export interface CleanupResult {
  ok: boolean;
  errors: string[];
  kept: string[];
}

// Delete the CodeBuild project, IAM role and webhook parameter left after a destroy.
// Nothing is deleted while a build of the tenant runs or while its stack exists, so a
// cleanup sent late cannot remove the resources of a tenant deployed again since. The
// parameter is kept when another stack reads it.
export async function cleanupTenant(ops: CleanupOps, names: { cbProjectName: string; roleName: string; ssmParamName: string }): Promise<CleanupResult> {
  const running = await ops.runningBuild();
  if (running) throw new GuardError(`Build ${running} is running for this tenant. Nothing was deleted.`, 409);
  if (await ops.stackExists()) throw new GuardError('The tenant stack exists (it was deployed again or the destroy did not finish). Nothing was deleted.', 409);

  const errors: string[] = [];
  const kept: string[] = [];
  const run = async (label: string, del: () => Promise<unknown>) => {
    try { await del(); } catch (e: any) { if (!isAlreadyGone(e)) errors.push(`${label}: ${e?.message ?? e}`); }
  };
  await run('CodeBuild', ops.deleteProject);
  await run('IAM', ops.deleteRole);

  let inUse: boolean;
  try {
    inUse = (await ops.otherStacksParameterNames()).includes(names.ssmParamName);
  } catch (e: any) {
    errors.push(`SSM: kept ${names.ssmParamName}, could not check whether other stacks read it: ${e?.message ?? e}`);
    return { ok: false, errors, kept };
  }
  if (inUse) kept.push(`${names.ssmParamName} (read by another stack)`);
  else await run('SSM', ops.deleteParameter);

  return { ok: errors.length === 0, errors, kept };
}
