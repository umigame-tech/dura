# dura

AI エージェントのループ（オーケストレーターとサブエージェント）が共有する「作業状態」を、セッションの外に置いておくためのサーバーです。
REST API を正本とし、Web UI と CLI はその上に載る公式クライアントです。

## 考え方

1 つの作業を **State** と呼び、その中身を 2 種類に分けて持ちます。

| 種類 | 用途 | 書き方 |
| --- | --- | --- |
| **セクション** | `goal` / `plan` / `design` / `tasks` など、名前を自由に決められる Markdown 文書です | 上書きします。version による楽観ロックを使い、更新のたびに全文スナップショットを revision として残します |
| **ジャーナル** | `report` / `decision` / `note` などの記録です | 追記だけを行います。seq はサーバーが採番するので、並列に書いても衝突しません |

ジャーナルが長くなったら、オーケストレーターが**再開用の要約**（State ごとに 1 つ）を書きます。要約は本文と「ジャーナルの何番まで反映したか」（`coveredThroughSeq`）を 1 つの版として保存し、セクションと同じく version で楽観ロックします。新しいセッションは要約と、それより後のジャーナルだけを読めば作業を再開できます。

新しいセッションは、次の順に読んで作業を再開します（手順の正本は `/api/guide` の Reading です）。

1. 要約を読み、反映済みの seq（`C`、要約がなければ 0）を確かめる
2. セクションと、`C` より後のジャーナルをすべて読む（1 ページ 100 件・本文 2000 文字までを目安に、未読がなくなるまでページを進める）
3. `C` 以前の経緯は、必要なときだけ検索や `before` でさかのぼる

前のセッションで覚えた seq からではなく、必ず要約から読み始めます。要約がない State や未読が多い State では、1 ページ読むごとにオーケストレーターが要約を更新するので、途中で中断しても読んだ分を失わず、全履歴を一度に読み込まずに済みます。

**画像**（PNG / JPEG / WebP / GIF、1 枚 10 MB まで）は State に属し、セクション・ジャーナル・要約・status note の Markdown から `![説明](/api/states/:id/images/:imageId)` で表示します。エージェントは CLI の `dura image put` や MCP の `upload_image` で、人間は Web UI の入力欄への貼り付け・ドラッグ＆ドロップか、入力欄の下の「Add image」ボタン（スマートフォンではカメラも選べます）でアップロードします。ボタンは JavaScript が動くときだけ出し、動かないときも画像なしで操作できます。State の画面の「Images」から、その State の画像の一覧と参照用の Markdown を見られます。画像は自動では消さず（古い版やジャーナルが参照し続けるため）、誤ってアップロードした画像は、この一覧から人間だけが削除できます。

**Connection** は、開発フェーズや大きな機能ごとに分けた State どうしをつなぐ、向きのないリンクです。同じ 2 つの State の間には 1 本だけ作れます。説明文は「α から見た β」と「β から見た α」の 2 つを持ち、どちらも必須で、各 State の画面とレスポンスには自分から見た説明文だけを出します。`GET /api/states/:id`（`show_state`）は Connection の一覧（相手の ID・タイトル・status と、この State から見た説明文）を JSON と Markdown の両方に含め、Markdown では status の直後、セクションより前に置きます。相手の goal は含めないので、相手の State は作業に関係があるときだけ読みます。人間は Web UI の State の画面で相手の State へのリンクと説明文を見られ、「Connections」の画面で作成・編集・削除できます（入力欄のラベルに両方の State のタイトルが入ります）。State の作成フォームでも、既存の State を選んで同時につなげます。説明文の既定値は、新しい State から見た既存の State が「The previous state」、既存の State から見た新しい State が「The next state」で、2 つを入れ替えるボタンがあります（JavaScript が動くときだけ）。「Connections」の画面の「Create a new state connected to this one」から開くと、その State を選んだ状態で作成フォームが開きます。エージェントの作成・編集・削除は CLI（`dura connect` / `dura connection edit` / `dura disconnect`、一覧は `dura connections`）か MCP（`create_connection` / `update_connection` / `delete_connection`、一覧は `list_connections`）で行い、両方の State に書き込めるトークンだけが操作できます。トークンが読めない State との Connection は、一覧に出しません（説明文から相手の内容が漏れるため）。

サブエージェントはジャーナルに `report` を追記するだけにして、セクションの更新はオーケストレーターが担います。
こうすると追記同士は競合しないため、ロックや claim の仕組みが要りません。

State の status は `active` / `waiting` / `completed` / `abandoned` の 4 つです。
`waiting`（人間の判断待ち）か `completed` に変わると、Web Push と Webhook で通知します。
`waiting` にするときは、status note に加えて複数の問い（`questions`。各問いは本文と、短いラベルと任意の説明文を持つ選択肢）を渡せます。各問いの答えは、選択肢のどれかか自由記述（「その他」）のどちらかで、すべての問いにまとめて答える形です。`waiting` に変わるたびにサーバーは「質問」を記録して ID を振り、レスポンスの `question` と `GET /api/states/:id` で返します（問いを渡さなければ status note が問いになります）。
人間は Web UI の State の画面で、各問いの選択肢か「Other」（自由記述、画像も貼れる）を選んで返信します。返信は問いと答えをまとめた `decision` としてジャーナルに追記され、status は `active` に戻り、status note は消えます。
エージェントは質問の ID で返信を待ちます。CLI の `dura wait <questionId>` は 10 秒ごとにサーバーに尋ね、返信が来たら答えを出力して終了します（期限切れや closed なら終了コード 3。一時的な通信エラーは次の周期で再試行し、連続 30 回（約 5 分）続くとエラー（終了コード 1 か 2）で終わります。バックグラウンドで実行すれば、待っている間モデルは動きません）。MCP の `wait_for_answer` は 1 回の呼び出しでサーバー側で最大 50 秒待ち、未回答ならもう一度呼ぶよう返します。待つ期限はサーバーが質問の作成時刻から判断し、CLI は 12 時間、MCP は 60 分です（MCP は呼ぶたびにモデルが 1 ターン動くため短くしています）。期限を過ぎると `expired` を返してセッションを終えるよう指示し、status note に、エージェントが待つのをやめたことを英語で追記します（`(The agent waiting with the CLI stopped waiting for an answer to question <id> at <時刻>. ...)` の形。書き込める token のときだけ）。closed（人間が status を変えた、新しい質問に置き換わった）なら、エージェントは State を読み直します。status は `waiting` のまま残るので、人間があとで返信すれば `active` に戻り、次のセッションはジャーナルの `decision` を読んで再開します。`dura question <questionId>` と `get_question` は、質問と答えをすぐ返します。

## API

```
GET     /api/states                                   一覧（?status=）
POST    /api/states                                   作成 {id?, title, status?, statusNote?, sections?}
GET     /api/states/:id                               State・要約・全セクション・ジャーナル（?after=, ?limit=, ?maxChars=）
PATCH   /api/states/:id                               {title?, status?, statusNote?, questions?}（questions は waiting のときだけ）
GET     /api/states/:id/questions/:questionId         質問と答え（?wait=<秒> で最大 50 秒待つ、?waiter=cli|mcp で期限を判断。X-Question-Status に open / answered / closed / expired）
GET     /api/states/:id/connections                   Connection の一覧（この State から見た説明文）
POST    /api/states/:id/connections                   Connection の作成 {other, description, otherDescription}（両方の State に書き込めるトークンだけ）
PATCH   /api/states/:id/connections/:other            説明文の変更 {description?, otherDescription?}（この State から見て）
DELETE  /api/states/:id/connections/:other            Connection の削除
GET     /api/states/:id/sections/:name                セクション（ETag に version が入ります）
PUT     /api/states/:id/sections/:name                全文の書き込み（If-Match: version）
POST    /api/states/:id/sections/:name/replace        old/new による部分置換（If-Match 必須）
GET     /api/states/:id/sections/:name/revisions      revision（新しい順、?before=&limit=）
GET     /api/states/:id/summary                       再開用の要約（ETag に version、X-Covered-Through-Seq に反映済みの seq）
PUT     /api/states/:id/summary                       要約の書き込み {content, coveredThroughSeq}（If-Match: version）
GET     /api/states/:id/summary/revisions             要約の revision（新しい順、?before=&limit=）
GET     /api/states/:id/journal                       ジャーナル（?after=<seq> か ?before=<seq>、?limit=, ?maxChars=）
GET     /api/states/:id/journal/:seq                  ジャーナル 1 件の全文
GET     /api/states/:id/journal/search                ジャーナルの検索（?q=, ?kind=, ?before=, ?limit=, ?maxChars=）
POST    /api/states/:id/journal                       追記 {kind, body}、または Markdown 本文 + ?kind=
POST    /api/states/:id/images                        画像のアップロード（本文は画像のバイト列、?alt= は返す Markdown の説明。PNG / JPEG / WebP / GIF、10 MB まで）
GET     /api/states/:id/images/:imageId               画像の取得（バイナリ）
GET     /api/guide                                    エージェント向けの使い方（Markdown）
POST    /mcp                                          MCP（Streamable HTTP、下の「MCP」を参照）
```

- `Accept: text/markdown` を付けると、`GET /api/states/:id` は全セクションと指定位置以降のジャーナルを 1 つの Markdown にまとめて返します。エージェントは 1 回の呼び出しで作業に必要な文脈を読み込めます。
- セクションの書き込みは `If-Match` に「読んだときの version」を付けて送ります。古い version で書き込もうとすると `409 version_conflict` を返し、エラーメッセージに次に何をすればよいかを書いて返します。
- ジャーナルは古い順に返します。`after=<seq>` はその seq より後を、`before=<seq>` はその seq より前のうち新しい `limit` 件を返します（`before` に大きな値を渡すと直近の `limit` 件）。さらに古い記録が残っていれば、JSON の `olderBefore` に次の `before` の値が入り、Markdown では「#X より前は未確認」と明示します。JSON の `latestSeq` は State の最新の seq で（`after` でも `before` でも、`GET /api/states/:id` でも返します）、返した範囲より新しい記録があれば Markdown でも「#N より後は未確認、after=N で続きを読む」と明示します。`after` と `before` は同時に使えません。
- `maxChars=<n>` を付けると、それより長い本文を先頭 n 文字（コードポイント単位）に切り、省略したことと全体の文字数を示します（JSON では `truncated` と `totalChars`）。全文は `GET /api/states/:id/journal/:seq` で読みます。
- `GET /api/states/:id/journal/search` は State 内のジャーナルを新しい順に検索します。`q` は空白で区切ったキーワードで、すべてを本文に含む記録を返します（`"..."` で囲むと語句のまま（閉じていない `"` は末尾まで）、英字の大文字・小文字は区別しません）。`kind` で種類を絞れ、`q` と `kind` の少なくとも一方が必要です。`limit` は既定 20、上限 100 です。続きがあれば JSON の `nextBefore` に次の `before` の値が入ります。検索は過去の経緯を探すためのもので、要約以降の未読の記録を読む代わりにはなりません。
- 要約の `coveredThroughSeq` は、書き手が実際に読んで反映した最後の seq です。サーバーが進めることはなく、最新の seq を超える値は `422 seq_out_of_range` になります。要約を書いている間に追記された記録は、次のセッションで未読として読まれます。
- セクションと要約の revision は新しい順に、既定 20 件（`limit` の上限 100）ずつ返します。`before=<version>` はその版より前を返し、さらに古い版が残っていれば JSON の `nextBefore` に次の `before` の値が入ります（なければ null）。Markdown では末尾に「before=X で続きを読む」と書きます。
- `replace` は Claude Code や Codex の編集ツールと同じ old/new 方式です。`old` が 1 回だけ現れることを要求し、すべて置換したいときは `replaceAll: true` を付けます。
- セクションや本文は `Content-Type: text/markdown` の生の本文でも、JSON でも送れます。
- エラーは `{"error": {"code": "...", "message": "..."}}` の JSON で返ります。Markdown を求めたリクエスト（`Accept: text/markdown` か `text/plain`、または `?format=md`）では、`Error (<code>): <message>` の 1 行と、JSON の error にあるほかの項目を 1 つ 1 行ずつ `<key>: <JSON の値>` で並べたテキストで返ります（例: `version_conflict` の `currentVersion: 7`）。
- `GET /api/guide` は公開で、`Authorization` ヘッダーを見ません（古いトークンを付けたままでも読めます）。
- 引数は `src/ops/spec.ts` の定義に沿って検証し、外れた値は `400 bad_request` になります（例: `?status=` に未知の値、`limit=0`、`/journal/0`、型の違う JSON の値）。`If-Match` が必須の書き込みでは、本文より先に `If-Match` を確かめ、ないときは `428 precondition_required` を返します。

エージェントには公開エンドポイント `GET /api/guide` を読ませれば、CLI と REST API の使い方が伝わります。たとえば `~/.claude/CLAUDE.md` や `~/.codex/AGENTS.md` に次のように書いておく運用を想定しています。

```
作業状態は dura で管理する。最初に $DURA_URL/api/guide を読み、Reading の手順で要約と未読のジャーナルを確認してから作業を選ぶ。
```

## CLI

`cli/` に依存パッケージのない CLI があり、npm で [`@umigame-tech/dura`](https://www.npmjs.com/package/@umigame-tech/dura) として配布しています（Node 20 以上）。コマンド名は `dura` です。

```bash
npm install -g @umigame-tech/dura
```

リポジトリから使うときはビルドします。

```bash
npm run cli:build
```

Node なしで動く単一バイナリが必要なときは、[Bun](https://bun.sh) で実行環境ごとコンパイルできます。今のプラットフォーム向けの `cli/dist/dura` ができるので、PATH の通ったディレクトリに置いて使います。

```bash
npm run cli:compile
```

別のプラットフォーム向けには `bun build cli/src/main.ts --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig --target=bun-darwin-arm64 --outfile dura` のように `--target` を指定します。`--no-compile-autoload-*` は、実行したディレクトリの `.env` や `bunfig.toml` をバイナリが読み込まないようにするためのものです（作業中のリポジトリのファイルでトークンや接続先が変わったり、コードが実行されたりするのを防ぎます）。

`cli:build` のビルド後は、任意のディレクトリから `node /absolute/path/to/dura/cli/dist/dura.js guide` のように絶対パスで実行できます。ビルドしたものを `dura` として PATH から実行するには、dura リポジトリで `npm link ./cli` を実行します。

```bash
export DURA_URL=https://dura.example.com DURA_STATE=search-rewrite
```

`dura guide` は公開ガイドを読むだけなので、`DURA_URL` だけで動き、トークンを送りません。ほかのコマンドには `DURA_TOKEN` も必要です。CLI を用意する前でも、`curl -fsS "$DURA_URL/api/guide"` で公開ガイドを読めます。

トークンはシェルの履歴に残さないため、フラグの値では渡せません。`DURA_TOKEN` に入れるか、`--token-file <path>` でファイルから、`--token-stdin` で標準入力から読みます（`--token-stdin` のときは、`log` や `section put` の本文を `--file` で渡します）。サーバーは `--url <url>` で指定でき、`DURA_URL` より優先します。State は `--state <id>` で指定でき、省略すると `DURA_STATE` を使います。

```
dura show                                   全セクションとジャーナル（Markdown、--json で JSON）
dura list                                   読める State の一覧
dura section get tasks                      本文を stdout に、version を stderr に出します
dura section put plan --version 3 < plan.md 全文の書き込み（新規作成のときは --version を省きます）
dura section replace tasks --version 7 --old "- [ ] CI" --new "- [x] CI"
dura log --kind report "CI を追加した"       ジャーナルに追記（本文は引数、stdin、--file のどれか）
dura journal --after 41                     指定した seq より後のジャーナル
dura journal --before 1000000000 --limit 20 直近 20 件（--max-chars 500 で長い本文を切る）
dura journal 37                             ジャーナル 1 件の全文
dura search SQLite --kind decision          ジャーナルを新しい順に検索（キーワードはすべて含むもの、--before で続き）
dura summary get                            要約を stdout に、version と反映済みの seq を stderr に出します
dura summary put --covered 41 --version 3 < summary.md  要約の書き込み（新規作成のときは --version を省きます）
dura status waiting --note "名前はどちらにしますか？"
dura status waiting --note "2 点決めてください" --questions q.json  選択肢つきの問い（JSON ファイル、- で stdin）
dura wait <questionId>                      返信を待つ（10 秒ごと、質問から 12 時間で期限切れ。終了コードは回答で 0、期限切れ・closed で 3、エラーで 1 か 2。バックグラウンドで実行）
dura question <questionId>                  質問と答えをすぐ表示
dura title "検索の書き直し（第 2 期）"          State のタイトルを変える
dura connections                            Connection の一覧（相手と、この State から見た説明文）
dura connect dura-ph2 --description "前の State" --other-description "次の State"  Connection を作る（説明文は両方の側から）
dura connection edit dura-ph2 --description "第 2 期: API の設計の経緯"  説明文を変える（--description と --other-description のどちらか、または両方）
dura disconnect dura-ph2                    Connection を削除する
dura image put shot.png --alt "設定画面"      画像をアップロードし、表示用の Markdown を stdout に出します
dura image get <imageId> -o shot.png        画像を保存します（-o - で stdout）
dura create --id search --title "検索の書き直し" --section goal=goal.md  State を作る（--section は繰り返せます）
dura section revisions tasks                セクションの版（新しい順、既定 20 件。古い版は --before）
dura summary revisions                      要約の版（新しい順、各版の反映済みの seq 付き。古い版は --before）
dura guide                                  /api/guide を表示
```

書き込みが拒否されたときは、サーバーのエラーに加えて、CLI で次に何をすればよいか（`dura section get tasks` で読み直して `--version 8` で再送する、など）を表示します。

### CLI の公開

`cli/package.json` の `version` を上げてマージした後、main のコミットに `cli-v<version>` のタグを付けて push すると、GitHub Actions（`.github/workflows/publish-cli.yml`）が typecheck・test・ビルドを行い、npm にステージング公開（`npm stage publish`）します。main に含まれないコミットのタグでは公開しません。CLI の `dura -V` も `cli/package.json` の `version` を表示します。

```bash
git switch main && git pull
```

```bash
git tag cli-v0.1.1 && git push origin cli-v0.1.1
```

ステージングされたバージョンは、メンテナーが 2FA で承認するまで公開されません。npm 11.15 以上で、ステージングの ID を確かめてから承認します。

```bash
npm stage list @umigame-tech/dura
```

```bash
npm stage approve <stage-id>
```

npm への認証には Trusted Publishing を使います。npm のパッケージ設定で、Trusted Publisher として GitHub Actions の `umigame-tech/dura` と `publish-cli.yml` を登録しておきます。トークンは不要です。provenance は、リポジトリが public のときだけ npm が自動で付けます（private リポジトリからは付けられません）。Allowed actions の `npm publish` は許可しないでください（ステージングだけで足ります）。

## MCP

サーバーは `POST /mcp` で MCP（Streamable HTTP）にも対応しています。インストールは不要で、エージェント用の Bearer トークンをヘッダーに付けて接続します。
中身は REST API を呼ぶだけの薄い層なので、権限・楽観ロック・通知は API と同じように働きます。

```bash
claude mcp add --transport http dura https://dura.example.com/mcp --header "Authorization: Bearer $DURA_TOKEN"
```

| ツール | CLI で言うと |
| --- | --- |
| `get_guide` | `dura guide` |
| `list_states` | `dura list` |
| `create_state` | `dura create`（`title`、`id`、`status`、`note`、`sections`） |
| `show_state` | `dura show` |
| `read_journal` | `dura journal`（`after` か `before`、`limit`、`maxChars`） |
| `get_journal_entry` | `dura journal <seq>` |
| `search_journal` | `dura search`（`q`、`kind`、`before`、`limit`、`maxChars`） |
| `get_section` | `dura section get`（先頭に `<!-- version: N -->` が付きます） |
| `put_section` | `dura section put` |
| `replace_in_section` | `dura section replace` |
| `list_section_revisions` | `dura section revisions` |
| `get_summary` | `dura summary get`（先頭に version と反映済みの seq が付きます） |
| `put_summary` | `dura summary put` |
| `list_summary_revisions` | `dura summary revisions` |
| `append_journal` | `dura log` |
| `upload_image` | `dura image put`（`data` に base64。CLI が使えるならそちらを使います） |
| `get_image` | `dura image get`（MCP の image content で返します） |
| `get_question` | `dura question`（すぐ返します） |
| `wait_for_answer` | `dura wait`（サーバー側で最大 50 秒待ち、未回答ならもう一度呼びます。質問から 60 分で期限切れ） |
| `list_connections` | `dura connections` |
| `create_connection` | `dura connect`（`other`、`description`、`otherDescription`） |
| `update_connection` | `dura connection edit` |
| `delete_connection` | `dura disconnect` |
| `set_status` | `dura status` |
| `set_title` | `dura title` |

- State の ID はツールごとに `state` 引数で渡します。`create_state` の説明は、State を作る前にユーザーに確認するよう求めています。
- REST API の操作は、すべて CLI と MCP からも使えます（`test/ops.test.ts` が確かめます）。
- ステートレスで、応答は JSON だけです（SSE やセッション ID は使いません）。OAuth には対応していないため、ヘッダーを設定できるクライアントで使います。
- `initialize` の `instructions` に、読み書きの手順を短くまとめて返します。

## 認証

- **人間（Web UI）**: パスキー（WebAuthn）でログインします。インスタンスの所有者は 1 人で、パスキーは複数登録できます。
- **エージェント**: Web UI の Settings で名前付きの Bearer トークンを発行します。読み取り専用 / 読み書き と、対象 State の制限を付けられ、いつでも失効できます。トークン名はセクションの `updatedBy` やジャーナルの `actor` に記録されます。

最初のパスキーを登録するときだけ、サーバーに設定した `DURA_SETUP_TOKEN` の入力が必要です。

## 通知

Settings で次の 2 つを設定できます。

- **Web Push**: Web UI は PWA になっています。「Enable push on this device」を押すと、その端末に通知が届きます（iPhone の場合は先にホーム画面へ追加してください）。VAPID 鍵は初回に自動生成して DB に保存します。
- **Webhook**: ntfy、Slack、Discord、汎用 JSON の各形式に対応しています。汎用 JSON の `event` は、status の変化では `state.status_changed`、設定画面の Test ボタンでは `test` です（Test の `stateId` は実在しない見本の `example` で、`url` は設定画面を指します）。

`waiting` のまま新しい問いを渡したとき（エージェントが問い直したとき）も、status が変わったときと同じく通知します（汎用 JSON の `event` は `state.status_changed` で、`previousStatus` も `waiting` です）。通知するのは `waiting` と `completed` だけなので、人間の返信で `active` に戻っても通知しません。

## 動かし方

### Node + SQLite

```bash
npm install
```

```bash
DURA_SETUP_TOKEN=好きな文字列 npm run dev
```

http://localhost:8787 を開き、セットアップ画面でパスキーを登録します。本番用には次のようにビルドして起動します。

```bash
npm run build && DURA_SETUP_TOKEN=... node dist/node.js
```

Docker の場合は次のとおりです。

```bash
docker build -t dura .
```

```bash
docker run -p 8787:8787 -v dura-data:/data -e DURA_SETUP_TOKEN=... -e DURA_ORIGIN=https://dura.example.com dura
```

### Cloudflare Workers + D1

`wrangler.toml` には D1 の `database_id` を書かず、`database_name = "dura"` で名前から探す設定にしています。ID をリポジトリに載せる必要はありません。

まず D1 データベースを作ります（表示される ID を控える必要はありません）。

```bash
npx wrangler d1 create dura
```

画像は R2 バケット `dura-images`（バインディング名 `IMAGES`）に保存します。バケットがなければ、Wrangler が最初のデプロイで作ります。先に作っておく場合は次のコマンドです。R2 を有効にしていないアカウント（有効化には支払い方法の登録が要ります）ではバケットを作れずデプロイが失敗するので、画像を使わない場合は `wrangler.toml` の `[[r2_buckets]]` を消してください。バインディングがないと、画像のアップロードと取得は `501 images_not_configured` になり、それ以外は動きます。

```bash
npx wrangler r2 bucket create dura-images
```

`npm run worker:deploy` は、マイグレーションを適用してからデプロイします。

```bash
npm run worker:deploy
```

#### Workers Builds（GitHub 連携）でデプロイする場合

Cloudflare のダッシュボードでこのリポジトリを Worker に接続し、ビルド設定のデプロイコマンドを次のようにすると、push のたびにマイグレーションの適用とデプロイが行われます。

```bash
npm run worker:deploy
```

本番以外のブランチ（PR など）のビルドは無効にしてください。Workers Builds は本番以外のブランチで `wrangler preview` を実行しますが、プレビューは本番の D1 バインディングを引き継がないため、この設定のままでは失敗します。

#### 最初のパスキー登録

登録する直前に、セットアップ用のトークンを設定します（再デプロイは不要です）。

```bash
npx wrangler secret put DURA_SETUP_TOKEN
```

`https://dura.<アカウント名>.workers.dev/setup` を開いてパスキーを登録したら、トークンは削除して構いません。2 本目以降のパスキーは、ログインした状態で Settings から追加できます。

```bash
npx wrangler secret delete DURA_SETUP_TOKEN
```

### 環境変数

| 名前 | 説明 |
| --- | --- |
| `DURA_SETUP_TOKEN` | 最初のパスキー登録に使う秘密の文字列です。未設定のときは初期セットアップができません |
| `DURA_ORIGIN` | ブラウザから見える URL です（例: `https://dura.example.com`）。リバースプロキシの裏で動かすときに設定します。パスキーと通知のリンクに使います |
| `DURA_NAME` | パスキーの登録画面に表示する名前です（既定値: `dura`） |
| `DURA_VAPID_SUBJECT` | Web Push の連絡先（`mailto:` か `https:`）です。既定値はオリジンです |
| `DURA_DB_PATH` | Node 版の SQLite ファイルの場所です（既定値: `./data/dura.db`） |
| `DURA_IMAGES_DIR` | Node 版の画像の保存先です（既定値: `DURA_DB_PATH` と同じディレクトリの `images/`。Docker のボリューム 1 つで DB と画像をまとめてバックアップできます） |
| `PORT` / `HOST` | Node 版の待ち受けポートとアドレスです（既定値: `8787` / `0.0.0.0`） |

## 開発

```bash
npm test
```

```bash
npm run typecheck
```

npm 12 以降は、`package.json` の `allowScripts` で許可した依存パッケージ（better-sqlite3、esbuild、workerd）の install スクリプトだけを実行します。install スクリプトを持つ依存を新しく足したときは、`npm install-scripts ls` で確かめ、必要なら `npm install-scripts approve <pkg> --no-allow-scripts-pin` で許可します。

スキーマ（`src/db/schema.ts`）を変更したら、`npm run db:generate` でマイグレーションを生成します。

### 操作を足すとき

REST API・CLI・MCP の操作は、すべて `src/ops/spec.ts` の `OPERATIONS` に 1 回だけ定義します。HTTP のメソッドとパス、引数の型と説明、CLI のコマンド名とフラグ、MCP のツール名と説明をここに書くと、API のルート・入力の検証、CLI のコマンド・ヘルプ、MCP のツール・入力スキーマ、`/api/guide` のエンドポイント一覧とツールの対応表が、そこから作られます。

1. `src/ops/spec.ts` に操作（または既存の操作に引数）を足す
2. `src/routes/api.ts` の `handlers` に処理を書く（足し忘れは型エラーになる）
3. 出力を整えたいときだけ、`cli/src/cli.ts` と `src/mcp.ts` の `OUTPUT` に表示のしかたを足す（なければ API の応答をそのまま表示する）
4. README、`cli/README.md`、dura スキルにコマンドとツールを書く

`test/ops.test.ts` が、API の全ルートが仕様にあること、すべての操作と引数が CLI と MCP から使えること、ドキュメントがすべてのコマンドとツールに触れていることを確かめます。`src/ops/spec.ts` は CLI に同梱されるため、import を書かないでください。

### 構成

```
src/
  app.ts            Hono アプリの組み立て（Node と Workers で共通）
  node.ts           Node + better-sqlite3 のエントリポイント
  worker.ts         Cloudflare Workers + D1 のエントリポイント
  store.ts          State / セクション / ジャーナルの操作
  connections.ts    State どうしの Connection（向きなし、視点ごとの説明文）
  questions.ts      waiting の質問（選択肢つきの問い）、返信の記録、待つ期限の判断
  images.ts         画像の検証と保存（保存先は R2 かファイル。image-files.ts が Node のファイル保存）
  auth.ts           Bearer トークンとセッション
  notify.ts         通知の配信（Web Push / Webhook）
  guide.ts          /api/guide の本文
  db/schema.ts      Drizzle のスキーマ
  lib/webpush.ts    WebCrypto による Web Push（RFC 8291 / RFC 8292）
  ops/spec.ts       REST API・CLI・MCP の操作の定義（import なし。CLI にも同梱）
  ops/http.ts       仕様からのルート登録と入力の検証
  routes/api.ts     REST API の各操作の処理
  mcp.ts            MCP サーバー（ツールは仕様から作る）
  routes/webauthn.ts パスキーの登録とログイン
  ui/               Hono JSX によるサーバーレンダリングの Web UI
cli/src/            dura CLI（cli.ts が本体、main.ts が Node のエントリポイント）
drizzle/            SQL マイグレーション（Node と D1 で共用）
```

## ライセンス

[MIT](LICENSE)
