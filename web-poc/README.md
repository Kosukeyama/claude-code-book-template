# Plant Scanner PoC（Web 版 / iPhone Safari 向け）

Swift 版 PoC（`../PlantScannerPoC/`）を、**ビルド不要の静的ファイル 3 つ**（`index.html` / `style.css` / `app.js`）で作り直したものです。
外部ライブラリ・外部リソース・サーバー処理は一切ありません。

## 機能
- 背面カメラのプレビュー（`<video playsinline autoplay muted>`, `facingMode: { ideal: "environment" }`）
- **ピント評価**: 中央 ROI を 240×240 のオフスクリーン Canvas に縮小 → グレースケール → 4 近傍ラプラシアン → 分散 → `score = 1 - exp(-分散 / k)`（約 8fps に間引き、EMA で平滑化）
- **角度誘導**: `DeviceOrientationEvent` の β/γ から、背面カメラ光軸の仰角 `asin(-cosβ·cosγ)` を計算（-90° = 真下, 0° = 水平, +90° = 真上）
- **3 ステップ**: ①全体（仰角 -75〜-15°）→ ②葉の裏（+15〜+85°）→ ③マクロ（角度は不問、トリプル/デュアル広角/超広角カメラがあれば自動で切替）
- **自動ベストショット**: ピントが閾値以上 かつ 角度 OK が 0.5 秒続くと、フル解像度のフレームを JPEG Blob で自動キャプチャ。手動シャッターも使えます
- **モック推論エンジン**: `IdentificationEngine` + `MockInferenceBackend`（1 秒待機 + ダミーのベイズ更新）。`InferenceBackend` を差し替えれば VLM API やベイズ更新に置き換えられます
- **結果画面**: サムネイル、仰角、ピントスコア、解像度、自動/手動、端末への保存リンク、再撮影
- **デバッグ表示**（🐞）: ラプラシアン分散・スコア・β/γ/仰角・fps、`k`（判定の厳しさ）と閾値のスライダー

## 安全性への配慮
| 項目 | 対応 |
|---|---|
| 画像の外部送信 | CSP の `connect-src 'none'` で fetch/XHR/WebSocket を**ブラウザレベルで禁止**。画像は端末のメモリ上（Blob）にのみ存在 |
| 外部コードの混入 | `default-src 'none'; script-src 'self'` で、自前の `app.js` 以外のスクリプトを禁止。CDN や外部ライブラリなし。インラインスクリプトや `eval` もなし |
| XSS | DOM 出力は `textContent` のみで、`innerHTML` は使わない |
| リファラ漏洩 | `<meta name="referrer" content="no-referrer">` |
| カメラの点けっぱなし | 結果画面への遷移時とページ離脱時（`pagehide`）にトラックを停止 |
| 画像の残存 | 再撮影時とページ離脱時に Object URL を破棄。永続化（localStorage / IndexedDB）はしない |
| 権限 | カメラとモーションセンサーは、開始ボタンを押したときだけ要求。センサーを拒否しても角度判定をスキップして動作 |

> 本番で VLM API などへ画像を送る場合は、`index.html` の CSP `connect-src` に送信先オリジンを**明示的に**追加してください。
> API キーはフロントエンドに置かず、自前のプロキシ経由にしてください。

## GitHub Pages で公開して iPhone でテストする手順
1. このリポジトリを GitHub で開き、**Settings → Pages** を開きます。
2. **Build and deployment → Source** で **Deploy from a branch** を選びます。
3. **Branch** で `web-poc/` が含まれるブランチ（`main` にマージ済みなら `main`）とフォルダ **`/ (root)`** を選び、**Save** を押します。
4. 1〜2 分後、`https://<ユーザー名>.github.io/<リポジトリ名>/web-poc/` で公開されます（Pages の画面上部に URL が表示されます）。
5. iPhone の Safari でその URL を開き、**「スキャンを開始」** をタップします。
   - 「モーションと画面の向きへのアクセス」→ **許可**
   - 「カメラへのアクセス」→ **許可**
6. 植物（または代わりの被写体）に向けて、画面の指示に従います。

注意:
- カメラは **HTTPS（または localhost）でしか使えません**。GitHub Pages は HTTPS なのでそのまま使えます。
- 無料プランの GitHub Pages は**公開リポジトリ**が対象です（非公開リポジトリでの Pages は有料プラン）。公開すると、ソースコードとページの URL は誰でも見られる状態になります。ただし撮影画像はサーバーに送られません。
- カメラ許可を一度拒否した場合: **設定 → アプリ → Safari → カメラ**（iOS のバージョンによっては **設定 → Safari → カメラ**）で「確認」か「許可」にして、ページを再読み込みしてください。
  モーションセンサーを拒否した場合は、Safari のタブを閉じて開き直すと再度確認されます。
- iOS Safari は `navigator.vibrate` に対応していないため、撮影時のフィードバックは**音（マナーモードでは無音）と画面フラッシュ**です。

## ローカルで試す（PC）
```bash
cd web-poc
python3 -m http.server 8000
# → http://localhost:8000/ を開く（localhost は HTTPS なしでもカメラが使えます）
```
PC には姿勢センサーがないため、角度判定は自動でスキップされます（「角度（センサー無効）」と表示）。

## チューニングと既知の制約
- **ピント閾値**: 🐞 で分散値を見ながら `k` と閾値を調整してください。既定値は `app.js` の `CONFIG.defaultSharpnessK` と `STEPS[].threshold` です。
- **マクロ / 近接判定**: Web には `lensPosition` に相当する API がないため、「近接」は判定していません（ピントのみ）。
  レンズ切替は `enumerateDevices()` のラベル（"背面トリプルカメラ" / "Back Ultra Wide Camera" など）を使ったヒューリスティックです。🐞 の「カメラ」欄と ⟲ ボタンで確認・手動切替ができます。
- 撮影画像はビデオフレーム由来です（iPhone では多くの場合 1080×1920）。フル解像度の静止画が必要になったら `ImageCapture` API（Safari は未対応）か、ネイティブ版を検討してください。
