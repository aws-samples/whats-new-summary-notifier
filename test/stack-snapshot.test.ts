import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import * as fs from 'fs';
import * as path from 'path';
import { WhatsNewSummaryNotifierStack } from '../lib/whats-new-summary-notifier-stack';

// Snapshot of the whole template that the default configuration (cdk.json) synthesizes, so a
// dependency update that changes the template (for example an aws-cdk-lib bump) shows the
// change as a snapshot diff. After reviewing the diff, update it with
// `npx jest -u test/stack-snapshot.test.ts`.

function synthDefaultTemplate(): Record<string, unknown> {
  const cdkJson = JSON.parse(fs.readFileSync(path.join(__dirname, '../cdk.json'), 'utf-8'));
  const app = new cdk.App({
    context: {
      ...cdkJson.context,
      // Skip Docker bundling in tests
      'aws:cdk:bundling-stacks': [],
    },
  });
  const stack = new WhatsNewSummaryNotifierStack(app, 'WhatsNewSummaryNotifierStack');
  return Template.fromStack(stack).toJSON();
}

// Values that differ between machines or runs, not between code versions
function normalize(template: Record<string, unknown>): unknown {
  // Asset hashes and the S3 keys built from them depend on every file in the Lambda source
  // directories, including local caches such as __pycache__
  const json = JSON.stringify(template).replace(/\b[0-9a-f]{64}\b/g, '<asset-hash>');
  const normalized = JSON.parse(json);
  // deploy.sh passes the git commit as -c commitHash=...
  if (normalized.Outputs?.CommitHash) {
    normalized.Outputs.CommitHash.Value = '<commit-hash>';
  }
  return normalized;
}

test('default stack template matches the snapshot', () => {
  expect(normalize(synthDefaultTemplate())).toMatchSnapshot();
});
