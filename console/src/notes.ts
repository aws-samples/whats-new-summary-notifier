// Notes shown in the console, in Japanese and English. They repeat the known limitations
// in CONSOLE.md ("Known limitations") and DEPLOY.md ("Delivery is at least once",
// "Deploying again after destroy"); change them together with those documents.

export type Note = { ja: string; en: string };

export const NOTES_TITLE: Note = { ja: '注意事項', en: 'Notes' };

// Short notes at the top of the deploy dialog, one per mode
export const MODE_NOTES: Record<'new' | 'update' | 'destroy', Note> = {
  new: {
    ja: '新しいテナントのデプロイは 1 回だけ押して待ってください。続けてもう 1 回押すと、そちらのビルドが始められずにエラーになることがあります。',
    en: 'Click Deploy once for a new tenant, and wait. A second deploy of the same new tenant started right after the first can fail to start with an error.',
  },
  update: {
    ja: '更新では、保存済みの記事のテーブルはそのまま残ります。このテナントのビルドが終わるまで、次のデプロイ、更新、削除を始めないでください。',
    en: 'An update keeps the table of stored articles. Wait until the build of this tenant has finished before you start another deploy, update or destroy of it.',
  },
  destroy: {
    ja: '削除してからデプロイし直すと、直近 7 日の記事がチャネルにもう一度投稿されます。設定を変えるだけなら、削除せずに Update を使ってください。',
    en: 'If you destroy and deploy again, the articles of the last 7 days are posted to the channel once more. To change settings only, use Update instead.',
  },
};

// Short note next to the list of stacks, for the Test button
export const TEST_NOTE: Note = {
  ja: 'Test は、結果が出てから次の Test を押してください。',
  en: 'Wait for the result of one Test before you start another.',
};

// The folding "Notes" panel
export const GENERAL_NOTES: { title: Note; body: Note }[] = [
  {
    title: { ja: '配信は少なくとも 1 回', en: 'Delivery is at least once' },
    body: {
      ja: '新しい記事を取りこぼさないことを優先しているので、まれに同じ記事が 2 回投稿されます。Webhook が 10 秒以内に答えなかった記事は failed と記録されますが、チャネルに届いていることがあります。手で投稿する前に、チャネルにないかを確かめてください。',
      en: 'The stack puts not losing a new article first, so an article can be posted twice in rare cases. An article whose webhook did not answer within 10 seconds is marked failed, but it may already be in the channel. Look for it there before you post it by hand.',
    },
  },
  {
    title: { ja: '設定の変更は Update で', en: 'Use Update to change settings' },
    body: {
      ja: '削除のあとにデプロイし直したスタックは新しい空のテーブルを使うので、直近 7 日の記事がもう一度投稿されます。notifier の名前を変えたときも、その notifier で同じことが起きます。設定を変えるときは、削除せずに Update を使ってください。',
      en: 'A stack deployed again after a destroy uses a new, empty table, so the articles of the last 7 days are posted once more. Renaming a notifier does the same for that notifier. To change settings, use Update instead of Destroy.',
    },
  },
  {
    title: { ja: 'ビルドはテナントごとに 1 つずつ', en: 'One build per tenant at a time' },
    body: {
      ja: '同じテナントのデプロイ、更新、削除は、コンソールからでも deploy.sh からでも、いまのビルドが終わってから始めてください。重ねると、ビルドがもう一方のソースで動くことがあります。',
      en: 'Start a deploy, update or destroy of a tenant only after its current build has finished, from the console or from deploy.sh. Otherwise a build can run with the source of the other one.',
    },
  },
  {
    title: { ja: '新しいテナントは 1 回だけデプロイ', en: 'Deploy a new tenant once' },
    body: {
      ja: '最初のデプロイは IAM ロールを作り、使えるようになるまで 10 秒待ちます。その間に同じテナントをもう一度デプロイすると、エラーになることがあります。そのときは数秒待ってからデプロイし直してください。',
      en: 'The first deploy creates an IAM role and waits 10 seconds for it to become usable. A second deploy of the same tenant in those seconds can fail with an error. If it does, wait a few seconds and deploy again.',
    },
  },
  {
    title: { ja: 'コンソールは 1 つのタブで', en: 'Use the console in one tab' },
    body: {
      ja: 'どのタブもビルドの表示を同じ場所に保存します。2 つのタブでビルドを始めると、読み込み直したタブにもう一方のビルドが表示されます。デプロイ、更新、削除の前に、ほかのタブを閉じてください。',
      en: 'All tabs save the build panel in one place. After you start builds in two tabs, a reloaded tab can show the build of the other tab. Close the other tabs before you deploy, update or destroy.',
    },
  },
  {
    title: { ja: 'Test は重ねて押さない', en: 'Run one Test at a time' },
    body: {
      ja: 'Test の ⏳ は、最後に押したスタックにしか付きません。前のクロールがまだ動いていても、ほかのスタックのボタンは押せます。結果が出てから次の Test を始めてください。余分なクロールで同じ記事が 2 回投稿されることはありません。',
      en: 'Test shows ⏳ only on the stack you clicked last, so the other buttons can be clicked while their crawl still runs. Wait for the result of one Test before you start another. An extra crawl does not post an article twice.',
    },
  },
];

export const NOTES_MORE: Note = {
  ja: '詳しくは CONSOLE_ja.md の「既知の制約」と DEPLOY_ja.md を参照してください。',
  en: 'For details, see "Known limitations" in CONSOLE.md, and DEPLOY.md.',
};
