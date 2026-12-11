# スマホだけで VLM プロキシ（Cloudflare Worker）を設定する

PC がなくても、iPhone の Safari だけで Worker を作れます。コマンド（wrangler）は使いません。
所要時間は 15 分ほどです。

> Cloudflare の画面の文言や配置は変わることがあります。見つからないときは、近い名前のメニューを探してください。
> 小さい画面で操作しにくいときは、Safari のアドレスバーの「ぁあ」から **「デスクトップ用 Web サイトを表示」** を選ぶと楽になります。

## 0. 用意するもの
- **Gemini API キー:** Google AI Studio で取得したもの。チャットや GitHub には絶対に貼らないこと。
- **Cloudflare アカウント:** 無料プランで可。https://dash.cloudflare.com で作成します。
- **アプリ用トークン:** 半角英数字のランダムな文字列（40 文字程度）。`web-poc/config.js` にも同じ値を書くため **公開されます**。秘密にはなりません。

## 1. Worker を作る
1. https://dash.cloudflare.com にログインします。
2. メニューから **Workers & Pages**（または **Compute (Workers)**）を開き、**作成（Create）** をタップします。
3. **Worker を作成**（「Hello World から始める」）を選びます。
4. 名前に `plant-vlm-proxy` と入力して **デプロイ（Deploy）** をタップします。
5. 表示された URL（`https://plant-vlm-proxy.<サブドメイン>.workers.dev`）を控えておきます。

## 2. コードを貼り付ける
1. Safari の別タブで次の URL を開きます。1 ファイルにまとめた Worker のコードが表示されます。
   `https://raw.githubusercontent.com/kosukeyama/claude-code-book-template/claude/inspiring-tesla-pe3nn1/worker/dist/worker.js`
2. 本文を長押し →「すべてを選択」→「コピー」します。
3. Cloudflare に戻り、Worker の **コードを編集（Edit code）** を開きます。
4. エディタ内の既存のコードをすべて選択して削除し、コピーした内容を貼り付けます。
5. 右上の **デプロイ（Deploy）** をタップします。

貼り付けたコードの先頭が `// ====` で始まり、末尾が `};` で終わっていれば、すべてコピーできています。

## 3. 変数とシークレットを登録する
Worker の **設定（Settings）→ 変数とシークレット（Variables and Secrets）→ 追加（Add）** から、次の 5 つを登録します。

| 種類（Type） | 名前 | 値 |
|---|---|---|
| **シークレット（Secret）** | `GEMINI_API_KEY` | Gemini の API キー |
| **シークレット（Secret）** | `APP_CLIENT_TOKEN` | アプリ用トークン |
| テキスト（Text） | `ALLOWED_ORIGIN` | `https://kosukeyama.github.io`（末尾に `/` やパスを付けない） |
| テキスト（Text） | `GEMINI_MODEL` | `gemini-2.5-flash`（AI Studio で現在使えるモデル名を確認） |
| テキスト（Text） | `RATE_LIMIT_PER_MINUTE` | `20` |

API キーは必ず **Secret** を選んでください。登録したら **デプロイ（Deploy）** で反映します。

## 4. 動作確認
Safari で `https://plant-vlm-proxy.<サブドメイン>.workers.dev/api/analyze-trait` を開きます。
`{"error":"method_not_allowed"}` と表示されれば、コードは正しくデプロイされています。ブラウザで開くと GET になり、Worker は POST しか受け付けないため、これが正常な応答です。

変数とシークレットの登録が正しいかどうかは、アプリから実際に AI 判定を呼んだときにわかります。登録漏れや名前の打ち間違いがあると、Worker は `server_not_configured` を返します。このときアプリは自動で手動回答モードに切り替わり、エラーの理由を画面に表示します。

## 5. アプリと接続する
Worker の URL を伝えてもらえれば、こちらで次の 2 か所を書き換えます。
- `web-poc/config.js` の `vlmEndpoint` と `appClientToken`
- `web-poc/index.html` の CSP（`connect-src`）

自分で編集する場合は、GitHub アプリまたはブラウザでファイルを開き、鉛筆アイコンから編集してコミットしてください。

## 費用の暴走を防ぐ
- Google AI Studio で **課金を設定していない（無料枠の）キー** を使ってください。上限を超えてもエラーになるだけで、料金はかかりません。
- Cloudflare Workers の無料プランも、1 日 10 万リクエストを超えると止まるだけで、課金はされません。
- キーが漏れた疑いがあるときは、AI Studio でキーを削除して作り直し、手順 3 の `GEMINI_API_KEY` を更新してください。
