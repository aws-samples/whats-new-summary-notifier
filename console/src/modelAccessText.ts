// Text of the Model access box in the deploy dialog, in Japanese and English. It repeats
// what deploy.sh prints when it checks the models ("deploy.sh checks the models first" in
// DEPLOY.md) and "Model access" in CONSOLE.md; change them together.

import type { Note } from './notes';

export type ModelStatus = 'enabled' | 'not-enabled' | 'denied' | 'error' | 'unchecked';

export const MA = {
  title: { ja: 'モデルの有効化', en: 'Model access' },
  intro: {
    ja: '要約と topics の判定に使う Bedrock のモデルを、選んだプロファイルの認証情報で 1 回ずつ短く呼んで確かめます（各モデルの通常の料金がかかります）。このアカウントでまだ使っていない AWS Marketplace のモデルは、この呼び出しで自動の購読が始まり、利用規約に同意したことになります。Amazon Bedrock のコンソールで初めて呼んだときと同じです。',
    en: 'Checks the Bedrock models for summaries and the topics check by calling each one once with a short request, with the selected profile (billed at the model\'s normal rate). For an AWS Marketplace model this account has not used yet, the call can start its automatic subscription and accept its license terms, as a first call from the Amazon Bedrock console does.',
  },
  check: { ja: 'モデルを確かめる', en: 'Check models' },
  checking: { ja: '確かめています…', en: 'Checking…' },
  status: {
    enabled: { ja: '有効', en: 'enabled' },
    'not-enabled': { ja: 'まだ有効でない', en: 'not enabled yet' },
    denied: { ja: '使えない', en: 'cannot be used' },
    error: { ja: 'エラー', en: 'error' },
    unchecked: { ja: '確かめられなかった', en: 'could not check' },
  } as Record<ModelStatus, Note>,
  allEnabled: { ja: 'すべてのモデルを呼べます。', en: 'Every model can be called.' },
  consent: {
    ja: 'これらのモデルは AWS Marketplace 経由で提供されています。有効にすると、この AWS アカウントがモデルを購読し、モデルの利用規約（EULA）に同意したことになります。料金は使った分だけで、購読そのものに費用はかかりません。',
    en: 'These models are sold through AWS Marketplace. Enabling one subscribes this AWS account to it and accepts the model\'s license terms (EULA). You pay only for what you use; the subscription has no fee.',
  },
  license: { ja: '利用規約（数時間で切れるリンク）', en: 'License (valid for a few hours)' },
  allLicenses: { ja: 'サードパーティのモデルの利用規約', en: 'All third-party model licenses' },
  pricing: { ja: '料金', en: 'Pricing' },
  accept: {
    ja: '上のモデルの利用規約を読み、組織を代表して同意してよいことを確認しました。',
    en: 'I have read the license terms of the models above and may accept them for my organization.',
  },
  enabling: { ja: '有効にしています（数分かかることがあります）…', en: 'Enabling (this can take a few minutes)…' },
  after15: {
    ja: '購読が始まってから 15 分ほどは、あとで購読が失敗するモデルでも呼び出しが成功することがあります。確かめるには、15 分たってからもう一度「モデルを確かめる」を押してください。',
    en: 'During the first 15 minutes a model can answer even when its subscription fails later. To confirm, choose Check models again after 15 minutes.',
  },
  request: {
    ja: '今の認証情報では使えない、または有効にできないモデルがあります。依頼書を管理者に渡し、有効にしてもらってから、もう一度確かめてください。',
    en: 'Your credentials cannot use or enable some models. Give the request to your administrator, and check again after the models are enabled.',
  },
  copy: { ja: '管理者への依頼をコピー', en: 'Copy request for your administrator' },
  copied: { ja: 'コピーしました', en: 'Copied' },
  copyFailed: { ja: 'コピーできませんでした。下の文をコピーしてください。', en: 'Could not copy. Copy the text below.' },
  retry: {
    ja: 'いくつかのモデルを確かめられませんでした。モデル ID を直すか、しばらくしてからもう一度確かめてください。',
    en: 'Could not check every model. Fix the model IDs or try again later.',
  },
  stale: {
    ja: '設定かプロファイルが変わりました。デプロイの前にもう一度確かめてください。',
    en: 'The settings or the profile changed. Check the models again before you deploy.',
  },
  blocked: {
    ja: 'すべてのモデルが有効になるまで、デプロイできません（Model IDs から外すこともできます）。',
    en: 'Deploy stays disabled until every model is enabled or removed from Model IDs.',
  },
  skip: {
    ja: '確かめずにデプロイする（モデルを呼ぶ権限がないとき）',
    en: 'Deploy without checking the models (when you cannot call them)',
  },
} satisfies Record<string, Note | Record<ModelStatus, Note>>;

export function enableLabel(count: number): Note {
  return { ja: `${count} 個のモデルを有効にする`, en: `Enable ${count} model${count === 1 ? '' : 's'}` };
}
