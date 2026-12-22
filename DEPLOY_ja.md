# デプロイガイド

## クイックデプロイ（推奨）

[AWS CloudShell](https://console.aws.amazon.com/cloudshell/home) を使用してデプロイします。ローカル環境のセットアップは不要です。

### 1. Webhook URL の取得

#### Slack の場合
[Slack ワークフロードキュメント](https://slack.com/intl/ja-jp/help/articles/360041352714)を参考に Webhook URL を取得してください。テキスト型の変数を 5 つ作成します: `rss_time`, `rss_link`, `rss_title`, `summary`, `detail`

#### Microsoft Teams の場合
Microsoft は 2026 年 5 月に Teams の Office 365 コネクタ（コネクタで作る Incoming Webhook を含む）を廃止しました。代わりに Workflows アプリで Webhook を作ります（[Create an Incoming Webhook](https://learn.microsoft.com/ja-jp/microsoftteams/platform/webhooks-and-connectors/how-to/add-incoming-webhook)、[Send messages in Teams using incoming webhooks](https://support.microsoft.com/en-us/office/send-messages-in-teams-using-incoming-webhooks-323660ec-12ca-40b1-a1d3-a3df47e808c4)）。

1. Teams で通知先のチャネルを開き、チャネル名の横の **その他のオプション（...）** から **ワークフロー** を選びます。
2. テンプレート **Send webhook alerts to a channel** を選びます（日本語の画面では訳された名前で表示されます）。通知の Lambda はサインインのトークンを送らないので、「from specific people」「from people in an org」のテンプレートでは動きません。
3. チームとチャネルを選んで **保存** し、ワークフローの詳細ページに出る Webhook URL をコピーします。

投稿は Workflows のボットの名前で表示されます。URL を知っていれば誰でもチャネルに投稿できるので、URL は共有しないでください。ワークフローは作った人のものになるので、その人が退職や異動をしても動き続けるように共同所有者を足しておくと安心です。

以前にコネクタの URL でデプロイした場合、その URL はもう使えません。上の手順でワークフローを作り、その URL を同じ SSM パラメータ（`/WhatsNew/URL` または `/WhatsNew/URL/<テナント名>`）に入れてください。Systems Manager の Parameter Store でパラメータを編集するか、`bash deploy.sh` をもう一度実行します。通知の Lambda は記事ごとにパラメータを読むので、再デプロイしなくても新しい URL が使われます。

#### Google Chat の場合（preview）
Google Chat への通知は preview の機能で、実際の Google Chat スペースでの動作はまだ確認していません。[Google Chat の受信 Webhook のドキュメント](https://developers.google.com/workspace/chat/quickstart/webhooks)を参考に、スペースで Webhook を登録し（アプリと統合 > Webhook を追加）、URL をコピーしてください。Google Workspace の組織で受信 Webhook が許可されている必要があります。URL にはトークンが含まれるので共有しないでください。

### 2. Bedrock のモデルを有効にする

既定のモデル（`cdk.json` の `modelIds`）は AWS Marketplace 経由で提供されています。このようなモデルを AWS アカウントで初めて呼ぶと、アカウントがそのモデルを購読します。呼ぶ人には `aws-marketplace:Subscribe`、`aws-marketplace:Unsubscribe`、`aws-marketplace:ViewSubscriptions` の権限が要り、アカウントには AWS Marketplace の購入に使える支払い方法が要ります。通知 Lambda のロールにはこれらの権限がないので、まだ有効でないモデルの呼び出しは `AccessDeniedException` で失敗します（購読の準備をしている最初の 15 分ほどは成功することがあります）。このとき通知 Lambda は `modelIds` の次のモデルで要約し、一覧のどのモデルも呼べなければ、記事は投稿されません。初めて呼ぶと、そのモデルの利用規約（[Serverless Third-Party Model License Agreements](https://aws.amazon.com/legal/bedrock/third-party-models/)）にも同意したことになります。料金は使った分だけです。詳しくは [Request access to models](https://docs.aws.amazon.com/bedrock/latest/userguide/model-access.html) を参照してください。

`deploy.sh` と Management Console は、デプロイの前に全モデルを確かめ、モデルを代わりに有効にできます（[deploy.sh はモデルを先に確かめる](#deploysh-はモデルを先に確かめる) と [モデルの有効化](CONSOLE_ja.md#モデルの有効化) を参照）。モデルを確かめない `cdk deploy` でデプロイするときは、その前に、これらの権限を持つユーザーかロール（例 `AmazonBedrockFullAccess` を付けたもの）で、`modelRegion`（既定 `us-east-1`）の Region で、次のどちらかの方法で各モデルを一度有効にしてください。

- Amazon Bedrock のコンソールで **Model catalog** からモデルを選び、プレイグラウンドで 1 回メッセージを送る。
- または AWS CLI（2.27.42 以降）で次を実行する。一覧は既定の `modelIds` なので、`modelIds` を変えた場合は合わせて変えてください。

  ```bash
  for MODEL in anthropic.claude-sonnet-5-6 anthropic.claude-sonnet-5-5 anthropic.claude-haiku-5-5; do
    TOKEN=$(aws bedrock list-foundation-model-agreement-offers --region us-east-1 \
      --model-id "$MODEL" --query 'offers[0].offerToken' --output text)
    aws bedrock create-foundation-model-agreement --region us-east-1 \
      --model-id "$MODEL" --offer-token "$TOKEN"
  done
  for MODEL in global.anthropic.claude-sonnet-5-6 global.anthropic.claude-sonnet-5-5 global.anthropic.claude-haiku-5-5; do
    aws bedrock-runtime converse --region us-east-1 --model-id "$MODEL" \
      --messages '[{"role":"user","content":[{"text":"Reply with OK."}]}]' \
      --inference-config '{"maxTokens":16}' --query stopReason --output text
  done
  ```

  2 つ目のループは各モデルを 1 回呼びます（短い要求で、モデルの通常の料金がかかります）。呼び出しが成功すれば、そのモデルは有効です。`AccessDeniedException` で失敗したら、2 分ほど待ってから 2 つ目のループをもう一度実行します。`get-foundation-model-availability` が `AVAILABLE` になるのを待つ方法は使わないでください。アカウントで有効にしていないモデルにも `AVAILABLE` を返すことがあります。また、購読があとで失敗する場合でも、最初の 15 分ほどは呼び出しが成功することがあるので、確実にするには 15 分後に 2 つ目のループをもう一度実行してください。このコマンドは公開オファーに同意します。組織がモデルのプライベートオファーを持っている場合は、このコマンドを使わずに管理者に頼んでください（[管理者の方へ](#管理者の方へ)）。

同意のコマンドでは、モデル ID から `global.` や `us.` を外します。モデルを呼ぶときは `modelIds` の ID のまま使います。`modelIds` の先頭だけでなく全部のモデルを有効にしてください。スロットリングや `AccessDeniedException` などで呼び出しが失敗すると、通知 Lambda は次のモデルに切り替えるので、有効でないモデルが 1 つあっても、ほかのモデルが使えれば要約は続きます。ただし、そのモデルに届く記事ごとに失敗する呼び出しが 1 回増え、要約は選んだものより後ろのモデルで作られます。切り替えに頼らず、デプロイの前にモデルを確かめてください（`deploy.sh` と Management Console は自動で確かめます）。各 notifier の `filter.modelIds` のモデルも有効にしてください（`deploy.sh` と Management Console はこれらも確かめます）。呼べないと `topics` の判定が失敗し、すべての記事が通知されます。Claude Opus 4.7 より前の Anthropic のモデル（例 Claude Haiku 4.5）は、Model catalog から初回利用のフォーム（First Time Use）を一度出す必要もあります。一度有効にすれば、通知 Lambda は Marketplace の権限なしでそのモデルを呼べます。

#### deploy.sh はモデルを先に確かめる

`deploy.sh` は、何かを作る前に、デプロイする全モデル（`--model-ids`、なければ `--config` のファイルの `modelIds`、それもなければ `cdk.json` の `modelIds` と、各 notifier の `filter.modelIds`）を、デプロイする人の認証情報で 1 回ずつ呼んで確かめます（短い要求で、モデルの通常の料金がかかります）。確かめた一覧をそのままビルドに渡すので、デプロイされるモデルは確かめたモデルと同じです。アカウントでまだ一度も呼んでいないモデルは、今の認証情報に購読の権限があれば、この最初の呼び出しで有効になり、利用規約にも同意したことになります。Amazon Bedrock のコンソールから初めて呼んだときと同じです。確認を飛ばすには `--skip-model-check` を付けます。

まだ有効でないモデルがあれば、利用規約を示して `accept` の入力を求めます。非対話のときは `--accept-model-terms` を付けたときだけ有効にし、付けなければ終了コード 3 で止まります。モデルは公開オファーで有効にし、もう一度呼んで確かめます。今の認証情報で購読できないとき、またはモデルにオファーが 2 つ以上ある（プライベートオファーがある）ときは、終了コード 4 で止まり、管理者に渡す `model-access-request-<アカウント>-<日付>.md` を書きます。管理者が有効にしたら、同じオプションで `bash deploy.sh --check-models-only` を実行してから、デプロイしてください。購読があとで失敗する場合でも、最初の 15 分ほどは呼び出しが成功することがあるので、モデルを有効にしたら、確実にするには 15 分後にもう一度 `--check-models-only` を実行してください。モデルを有効にするには AWS CLI 2.27.42 以降が要ります（古ければ終了コード 5）。

#### 管理者の方へ

組織で Marketplace の購読を管理者だけに許している場合（サービスコントロールポリシーなど）は、通知を動かすアカウントと Region で、次のどれかを行ってください。

- 上の手順で、管理者がモデルを有効にする。
- デプロイする人のロールに `AmazonBedrockFullAccess` を付けるか、上の CLI の手順のために次のようなポリシーを付ける。1 つ目の文は `AmazonBedrockFullAccess` と同じで、AWS Marketplace で提供されるモデルを Amazon Bedrock 経由でだけ購読できます。サービスコントロールポリシーで `aws-marketplace:Subscribe` を拒否している場合は、その例外にも同じロールを加えてください。

  ```json
  {
    "Version": "2012-10-17",
    "Statement": [
      {
        "Effect": "Allow",
        "Action": [
          "aws-marketplace:Subscribe",
          "aws-marketplace:ViewSubscriptions",
          "aws-marketplace:Unsubscribe"
        ],
        "Resource": "*",
        "Condition": { "StringEquals": { "aws:CalledViaLast": "bedrock.amazonaws.com" } }
      },
      {
        "Effect": "Allow",
        "Action": [
          "bedrock:GetFoundationModelAvailability",
          "bedrock:ListFoundationModelAgreementOffers",
          "bedrock:CreateFoundationModelAgreement"
        ],
        "Resource": "*"
      }
    ]
  }
  ```

- 管理アカウントで購読し、AWS License Manager で組織、組織単位（OU）、またはこのアカウントに配る（[Manage model subscriptions across your organization](https://docs.aws.amazon.com/bedrock/latest/userguide/managed-entitlements.html)）。アカウントを指定して配った場合は、そのアカウントで grant を受け入れて有効にするまで、モデルを呼べません。

購読はアカウントごとです。通知をデプロイするすべてのアカウントで有効にしてください。

### 3. デプロイ

[CloudShell](https://console.aws.amazon.com/cloudshell/home) を開き、以下を実行します:

```bash
git clone https://github.com/aws-samples/whats-new-summary-notifier.git
cd whats-new-summary-notifier
bash deploy.sh
```

対話ウィザードが通知先、言語、Webhook URL を順に質問します。デプロイは AWS CodeBuild 経由で実行されるため、Docker や Node.js のセットアップは自動で行われます。

スタックが自分でロググループを作るようになる前にデプロイしたスタックを更新すると、Lambda のログの書き込み先が、スタック名で始まる新しい 2 つのロググループに変わります（[Lambda のログ](#lambda-のログ)）。古い `/aws/lambda/...` のロググループは残りますが、新しいイベントは入らず、中のイベントは 14 日で消えます。古いロググループに付けたメトリクスフィルタ、サブスクリプションフィルタ、Logs Insights の保存クエリは新しいログに当たらなくなるので、新しいロググループに付け直してください。

#### 非対話モード

```bash
bash deploy.sh --non-interactive \
  --webhook-url "https://hooks.slack.com/..." \
  --destination slack \
  --language japanese
  # 任意: --accept-model-terms（「deploy.sh はモデルを先に確かめる」を参照）
```

## マルチテナントデプロイ

`--tenant` オプションで完全に分離されたスタックをデプロイできます。本番環境に影響を与えずにテスト環境を構築する際に便利です。

```bash
bash deploy.sh --tenant test \
  --webhook-url "https://hooks.slack.com/..." \
  --destination slack \
  --language japanese \
  --non-interactive
```

### 設定ファイルの利用

テナントごとの設定を `tenants/` ディレクトリに JSON ファイルとして管理できます。

```bash
cp tenants/test.example.json tenants/myteam.json
```

```json
{
  "tenant": "myteam",
  "notifiers": {
    "AwsWhatsNew": {
      "destination": "slack",
      "summarizerName": "AwsSolutionsArchitectJapanese",
      "webhookUrlParameterName": "/WhatsNew/URL/myteam",
      "rssUrl": { "What's new": "https://aws.amazon.com/about-aws/whats-new/recent/feed/" }
    }
  }
}
```

設定ファイルを指定してデプロイ:

```bash
bash deploy.sh --config tenants/myteam.json --webhook-url "https://..."
```

`deploy.sh` はファイルを手元で読み、すべてのキーをビルドに渡します。CodeBuild が clone するリポジトリにファイルを置く必要はありません。オプションはファイルより、ファイルは `cdk.json` より優先されます。

- `--tenant` は `tenant` より、`--model-ids` は `modelIds` より優先されます（どちらもなければ `cdk.json` の `modelIds` を使います）。`deploy.sh` はデプロイするモデルを確かめます。ファイルに `modelRegion` があれば、そのリージョンで確かめます。
- ファイルの `notifiers` はそのままデプロイされ、Webhook URL は notifier の `webhookUrlParameterName` の SSM パラメータに保存されます（`--ssm-param` で名前を変えられます）。`deploy.sh` が保存する Webhook URL は 1 つなので、ファイルの notifier はすべて同じパラメータを使う必要があります。Webhook が複数あるときは `cdk deploy -c config=...` を使ってください。`--destination` か `--language` を付けると、ファイルがないときと同じく、オプションから作った 1 つの notifier がファイルの notifiers の代わりにデプロイされます。対話モードで送信先と言語を尋ねるのは、ファイルに `notifiers` がないときだけです。
- `--alarm-email` と `--alarm-topic-arn` は、ファイルの `alarms` の通知先を置き換えます。`--no-new-entries-days` はファイルの `noNewEntriesDays` を置き換えます。ファイルのそのほかのアラーム設定は残ります。
- `summarizers` や `lambdaLogFormat` など、そのほかのキーはファイルの値がデプロイされます。

ファイルがないとき、JSON として読めないとき、JSON オブジェクトでないとき、`modelIds`・`notifiers`・`alarms`・`summarizers`・`modelRegion` の形が違うときは、AWS を呼ぶ前に終了コード 1 で止まります。

CDK を直接使う場合:

```bash
cdk deploy -c config=tenants/myteam.json
```

**設定の優先順位**（高い順）: `deploy.sh` のオプション、設定ファイルの値、`cdk.json` のデフォルト値の順です。設定ファイルに書いたキーは、`cdk.json` の同じキーを丸ごと置き換えます（たとえばファイルに `summarizers` を書くと、`cdk.json` の summarizer はすべて使われません）。設定ファイルにはテナント固有の差分のみ記載すれば OK です。

| リソース | 本番 | テスト (`--tenant test`) |
|---|---|---|
| スタック名 | `WhatsNewSummaryNotifierStack` | `WhatsNewSummaryNotifier-test` |
| DynamoDB テーブル | 別テーブル | 別テーブル |
| Lambda 関数 | 別関数 | 別関数 |
| EventBridge ルール | 別ルール | 別ルール |
| SSM パラメータ | `/WhatsNew/URL` | `/WhatsNew/URL/test` |

## Management Console からのデプロイ

GUI ベースのデプロイには [Management Console](CONSOLE_ja.md) を使用できます:

```bash
npm run dev:console
```

Management Console では、ビジュアル設定エディタ、Bedrock モデルのサジェスト、リアルタイムビルド監視を備えたテナントのデプロイ・更新・削除が可能です。ローカルのソースコードからデプロイするため、GitHub への push は不要です。

デプロイと更新を始める前に、コンソールは `deploy.sh` と同じ方法で全モデルを確かめ、まだ有効でないモデルは、同意の欄に印を付けたときだけ有効にします。[モデルの有効化](CONSOLE_ja.md#モデルの有効化) を参照してください。

## 手動デプロイ（上級者向け）

CodeBuild を使わずローカル環境からデプロイする場合。

**前提条件:** Node.js 22+, Docker, [AWS CDK CLI](https://docs.aws.amazon.com/cdk/v2/guide/getting_started.html)

```bash
npm install
cdk bootstrap   # 初回のみ
cdk synth        # 検証
cdk deploy
```

マルチテナント: `cdk deploy -c tenant=test`

`cdk deploy` は Bedrock のモデルを確かめません。先に [Bedrock のモデルを有効にする](#2-bedrock-のモデルを有効にする) の手順でモデルを有効にしてください。

## 設定リファレンス

設定は `cdk.json` の `context` で管理します。

### 共通設定
| キー | 説明 |
|---|---|
| `modelRegion` | Bedrock API 呼び出しのソースリージョン（デフォルト: `us-east-1`） |
| `modelIds` | フォールバック順に試行されるモデル ID の配列 |
| `lambdaLogFormat` | 任意。`JSON` で両方の関数のログを JSON にします。`TEXT` または未設定ならテキストのままです（[Lambda のログ](#lambda-のログ)） |

### summarizers
| キー | 説明 |
|---|---|
| `outputLanguage` | 要約の出力言語 |
| `persona` | モデルに与える役割（ペルソナ） |

### notifiers
| キー | 説明 |
|---|---|
| `destination` | `slack`、`teams`、`googlechat` のいずれか（Google Chat は preview で、実際のスペースでは未確認） |
| `summarizerName` | 使用する summarizer の名前 |
| `webhookUrlParameterName` | Webhook URL を格納する SSM Parameter Store 名 |
| `rssUrl` | RSS フィード URL（複数指定可） |
| `schedule` | （オプション）RSS 取得の CRON スケジュール |
| `filter` | （オプション）通知する記事の絞り込み。下を参照 |

**スケジュール例**（15 分ごと）:
```json
"schedule": { "minute": "0/15", "hour": "*", "day": "*", "month": "*", "year": "*" }
```

### 記事の絞り込み（オプション）
`filter` を書かなければ、これまでどおり新着記事をすべて要約して通知します。notifier に `filter` を足すと、通知する記事を絞り込めます。

```json
"filter": {
  "categories": ["general:products/amazon-bedrock", "marketing:marchitecture/artificial-intelligence"],
  "topics": ["生成 AI を使ったアプリケーション開発"],
  "modelIds": ["global.anthropic.claude-haiku-5-5"]
}
```

| キー | 説明 |
|---|---|
| `categories` | （オプション）RSS のカテゴリタグ。記事のタグのどれかが値と同じか、値に `/` を続けた文字列で始まるときに残します（`general:products` なら製品のタグすべて）。大文字と小文字は区別しません。タグの無い記事は残します。クローラーが判定し、Bedrock は呼びません |
| `topics` | （オプション）話題を文で書いた一覧。要約の前に、要約する文（記事の本文、または RSS の説明文。「記事本文の取得」を参照）がどれかの話題に関係するかをモデルに判定させ、はっきり「関係しない」と答えた記事だけを飛ばします（`summary_status` は `filtered`）。判定に失敗したときや答えがはっきりしないときは通知します |
| `modelIds` | （オプション）`topics` の判定に使うモデル（順に試します）。省略すると `modelIds` を使います。小さいモデルにすると追加の費用を抑えられます |

`topics` の判定は、`categories` を通った記事 1 件につき Bedrock の呼び出しが 1 回増えます。あとで `filter` を変えたり外したりしても、それまでに外した記事がまとめて通知されることはありません。`filter` の形が誤っているときや、設定が Lambda の環境変数（4 KB）や EventBridge のターゲット入力（8,192 文字）に収まらないときは、`cdk synth` がメッセージを出して止まります。

1 つの notifier の `rssUrl` の 2 つ以上のフィードに同じ記事（同じリンク）があるとき、クローラーはその記事を、最初に読んだフィード（両方にあるときは `rssUrl` で先のフィード）から 1 回だけ保存し、そのフィードのタグだけで `categories` を確かめます。フィードによって記事のタグが違うと、もう一方のフィードのタグは当てはまるのに、記事が外れることがあります。これを避けるには、それぞれのフィードが使うタグを `categories` に入れるか、同じ記事を載せるフィードを 1 つの notifier に入れないでください。

### 記事本文の取得
通知 Lambda は RSS の各記事の URL を開き、`<main>`、なければ `<article>`、なければ `<body>` の文字（ナビゲーション、ヘッダー、フッター、スクリプトは除く）を 50,000 字まで要約します。ページを取得できないときや本文が 200 字に満たないときは、RSS の説明文（description）を要約します。どちらも無いときは投稿せず、項目の `summary_status` を `failed` にします。DynamoDB の項目の `summary_source` に、どちらを使ったかが入ります。

リクエストは `whats-new-summary-notifier` の User-Agent を付け、公開の `http`/`https` のアドレスにだけ送ります（リダイレクトのたびに確認し、5 回まで）。タイムアウトは 10 秒、ダウンロード全体の上限は 20 秒、大きさの上限は 5 MB です。

### 通知できなかったとき
投稿の前の失敗のうち、次の回には起きないかもしれないもの（Bedrock のスロットリングや 5xx エラー、Webhook が 429 や 5xx を返す、接続できない、タイムアウト）では、通知 Lambda はエラーで終わり、Lambda がその記事を 2 回まで再試行します。最後の試行でも失敗したときは、項目に `summary_status` = `failed` と、`retries exhausted:` で始まる `failure_reason` を書きます。ストリームで 6 時間を超えて待った記事は再試行しません。通知 Lambda は試行の回数を項目の `notify_attempts` に数え、項目にすでに `summary_status` がある記録では何もしないので、同じ記録が 2 回届いても 2 回投稿しません。投稿の前に要約を項目の `pending` 属性に保存し、再試行ではその要約を使って、記事の取得・判定・要約をやり直さずに投稿します。`completed` を書くときに `pending` は消えます。Management Console は `pending` を表示しません。

それ以外の失敗（要約する文が無い、Webhook の 4xx、`modelIds` のどのモデルも呼べない）は、DynamoDB の項目に `summary_status` = `failed` と `failure_reason` を書き、再試行しません。全モデルが失敗したときの `failure_reason` は最後のモデルのエラーで、ほかのモデルのエラーはログに出ます。`failure_reason` に `AccessDeniedException` があり AWS Marketplace に触れているときは、そのモデルがアカウントで有効になっていません（[Bedrock のモデルを有効にする](#2-bedrock-のモデルを有効にする)）。Webhook に要求を送ったのに 10 秒以内に答えが返らなかったときも、すでに投稿されているかもしれないので `failed` にします。`failed` や `filtered` を DynamoDB に書けなかったときは、通知 Lambda はエラーで終わり、状態が残らないままにせずに記事を再試行します。通知 Lambda はタイムアウトまで 45 秒以上残っているときだけ投稿を始め、投稿のあとは時間が残っていれば `completed` の書き込みをやり直します。まれに同じ記事を 2 回投稿する場合は、[配信は少なくとも 1 回](#配信は少なくとも-1-回)を参照してください。

再試行しても失敗したときは、失敗したストリームの記録についてのメッセージ（記事そのものは含まない）を名前に `NotifyFailureQueue` を含む SQS キューに送ります。キューはメッセージを 14 日間保持します。スタックは CloudWatch アラームを 2 つ作ります。1 つはこのキューにメッセージがあるとき、もう 1 つは通知 Lambda がストリームから 30 分を超えて遅れたとき（`IteratorAge`）に鳴ります。`alarms` を設定しない限り、アラームにアクションはありません（「アラームの通知」を参照）。投稿されなかった記事は、`summary_status` が `failed` の項目と、`filter_result` の無い項目のうち `summary_status` が無いもの（6 時間を超えた記録など）です。

### 配信は少なくとも 1 回

このスタックは、新しい記事を取りこぼさないことを優先して作っています。そのため、まれに同じ記事を 2 回投稿することがあります。チャットのチャネルに同じ記事の投稿がすでにあるかは確かめません。次の場合に、記事が 2 回投稿されたり、チャネルに届いているのに `failed` と記録されたり、状態が残らなかったりします。

- **投稿されたあとに Webhook が 5xx を返す。** チャットのサービスの手前にあるプロキシやゲートウェイが、サービスがメッセージを表示したあとで 502 や 504 を返すことがあります。通知 Lambda は Webhook の 5xx をすべて「投稿されていない」として記事を再試行するので（「通知できなかったとき」を参照）、同じ記事がさらに 2 回まで投稿されることがあります。5xx で再試行するのは、サービスが本当に使えなかったときに記事を届けるためです。同じ記事の 2 回目の投稿がよく見られるときは、Webhook やその手前のプロキシの配信ログを確かめてください。
- **Webhook が答えを返さない。** 要求を送ったのに 10 秒以内に答えが返らなかったときは、記事を再試行しないので、2 回投稿することはありません。項目には `summary_status` = `failed` と、`the message may have been posted` を含む `failure_reason` が入り、記事はチャネルに届いていることがあります。このような記事を手で投稿する前に、チャネルにすでにないかを確かめてください。この `failed` も書けなかったときは、通知 Lambda はエラーで終わって記事を再試行するので、2 回投稿されることがあります。
- **投稿のあと、`completed` を書く前に通知 Lambda が止まる。** 投稿のあとに関数がメモリや時間を使い切るなどしてエラーで終わると、Lambda はその記録を再試行します。項目にはまだ `summary_status` が無いので、再試行で記事がもう一度投稿されます。
- **`completed` を書けない。** 通知 Lambda は投稿のあと、時間が残っている間は `completed` の書き込みを 3 回まで試します。すべて失敗したときは、ERROR のレベルで `was posted, but the completed status could not be written` をログに出し、エラーにせずに終わります。Lambda はその記録を再試行しないので、記事の投稿は 1 回です。項目には `pending` が残り、`summary_status` が無いので、投稿されなかった記事と同じに見えます。手で投稿する前に、チャネルかログを確かめてください。記事がもう一度投稿されるのは、Lambda が同じストリームの記録をもう一度届けたときだけです。[イベントソースマッピングはまれにこれを行います](https://docs.aws.amazon.com/lambda/latest/dg/invocation-eventsourcemapping.html)。
- **削除のあとにスタックをデプロイし直す、または notifier の名前を変える。** クローラーが直近 7 日の記事を新しい記事として見つけ、もう一度投稿します。[削除のあとのデプロイ](#削除のあとのデプロイ)を参照してください。

### アラームの通知（オプション）
`alarms` を書かなければ、スタックの CloudWatch アラームにアクションは無く、ALARM になっても誰にも知らされません。`cdk.json`（またはテナントの設定ファイル）に `alarms` を足すと、スタックのどのアラームが ALARM になったときも、OK に戻ったときも、メールか自分の SNS トピックに知らせます。

```json
"alarms": { "email": "ops@example.com" }
```

```json
"alarms": { "topicArn": "arn:aws:sns:us-east-1:<アカウント ID>:my-alarm-topic" }
```

| キー | 説明 |
|---|---|
| `email` | スタックが SNS トピックと、そのトピックへのメールの購読を作ります。トピックは TLS での要求だけを受け付け、このアカウントの CloudWatch アラームだけが発行できます。保存時の暗号化はしません。CloudWatch アラームは AWS 管理キー `alias/aws/sns` で暗号化したトピックに発行できず、通知の中身はアラーム名、状態、しきい値だけです |
| `topicArn` | スタックと同じリージョンにある既存の SNS 標準トピック（Amazon Q Developer in chat applications で Slack に流すトピックなど）。スタックはアラームのアクションに足すだけで、トピックとそのポリシーは変えないので、トピックポリシーで `cloudwatch.amazonaws.com` に発行を許してください。カスタマー管理キーで暗号化したトピックはこちらを使います。キーポリシーで `cloudwatch.amazonaws.com` に `kms:Decrypt` と `kms:GenerateDataKey*` も許してください |
| `noNewEntriesDays` | 新しい記事がこの日数（1〜7）続けて通知 Lambda に届かなかったときに ALARM になるアラームも作ります。スタックの全 notifier の記事を合わせて数えるので、どのフィードが止まったかは分かりません。クローラーのアラームでは拾えないもの（記事に日付が無くて読み飛ばされるフィード、移転したフィード、無効になったスケジュールのルール）を拾います。新しいアラームは作られてから 2 日は評価しないので、新しいスタックが最初のクロールの前に ALARM になることはありません。What's New はほぼ毎日新しい記事があります。静かな週があるフィードでは、書かないか大きめの数にしてください |

`email` と `topicArn` はどちらか 1 つだけを書きます。`noNewEntriesDays` はどちらとも、また単独でも書けます（単独のときアラームにアクションはありません）。値の形が違うとき、トピックが別のリージョンにあるときは、`cdk synth` がメッセージを出して止まります。`deploy.sh` では `--alarm-email <アドレス>` か `--alarm-topic-arn <ARN>` を付け、必要なら `--no-new-entries-days <N>` も付けます（対話モードでもメールアドレスを尋ねます）。スクリプトがこれらの値を、`--config` のファイルの `alarms` に重ねて、`alarms` としてビルドに渡します。更新のたびに同じオプションを付けるか、`--config` のファイルに `alarms` を書いておいてください。どちらもなしに更新すると通知が外れます。Management Console では GUI エディタの「Alarm notifications」に入力します。更新のときは、スタックがデプロイされたときの設定が入った状態で開きます。

- **購読を確認する。** デプロイのあと、SNS がそのアドレスに確認のメールを送ります。メールのリンクを押すまで何も届きません（迷惑メールのフォルダも見てください）。48 時間以内に確認されない購読は SNS が消します。同じアドレスのまま再デプロイしても、スタックの購読のリソースは変わらないので確認のメールは送り直されません。`email` を一度別の値にして（または消して）デプロイし、戻してもう一度デプロイするか、SNS のコンソールで同じアドレスを購読し直してください（その購読はスタックの外のものになります）。
- **試す。** 確認のあと、`aws cloudwatch set-alarm-state --alarm-name <アラーム名> --state-value ALARM --state-reason test` で通知が 1 通届きます。アラームは次の評価で本来の状態に戻ります。
- **手で付けたアクション。** `alarms` を書かなければ、更新で既存のアラームは変わらないので、CloudWatch のコンソールで手で付けたアクションは残ります。`alarms` を書くと、CloudFormation がアラームをスタックのアクションだけで書き直すので、手で付けたアクションは消えます。そのトピックを `topicArn` に書いてください。
- **公開した fork にメールアドレスをコミットしない。** `alarms` はコミットしないテナントの設定ファイルに書くか（`cdk deploy -c config=tenants/myteam.json`）、コマンドラインで渡してください（`cdk deploy -c alarms='{"email":"ops@example.com"}'`）。

### Lambda のログ
それぞれの Lambda 関数は、スタックが作るロググループに書き込みます。保持期間は 14 日です。名前は CloudFormation が付け、通知の Lambda は `<スタック名>-NotifyNewEntryLogGroup...`、クローラーは `<スタック名>-NewsCrawlerLogGroup...` です。次のように探せます。

```bash
aws logs describe-log-groups --log-group-name-prefix WhatsNewSummaryNotifier --query 'logGroups[].logGroupName'
```

以前のバージョンから更新して 14 日の間は、それより前のイベントが `/aws/lambda/<スタック名>-NotifyNewEntry...` と `/aws/lambda/<スタック名>-newsCrawler...` に残っています。更新の前後をまとめて調べるときは、Logs Insights で両方のロググループを選んでください。

`cdk.json` かテナントの設定ファイルに `"lambdaLogFormat": "JSON"` を書くと、ログが JSON になります。アプリのログの各行に `timestamp`、`level`、`message`、`requestId`（例外なら `errorType` と `stackTrace` も）が入るので、Logs Insights で `filter level = "ERROR"` のように検索でき、Lambda のアプリケーションとシステムのログレベル（どちらも `INFO`）が効きます（[JSON とテキストのログ形式](https://docs.aws.amazon.com/lambda/latest/dg/monitoring-cloudwatchlogs-logformat.html)）。メトリクスの行と、クローラーのフィード全体の行は変わりません。JSON の行は長くなるので、ログの保存量は少し増えます。形式を変えても、すでに書かれたログは変わりません。

### メトリクス
通知 Lambda は、処理したストリームの記録ごとに、CloudWatch の埋め込みメトリクス形式（EMF）のログを 1 行書きます。CloudWatch はそこから `WhatsNewSummaryNotifier` 名前空間の 6 つのメトリクスを作ります。次元は `FunctionName`（通知 Lambda の名前。スタックごとに別になります）の 1 つだけです。どれも記録ごとに 0 か 1 です。

| メトリクス | 1 になるとき | アラーム |
|---|---|---|
| `Notified` | 記事を投稿した | - |
| `Filtered` | `filter.categories` か `topics` の判定で記事を外した | - |
| `Failed` | 記事をあきらめ、項目に `summary_status` = `failed` を書いた（Webhook の 4xx、モデルを使う権限が無い、本文が無い、再試行を使い切った） | 1 時間の合計が 1 以上 |
| `RelevanceFailOpen` | `topics` の判定でどのモデルからも有効な答えが返らず、判定なしで投稿した | 1 時間の合計が 1 以上。`filter.topics` のある notifier があるときだけ |
| `ModelFallback` | 要約で `modelIds` の次のモデルに切り替えた（スロットリング、`AccessDeniedException`、想定外の出力など） | 1 時間の `ModelFallback / (Notified + Failed)` >= 0.5 |
| `DescriptionFallback` | 記事のページが使えず、RSS の説明文を要約した | - |

`Notified + Filtered + Failed` がその期間に処理を終えた記事の数なので、`ModelFallback` や `DescriptionFallback` をその割合としてグラフにできます。`ModelFallbackAlarm` は、1 時間に要約した記事（`Notified + Failed`。フィルターで外した記事は要約しません）の半分以上が後ろのモデルに切り替えたときに ALARM になります。`modelIds` に有効でないモデルがあると、後ろのモデルが使えるあいだは `Failed` には出ずにここに出ます。どのモデルがなぜ失敗したかは、通知 Lambda のログで `falling back to next model` を検索してください。記事の少ない時間帯には、スロットリング 1 回でも ALARM になることがあります。再試行した記録は、そのたびに劣化の数だけを入れた行を書きます。どの記事・notifier・モデルかはメトリクスでは分からないので、EMF の行の前後のログで確かめます。Bedrock のトークン数、レイテンシー、スロットリングはモデルごとに `AWS/Bedrock` 名前空間にあるので、数え直しません。費用は us-east-1 で、カスタムメトリクス 6 個が 1 個あたり月 0.30 ドル（1 スタックで 1.80 ドル）、アラームが読むメトリクス 1 個あたり月 0.10 ドル（3 個を読む `ModelFallbackAlarm` は 0.30 ドル）です（[CloudWatch の料金](https://aws.amazon.com/cloudwatch/pricing/)）。

### クロールが失敗したとき
クローラーは notifier のすべての RSS フィードを読んでから、フィードを取得・解析できなかった（15 秒応答しないホストを含む）、記事を DynamoDB に書けなかった（保存済みの記事は失敗ではありません）のどちらかがあれば失敗します。7 日の判定は記事ごとの日付（`pubDate`、Atom では `updated`）で行います。読める日付の無い記事はレベル WARNING のログ（`skip an entry without a readable date`）を出して飛ばし、クロールの失敗にはしません。失敗したクロールは Lambda が 2 回（1 分後と、さらに 2 分後）再試行し、そのあと捨てます。次の毎時のクロールがフィードの直近 7 日分を読み直すので、問題が数日のうちに直れば記事は失われません。

スタックのクローラーの `AsyncEventsDropped` メトリクスのアラームは、クロールが捨てられると ALARM になります（アクションが付くのは `alarms` を設定したときだけです）。どのフィードがなぜ失敗したかは、クローラーのロググループで `ERROR` を検索してください。レベルが ERROR の行に、フィードとエラーが書かれています。このアラームができる前は、こうしたクロールはエラーにならずに終わっていました。すでに壊れているフィードがあると、更新のすぐあとにアラームが ALARM になります。

## スタックの削除

```bash
bash deploy.sh --destroy                # デフォルトスタック
bash deploy.sh --destroy --tenant test  # 特定テナント
```

スクリプトは CodeBuild のビルドで CDK スタックを削除し、そのビルドの終了を待ちます。ビルドが成功すると、CodeBuild プロジェクト、IAM ロール、SSM パラメータを削除します。ビルドが失敗した場合はこれらを残してエラーで終了するので、ビルドログを確認してから同じコマンドをもう一度実行してください。

ビルドの終了を待っている間にスクリプトが止まると（Ctrl+C、ターミナルを閉じた、CloudShell のセッションが切れたなど）、ビルドは CodeBuild で動き続けますが、片付けは実行されないので、CodeBuild プロジェクト、IAM ロール、SSM パラメータが残ります。同じ `deploy.sh --destroy` のコマンドをもう一度実行してください。もう一度 destroy のビルドが動き（スタックがすでに消えていても成功します）、そのあとで 3 つを削除します。

手動削除: `cdk destroy` または `cdk destroy -c tenant=test`

同じテナントのデプロイ、更新、削除は、`deploy.sh` からでも Management Console からでも、いま動いているビルドが終わるまで新しく始めないでください。これらはテナントごとに 1 つの CodeBuild プロジェクトを共有し、デプロイと更新はビルドを始める前にプロジェクトのソースを書き換えるので、同時に始めたビルドがもう一方のソースで動くことがあります。

### 削除のあとに残るもの

スタックを削除しても、次のリソースはアカウントとリージョンに残ります。

| リソース | 名前 | 残る理由 |
|---|---|---|
| DynamoDB テーブル（RSS の履歴） | `<スタック名>-WhatsNewRSSHistory...` | テーブルは CDK の既定の削除ポリシー `RETAIN` のままなので、CloudFormation が削除を飛ばします（`DELETE_SKIPPED`） |
| Lambda のロググループ（2 つ） | `<スタック名>-NotifyNewEntryLogGroup...`、`<スタック名>-NewsCrawlerLogGroup...` | 削除ポリシーで、スタックを削除してもログを残します（`DELETE_SKIPPED`） |
| 古い Lambda のロググループ（3 つ。スタックが自分でロググループを作るようになる前に最初にデプロイしたスタックだけ） | `/aws/lambda/<スタック名>-NotifyNewEntry...`、`-newsCrawler...`、`-LogRetention...` | 以前の `logRetention` の設定がスタックの外で作ったものです |
| CodeBuild のロググループ | `/aws/codebuild/whats-new-summary-notifier[-<テナント名>]` | CodeBuild が作ります。`deploy.sh` はプロジェクトを消しますが、ログは消しません |
| CDKToolkit スタックとその資産バケット | `CDKToolkit`、`cdk-hnb659fds-assets-<アカウント ID>-<リージョン>` | `cdk bootstrap` が作り、同じアカウントとリージョンのすべての CDK アプリが共有します。CDKToolkit を削除してもバケットは残ります（`DELETE_SKIPPED`） |
| Management Console のソースバケット（[Management Console](CONSOLE_ja.md) を使ったときだけ） | `wnsn-deploy-<アカウント ID>-<リージョン>-an` | 同じアカウントとリージョンでコンソールからデプロイしたすべてのテナントが共有します。コンソールのクリーンアップはこのバケットを消しません。`source/` 以下の zip はライフサイクルのルールで 7 日後に消えます。空のバケットには保存の料金がかかりません |

`<スタック名>` は `WhatsNewSummaryNotifierStack`、テナントなら `WhatsNewSummaryNotifier-<テナント名>` です（ロググループの名前では長い名前が途中で切られます）。削除する場合は、destroy が終わってから次のように実行します。

```bash
# DynamoDB テーブル（保存した記事と要約が消えます）
aws dynamodb list-tables --query "TableNames[?contains(@, 'WhatsNewRSSHistory')]"
aws dynamodb delete-table --table-name <テーブル名>

# ロググループ
aws logs describe-log-groups --log-group-name-prefix WhatsNewSummaryNotifier --query 'logGroups[].logGroupName'
aws logs describe-log-groups --log-group-name-prefix /aws/lambda/WhatsNewSummaryNotifier --query 'logGroups[].logGroupName'
aws logs describe-log-groups --log-group-name-prefix /aws/codebuild/whats-new-summary-notifier --query 'logGroups[].logGroupName'
aws logs delete-log-group --log-group-name <ロググループ名>

# Management Console のソースバケット（このリージョンにコンソールでデプロイしたテナントが残っていないときだけ）
aws codebuild list-projects --query "projects[?starts_with(@, 'whats-new-summary-notifier')]"
aws s3api head-bucket --bucket wnsn-deploy-<アカウント ID>-<リージョン>-an --expected-bucket-owner <アカウント ID>
aws s3 rm s3://wnsn-deploy-<アカウント ID>-<リージョン>-an/source/ --recursive
aws s3api delete-bucket --bucket wnsn-deploy-<アカウント ID>-<リージョン>-an --expected-bucket-owner <アカウント ID>
```

CDKToolkit は、同じアカウントとリージョンでほかの CDK アプリが使っていないときだけ削除してください。資産バケットはバージョニングが有効なので、オブジェクトのすべてのバージョンと削除マーカーを消してからバケットを削除します（S3 コンソールの「空にする」を使ってから削除するなど）。コンソールのソースバケットは、自分でバージョニングを有効にしていなければバージョニングされていません。有効にしている場合は、期限切れの zip が古いバージョンとして残って料金がかかり続け、すべてのバージョンと削除マーカーを消してからでないとバケットを削除できません。ほかのテナントやスタックのテーブルやロググループも同じ接頭辞に当たることがあるので、削除する前に名前を 1 つずつ確かめてください。

### 削除のあとのデプロイ

削除のあとにデプロイし直したスタックは、新しい空の DynamoDB テーブルを使います（古いテーブルは残りますが使いません）。最初のクロールで直近 7 日の記事をすべて新しい記事として見つけるので、それらの記事がチャネルにもう一度投稿されます。起きるのは 1 回だけで、記事が失われることはありません。保存した記事は notifier の名前で区別しているので、notifier の名前を変えたときも、その notifier で同じことが起きます。

- 設定を変えるときは、スタックを削除せずに更新してください。同じテナントで `deploy.sh` をもう一度実行するか、Management Console の **Update** を使います。更新ではテーブルはそのまま残ります。
- 削除してデプロイし直すときは、直近 1 週間の記事がもう一度投稿されることをチャネルの利用者に伝えておいてください。
