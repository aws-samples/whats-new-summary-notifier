import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

describe('deploy.sh help', () => {
  // A stub `aws` that exits 99: the help must print without calling AWS
  const stubBin = fs.mkdtempSync(path.join(os.tmpdir(), 'wnsn-aws-stub-'));
  fs.writeFileSync(path.join(stubBin, 'aws'), '#!/bin/sh\nexit 99\n', { mode: 0o755 });
  afterAll(() => fs.rmSync(stubBin, { recursive: true, force: true }));

  test.each([['-h'], ['--help'], ['--tenant', 'test', '--help']])('%j prints the options and exits 0', (...args) => {
    const r = spawnSync('bash', [path.join(__dirname, '..', 'deploy.sh'), ...args], {
      encoding: 'utf-8',
      env: {
        PATH: `${stubBin}:${process.env.PATH ?? ''}`,
        AWS_CONFIG_FILE: '/nonexistent',
        AWS_SHARED_CREDENTIALS_FILE: '/nonexistent',
      },
    });
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/^Usage: bash deploy\.sh/);
    for (const option of ['--alarm-email', '--alarm-topic-arn', '--no-new-entries-days', '--destroy']) {
      expect(r.stdout).toContain(option);
    }
  });
});
