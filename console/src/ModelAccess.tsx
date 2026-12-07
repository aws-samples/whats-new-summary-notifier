import { useEffect, useState } from 'react';
import type { Note } from './notes';
import { MA, enableLabel, type ModelStatus } from './modelAccessText';

type ModelResult = { modelId: string; baseModelId: string; status: ModelStatus; detail: string; licenseUrl?: string };
type CheckResult = {
  key: string;
  error?: string;
  region?: string;
  models?: ModelResult[];
  outcome?: 'enabled' | 'consent' | 'request' | 'retry';
  request?: string;
  enabled?: boolean;
};

const post = (path: string, body: unknown) =>
  fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    .then((r) => r.json());

function Text({ note, className = '' }: { note: Note; className?: string }) {
  return (
    <span className={`block ${className}`}>
      {note.ja}
      <span className="block text-gray-400">{note.en}</span>
    </span>
  );
}

// Only https links from AWS are shown as links
const safeUrl = (url?: string) => (url && /^https:\/\//.test(url) ? url : undefined);

const BADGE: Record<ModelStatus, string> = {
  enabled: 'bg-green-100 text-green-800',
  'not-enabled': 'bg-yellow-100 text-yellow-800',
  denied: 'bg-red-100 text-red-800',
  error: 'bg-red-100 text-red-800',
  unchecked: 'bg-gray-100 text-gray-700',
};

// The Model access box of the deploy dialog. `cdkContext` is the context the deploy sends,
// so the models checked are the models deployed. `onReady` reports whether Deploy may start:
// every model was checked for this context and profile, or the user chose to skip the check.
export function ModelAccess({ profile, cdkContext, onReady }: {
  profile: string;
  cdkContext: unknown;
  onReady: (ready: boolean, skipModelCheck: boolean) => void;
}) {
  const key = JSON.stringify([profile, cdkContext ?? {}]);
  const [result, setResult] = useState<CheckResult | null>(null);
  const [busy, setBusy] = useState<'check' | 'enable' | null>(null);
  const [accepted, setAccepted] = useState(false);
  const [skip, setSkip] = useState(false);
  const [copy, setCopy] = useState<'copied' | 'failed' | null>(null);

  const current = result?.key === key ? result : null;
  const ready = skip || current?.outcome === 'enabled';
  useEffect(() => { onReady(ready, skip); }, [ready, skip]);

  const run = async (kind: 'check' | 'enable') => {
    setBusy(kind); setCopy(null);
    try {
      const body = { profile, cdkContext: cdkContext ?? {}, ...(kind === 'enable' ? { acceptTerms: accepted } : {}) };
      const r = await post(`/api/bedrock/model-access/${kind}`, body);
      setResult({ key, ...r, enabled: kind === 'enable' && !r.error });
    } catch (e) {
      setResult({ key, error: e instanceof Error ? e.message : String(e) });
    }
    setAccepted(false);
    setBusy(null);
  };

  const copyRequest = async () => {
    try {
      await navigator.clipboard.writeText(current?.request ?? '');
      setCopy('copied');
    } catch { setCopy('failed'); }
  };

  const consent = current?.outcome === 'consent' ? current.models!.filter((m) => m.status === 'not-enabled') : [];

  return (
    <fieldset className="border border-gray-200 rounded-lg p-3 space-y-2">
      <legend className="text-xs font-semibold text-gray-600 px-1">🔑 {MA.title.ja} / {MA.title.en}</legend>
      <p className="text-xs text-gray-600"><Text note={MA.intro} /></p>
      <button onClick={() => run('check')} disabled={!profile || busy !== null}
        className="px-3 py-1.5 text-xs border border-blue-300 text-blue-700 rounded-md hover:bg-blue-50 disabled:opacity-50">
        {busy === 'check' ? `${MA.checking.ja} / ${MA.checking.en}` : `${MA.check.ja} / ${MA.check.en}`}
      </button>

      {result && !current && <p className="text-xs text-yellow-700"><Text note={MA.stale} /></p>}
      {current?.error && <p className="text-xs text-red-600">⚠️ {current.error}</p>}

      {current?.models && (
        <table className="w-full text-xs">
          <tbody>
            {current.models.map((m) => (
              <tr key={m.modelId} className="border-t border-gray-100 align-top">
                <td className="py-1 pr-2 font-mono break-all">{m.modelId}</td>
                <td className="py-1 pr-2 whitespace-nowrap">
                  <span className={`px-1.5 py-0.5 rounded ${BADGE[m.status]}`}>{MA.status[m.status].ja} / {MA.status[m.status].en}</span>
                </td>
                <td className="py-1 text-gray-500 break-all">
                  {m.detail}
                  {safeUrl(m.licenseUrl) && (
                    <a href={safeUrl(m.licenseUrl)} target="_blank" rel="noopener noreferrer" className="text-blue-600 hover:underline">
                      {MA.license.ja} / {MA.license.en}
                    </a>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {current?.outcome === 'enabled' && (
        <p className="text-xs text-green-700"><Text note={MA.allEnabled} /></p>
      )}
      {current?.enabled && <p className="text-xs text-gray-500"><Text note={MA.after15} /></p>}
      {current?.outcome === 'retry' && <p className="text-xs text-red-600"><Text note={MA.retry} /></p>}

      {consent.length > 0 && (
        <div className="bg-yellow-50 border border-yellow-200 rounded-md p-2 space-y-2 text-xs">
          <Text note={MA.consent} />
          <p className="space-x-3">
            <a href="https://aws.amazon.com/legal/bedrock/third-party-models/" target="_blank" rel="noopener noreferrer" className="text-blue-600 hover:underline">
              {MA.allLicenses.ja} / {MA.allLicenses.en}
            </a>
            <a href="https://aws.amazon.com/bedrock/pricing/" target="_blank" rel="noopener noreferrer" className="text-blue-600 hover:underline">
              {MA.pricing.ja} / {MA.pricing.en}
            </a>
          </p>
          <label className="flex items-start gap-2">
            <input type="checkbox" checked={accepted} onChange={(e) => setAccepted(e.target.checked)} className="mt-0.5" />
            <Text note={MA.accept} />
          </label>
          <button onClick={() => run('enable')} disabled={!accepted || busy !== null}
            className="px-3 py-1.5 text-white bg-blue-600 rounded-md hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed">
            {busy === 'enable' ? `${MA.enabling.ja} / ${MA.enabling.en}` : `${enableLabel(consent.length).ja} / ${enableLabel(consent.length).en}`}
          </button>
        </div>
      )}

      {current?.outcome === 'request' && current.request && (
        <div className="bg-red-50 border border-red-200 rounded-md p-2 space-y-2 text-xs">
          <Text note={MA.request} />
          <button onClick={copyRequest} className="px-3 py-1.5 border border-red-300 text-red-700 rounded-md hover:bg-red-100">
            📋 {MA.copy.ja} / {MA.copy.en}
          </button>
          {copy === 'copied' && <span className="ml-2 text-green-700">{MA.copied.ja} / {MA.copied.en}</span>}
          {copy === 'failed' && (
            <>
              <Text note={MA.copyFailed} />
              <textarea readOnly value={current.request} className="w-full h-40 font-mono text-xs border border-gray-300 rounded p-1" />
            </>
          )}
        </div>
      )}

      {!ready && <p className="text-xs text-gray-500"><Text note={MA.blocked} /></p>}
      <label className="flex items-start gap-2 text-xs text-gray-600">
        <input type="checkbox" checked={skip} onChange={(e) => setSkip(e.target.checked)} className="mt-0.5" />
        <Text note={MA.skip} />
      </label>
    </fieldset>
  );
}
