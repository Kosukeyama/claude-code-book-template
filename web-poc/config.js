/*
 * アプリ設定（このファイルは公開されます。秘密情報は絶対に書かないこと）
 *
 * vlmEndpoint
 *   Cloudflare Workers の VLM プロキシ URL。空文字なら AI 判定を使わず「手動回答モード」で動作します。
 *   設定したら index.html の CSP `connect-src` にも同じオリジンを追加してください（追加しないと通信がブロックされます）。
 *   例: 'https://plant-vlm-proxy.your-subdomain.workers.dev/api/analyze-trait'
 *
 * appClientToken
 *   Workers の APP_CLIENT_TOKEN と同じ値。GitHub Pages 上では誰でも読めるため「秘密」ではなく、
 *   無差別なアクセスを弾くための簡易的な合言葉です。本当の保護は Worker 側の
 *   オリジン制限・レート制限・Gemini API の利用上限で行います（worker/README.md 参照）。
 *   VLM の API キーはここに絶対に書かないでください（Worker の Secret にのみ保存）。
 */
export const APP_CONFIG = Object.freeze({
  vlmEndpoint: 'https://plant-vlm-proxy.yama-testlab.workers.dev/api/analyze-trait',
  appClientToken: '572010b1affd06c56140c692dd369b50a378cc27',

  // true: ピントと角度の条件を 0.5 秒保つと自動で撮影 / false: シャッターボタンでのみ撮影
  autoCapture: false,

  // 推論パラメータ
  maxTurns: 4,               // 最大観測回数
  confidenceThreshold: 0.85, // これ以上の事後確率で 1 種に断定
  costLambda: 0.3,           // EIG − λ·Cost の λ
  vlmReliability: 0.8,       // VLM 出力の信頼度（尤度証拠をこの割合でなまらせる）
});
