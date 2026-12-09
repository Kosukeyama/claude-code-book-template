# PlantScannerPoC — 植物分類アプリ カメラ誘導 PoC

Apple 標準フレームワーク（SwiftUI / AVFoundation / Accelerate(vImage) / CoreMotion / UIKit Haptics）だけで動く、
**リアルタイム画質・姿勢判定 → 多角撮影誘導 → 自動ベストショット → 非同期エンジン(モック)** の PoC です。
外部ライブラリや有料 API は使っていません。

## 1. ファイル構成

| ファイル | 役割 |
|---|---|
| `Models.swift` | `CaptureStep`（3ステップの定義と撮影条件）, `FrameMetrics`, `KeyframePacket`, `GuidanceCommand`, `SpeciesCandidate` など。すべて `Sendable` な値型 |
| `CameraManager.swift` | `AVCaptureSession` 構成、レンズ切替（広角 ⇄ 超広角、近接 AF 制限のフォールバック）、`CoreMotion` によるカメラ仰角、`vImage` によるラプラシアン分散、自動撮影判定、同期 JPEG 化 |
| `IdentificationEngine.swift` | `actor IdentificationEngine`（`AsyncStream<GuidanceCommand>` を出す）と差し替え用の `InferenceBackend` プロトコル、`MockInferenceBackend`（1 秒待機＋ダミーのベイズ更新） |
| `ScannerView.swift` | `@MainActor ScannerViewModel`、カメラプレビュー、レティクル / ピントゲージ / 角度インジケータ、手動シャッター、結果画面 |
| `PlantScannerApp.swift` | `@main` エントリ（テンプレートの App ファイルを置き換え） |

## 2. データフロー

```
[AVCaptureVideoDataOutput]  (videoQueue, alwaysDiscardsLateVideoFrames = true)
        │ CVPixelBuffer（このコールバック内の同期処理でのみ使用）
        ▼
CameraManager.process()
  ├─ SharpnessAnalyzer: Y プレーン中央 ROI → 256px 縮小 → PlanarF → ラプラシアン → 分散 → スコア(0..1, EMA)
  ├─ SharedState(lock) から 現在ステップ / 仰角(CoreMotion) / lensPosition を読む
  ├─ 条件判定: ピント ≥ 閾値 && 角度が範囲内 && (マクロ時) 近接
  ├─ 条件が 0.5 秒継続 or 手動シャッター → armed を原子的に下ろし JPEG(Data) 化
  │      └─▶ captureStream ─▶ ScannerViewModel.handleCapture
  └─▶ metricsStream (bufferingNewest(1)) ─▶ ScannerViewModel.metrics ─▶ オーバーレイ描画
                                            (ここで pixelBuffer の参照は全て解放)

ScannerViewModel (@MainActor)
  ├─ handleCapture: ハプティクス + フラッシュ + サムネイル生成 + engine.submit(packet)
  └─ guidance を購読:
        .capture(step)  → レンズ/AF 設定 → camera.arm(step) → 次の誘導表示
        .finished(result) → カメラ停止 → 結果画面

IdentificationEngine (actor)
  submit(packet) → InferenceBackend.update(...)  ※PoC は Mock: 1 秒待機 + 固定尤度で事後確率更新
                 → 次ステップ or 終了 を guidance(AsyncStream) へ yield
```

ポイント:
- `CVPixelBuffer` は非同期タスクに一切渡さず、`captureOutput` の同期処理内で解析と JPEG 化を完了します（バッファプール枯渇によるフリーズ防止）。
- `metricsStream` は `bufferingNewest(1)` なので、UI が詰まってもフレーム情報が溜まりません。
- 本番化するときは `InferenceBackend` を実装した型（VLM 呼び出し、検索表の尤度によるベイズ更新、期待情報利得で `nextStep` を選択）を `IdentificationEngine(backend:)` に渡すだけです。

### 「ピッチ角（仰角）」の定義
`CMDeviceMotion.gravity` から **背面カメラ光軸の仰角** = `asin(gravity.z)` を計算しています。
`-90°` = 真下を向く（俯瞰）、`0°` = 水平、`+90°` = 真上（見上げ）。端末を縦/横どちらに持っても同じ意味になります。

| ステップ | 角度条件 | その他の条件 |
|---|---|---|
| 1/3 全体 | -75° 〜 -15°（見下ろし） | ピント ≥ 0.55 |
| 2/3 葉の裏 | +15° 〜 +85°（見上げ） | ピント ≥ 0.45 |
| 3/3 マクロ | 不問 | 超広角に切替（非搭載機は広角＋AF近距離制限）、`lensPosition ≤ 0.35` で「近接」と推定、ピント ≥ 0.6 |

## 3. Xcode セットアップ手順

1. **新規プロジェクト作成**: Xcode → File → New → Project → iOS → **App**
   - Interface: SwiftUI / Language: Swift / Storage: None / テストは任意
2. **Deployment Target** を **iOS 17.0** 以上に設定（Target → General → Minimum Deployments）。
3. **ファイル追加**: このフォルダの 5 つの `.swift` をプロジェクトにドラッグ＆ドロップ（"Copy items if needed" にチェック）。
   - テンプレートの `<ProjectName>App.swift` と `ContentView.swift` は削除（`@main` が重複するため）。
4. **Info.plist の権限キー**（Target → Info → Custom iOS Target Properties で追加。Build Settings の `INFOPLIST_KEY_...` でも可）

   | Key | 値の例 | 必須 |
   |---|---|---|
   | `NSCameraUsageDescription`（Privacy - Camera Usage Description） | 植物を撮影して種類を判定するためにカメラを使用します | **必須**（無いと起動時にクラッシュ） |
   | `NSMotionUsageDescription`（Privacy - Motion Usage Description） | 撮影角度のガイドのために端末の傾きを使用します | 任意（`CMMotionManager` の deviceMotion には不要。将来 `CMMotionActivityManager` 等を使う場合に必要） |

5. **画面の向きを縦固定**: Target → General → Deployment Info → iPhone Orientation で **Portrait のみ** にチェック。
   （JPEG の回転やレティクル位置は縦持ち前提で計算しています）
6. **Swift Concurrency 設定（重要）**
   - Build Settings → **Swift Language Version = Swift 5**（Swift 6 モードでも大きな問題はない想定ですが、PoC は 5 モードで確認してください）
   - Xcode 26 以降の新規プロジェクトでは **Default Actor Isolation = MainActor** が既定になっています。
     このままだと `CameraManager` までメインアクター隔離され、カメラのデリゲート（videoQueue から呼ばれる）とコンパイル/実行時に衝突します。
     Build Settings → **Swift Compiler - Concurrency → Default Actor Isolation を `nonisolated`** に変更してください
     （UI 側の型には明示的に `@MainActor` を付けてあります）。
7. **署名**: Signing & Capabilities で自分の Team（無料の Personal Team で可）を選び、実機を接続して Run。

## 4. 実機テスト時の注意点

- **シミュレータではカメラが動きません。** 必ず実機で確認してください（CoreMotion も実機のみ）。
- 初回起動時のカメラ許可ダイアログで「許可」を選択。拒否した場合は設定アプリへのボタンが出ます。
- **超広角 / マクロ**:
  - iPhone 13 Pro 以降の Pro 系は超広角でオートフォーカス可能 → 2cm 程度まで寄れます。
  - iPhone 11/12 などの超広角は固定焦点のため、「近接」判定は自動的にスキップされます（ピントと角度のみで撮影）。
  - 超広角非搭載機（SE 等）は広角＋ `autoFocusRangeRestriction = .near` にフォールバックします。
  - 画面右上の `1x / 0.5x` ボタンで手動切替も可能です（超広角搭載機のみ表示）。
- **閾値チューニング**: 右上のてんとう虫ボタンでデバッグ表示を開くと、ラプラシアン分散・スコア・仰角・`lensPosition` がリアルタイムで見られます。
  スライダー `k` を上げると判定が厳しく、下げると甘くなります。デフォルト値は `CameraManager.defaultSharpnessScale`、各ステップの閾値は `Models.swift` の `CaptureStep` で変更できます。
  - 暗所では分散が下がりやすく、なかなか自動撮影されないことがあります。その場合は手動シャッターを使用してください。
- `lensPosition` による「近接」判定は機種によって値の分布が異なる簡易推定です。デバッグ表示で値を確認し、`nearLensPositionThreshold` を調整してください。
- 撮影される JPEG はビデオフレーム（1920×1080 → 縦向き 1080×1920）由来です。より高解像度が必要になったら `AVCapturePhotoOutput` の併用を検討してください。
- バックグラウンド移行時はセッションを停止し、復帰時に再開します。
