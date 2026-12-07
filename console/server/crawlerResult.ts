// Reads the result of a crawler Lambda Invoke for the Console's Test button.
// Kept free of SDK imports so the root Jest suite can test it without console/node_modules.

export type InvokeResult = { notifierName: string; statusCode?: number; functionError?: string; payload: string };

// Lambda returns StatusCode 200 even when the function raised an exception; the failure is
// in FunctionError, and the payload holds errorType and errorMessage. Returns a message
// naming each failed notifier, or null when every invocation succeeded.
export function crawlerFailure(results: InvokeResult[]): string | null {
  const failed = results.filter((r) => r.functionError || (r.statusCode !== undefined && r.statusCode >= 300));
  if (failed.length === 0) return null;
  return 'Crawler failed: ' + failed.map((r) => `${r.notifierName}: ${errorText(r)}`).join('; ');
}

function errorText(r: InvokeResult): string {
  let text = r.functionError ?? `status ${r.statusCode}`;
  try {
    const p = JSON.parse(r.payload);
    if (p?.errorMessage) text = `${p.errorType ?? text}: ${p.errorMessage}`;
  } catch { /* payload is not JSON */ }
  return text.length > 300 ? `${text.slice(0, 300)}...` : text;
}
