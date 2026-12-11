# claude-code-book-template — 植物分類アプリ PoC

カメラで植物を撮影し、**ベイズ更新 × 期待情報利得（EIG）** で「次にどの部位を撮れば一番見分けられるか」を誘導しながら、日本の身近な野草 30 種から種を推定する PoC です。

> ※本アプリの判定結果は学習・観察用の参考情報です。有毒植物との誤認による事故を防ぐため、野生植物の食用・薬用の判断には絶対に使用しないでください。

| ディレクトリ | 内容 |
|---|---|
| `web-poc/` | iPhone Safari で動く Web アプリ（Vanilla HTML/CSS/JS・ビルド不要・GitHub Pages で配信） |
| `scripts/` | 参照データセット構築スクリプト（Node.js 標準機能のみ）と、手作業でまとめた種・形質データ |
| `worker/` | Cloudflare Workers の VLM（Gemini）プロキシ（API キーを秘匿する） |
| `tests/` | データ整合性・ベイズ / EIG・エンジン分岐・Worker のセキュリティのテスト（`node:test`） |
| `PlantScannerPoC/` | 初期の iOS ネイティブ（Swift）版 PoC |

## 全体の流れ

```
[web-poc（端末内）]
  事前分布 P(S)：今月が開花期の種を重く（任意で緯度による季節補正。緯度は送信しない）
     │
     ▼
  argmax_a  I(S; Y_a) − λ·Cost(a)   … 10 種類の観測（花の色・総苞・葉の裏の毛・茎の断面…）から選ぶ
     │  → 撮影誘導（目標角度・接写・レンズ切替）→ ピントと角度が条件を満たしたら枠が緑に → シャッターで撮影
     ▼
  形質の判定 ─┬─ AI 判定：worker/ → Gemini（確率分布 = ソフトエビデンス）
             └─ 手動回答：選択肢をタップ（one-hot）… Worker 未設定・オフライン・エラー時
     │
     ▼
  ベイズ更新 P(S|E) ∝ P(S)·Σ_y P(y|S)·λ_y
     │
  終了判定：最大事後確率 ≥ 0.85 ／ 4 回観測 ／ 有効な観測なし
     ▼
  結果画面：上位候補 + 参照写真（出典つき）+ 分類基準 + 観測との照合 + 有毒類似種の注意
```

---

## 1. 参照データセットの更新（`scripts/`）

元データは手作業で次の 2 ファイルにまとめています。
- `scripts/data/species_seed.mjs`: 30 種の分類基準、類似種との見分け方、開花期、有毒類似種、形質プロファイル
- `scripts/data/trait_actions.mjs`: 10 個の観測アクションの定義

スクリプトはこの元データから次の 2 ファイルを生成します。
- **`web-poc/reference_dataset.json`**: 種ごとの分類階層、分類基準、参照写真のメタデータ
- **`web-poc/species_traits.json`**: アクション定義と、種ごとの条件付き確率 `P(観測 | 種)`

```bash
# Node.js 20 以上（追加パッケージ不要）
npm run build:dataset            # GBIF（科・属）と iNaturalist（写真）を取得して再生成（約 5 分）
npm run build:dataset:offline    # 通信せず、形質データだけ再生成（既存の写真・分類階層を維持）
node scripts/build_reference_dataset.mjs --only=youngia_japonica,sonchus_oleraceus   # 一部の種だけ写真を更新
node scripts/build_reference_dataset.mjs --help
```

- **写真の選び方:** iNaturalist の **Research Grade** 観察から、写真ごとに `cc0` / `cc-by` / `cc-by-sa` のものだけを採用し、1 種あたり最大 3 枚、撮影者が重ならないようにします。日本国内の観察を優先し、足りなければ Wikimedia Commons で補完します。
- **ライセンスの除外:** `all-rights-reserved`、NC（非商用限定）、ND は除外します。ライセンスが明確でない「パブリックドメイン」表記も除外します。
- **リポジトリに入れるもの:** 画像ファイル本体はダウンロードしません。HEAD リクエストで存在を確かめた URL と、ライセンス・撮影者名・出典 URL だけを JSON に保存します。観察地点（座標や地名）は保存しません。
- **レート制限:** リクエストは 1 秒に 1 回程度に抑えています。429 や 5xx が返ったときは待ち時間を延ばしながら再試行します。
- **プロキシ環境:** 社内プロキシなどを経由する場合、Node 22 では `NODE_USE_ENV_PROXY=1` を付けて実行してください。
- 同梱の JSON は 2026-12 に上記スクリプトで生成したものです（写真 90 枚。内訳は CC BY 75、CC BY-SA 8、CC0 7）。
- **確率値の性質:** 形質の確率は、図鑑に載っている典型的な形質に観測ノイズ ε=0.08 を加えた **PoC 用の主観確率** です。実際の観察データから学習した値ではありません。

## 2. Cloudflare Workers（VLM プロキシ）のデプロイ

前提:
- Cloudflare アカウント（無料プランで可）
- Google AI Studio の Gemini API キー（課金を設定していない無料枠のキーを推奨。上限を超えても料金は発生せず、エラーになるだけです）

```bash
cd worker
npx wrangler login                          # ブラウザで Cloudflare にログイン
# wrangler.toml の [vars] ALLOWED_ORIGIN を自分の GitHub Pages のオリジンに変更
#   例: "https://<GitHubユーザー名>.github.io"（パスは付けない。複数はカンマ区切り）
npx wrangler secret put GEMINI_API_KEY      # Gemini API キーを入力（Secret として暗号化保存）
npx wrangler secret put APP_CLIENT_TOKEN    # 任意のランダム文字列（例: openssl rand -hex 24 の出力）
npx wrangler deploy                         # → https://plant-vlm-proxy.<サブドメイン>.workers.dev
```

- **ローカルで試す場合:** `worker/.dev.vars.example` を `.dev.vars` にコピーして値を入れ、`npx wrangler dev` を実行します。`.dev.vars` は `.gitignore` 済みです。
- **モデル:** `GEMINI_MODEL` の既定値は `gemini-2.5-flash` です。提供されるモデル名は変わるので、AI Studio で現在使えるものを確認してください。
- **Worker の防御:**
  - オリジン制限（CORS）とトークン照合（定数時間比較）
  - IP 単位のレート制限、本文 1.5MB の上限、JPEG かどうかの検証
  - `actionId` は許可リストにあるものだけを受け付け、プロンプトは固定テンプレートで組み立てる（クライアントから自由記述のプロンプトは受け取らない）
  - Gemini の構造化出力（JSON スキーマ）を指定し、返ってきた値も検証する（要素数・0〜1 の有限数・合計 1 への再正規化）
  - 画像は保存もログ出力もしない
  - 設定が欠けているときは処理を拒否する（fail closed）
- **トークンについての注意:** `APP_CLIENT_TOKEN` は公開ページの `config.js` に書くため、**秘密にはなりません**。無差別なアクセスを弾く程度の役割です。課金の暴走は次の方法で防いでください。
  1. 無料枠の API キーを使う
  2. `wrangler.toml` のコメントを外して Rate Limiting バインディングを有効にする（全 isolate 共通で効く）
  3. Google Cloud 側で API の割り当て上限や予算アラートを設定する

**PC が無い場合:** スマホのブラウザだけで設定できます。手順は [`worker/SETUP_MOBILE.md`](worker/SETUP_MOBILE.md) を参照してください。そこでは、1 ファイルにまとめた `worker/dist/worker.js` を Cloudflare ダッシュボードに貼り付けます。`worker/src` を変更したら `npm run bundle:worker` で作り直してください（古いままだとテストが失敗します）。

## 3. フロントエンドを Worker に接続する

1. `web-poc/config.js` を開き、`vlmEndpoint` に `https://plant-vlm-proxy.<サブドメイン>.workers.dev/api/analyze-trait` を、`appClientToken` に Worker と同じトークンを設定します。
2. `web-poc/index.html` の CSP の `connect-src` にある `https://plant-vlm-proxy.example.workers.dev` を、自分の Worker のオリジンに置き換えます。ワイルドカードは使わないでください。
3. コミットして GitHub Pages に反映します（手順は `web-poc/README.md`）。開始画面に「AI 判定: 有効」と表示されれば接続できています。

何も設定しない場合は **手動回答モード** で動きます。画像はどこにも送信されません。オフライン時や Worker のエラー時も、自動的に手動回答に切り替わります。

## 4. テスト

```bash
npm run check   # 全 JS/MJS の構文チェック + JSON のパース
npm test        # 45 テスト（node:test・追加パッケージ不要）
```

| ファイル | 検証内容 |
|---|---|
| `tests/dataset.test.mjs` | 30 種・10 形質、確率ベクトルの和が 1・長さが outcomes と一致、写真がオープンライセンスで出典つき・許可ホストの https URL、CSP にワイルドカードがないこと・img-src が写真ホストを網羅、Worker の許可リストと outcomes の一致、`innerHTML` や API キーらしき文字列がないこと |
| `tests/inference.test.mjs` | ベイズ更新（one-hot が手計算と一致・一様な証拠では変化しない）、EIG の性質（非負・H(S) 以下・似た 2 種を分ける形質を選ぶ・コスト λ の効果）、開花期・緯度による事前分布、終了判定の分岐 |
| `tests/engine.test.mjs` | 手動フォールバック、模擬 VLM（ソフトエビデンス・エラー・オフライン）、部位スキップ、最大ターン・候補なし・途中終了、不正操作や古い結果の破棄、全 30 種で模擬ユーザーを走らせたときの正解率 |
| `tests/worker.test.mjs` | CORS、トークン認証、fail closed、プロンプトインジェクション（余計なフィールド・未知の actionId）、サイズと形式の検証、VLM 出力の検証、上流のエラー本文や API キーを漏らさないこと、レート制限 |

参考値: 「典型的な形質どおりに手動で答える模擬ユーザー」で 30 種を同定させると、4 月は正解が 1 位に来たのが 29/30、3 位以内が 30/30、平均 3.4 回の観測でした。実際の写真で精度を確かめたものではありません。
