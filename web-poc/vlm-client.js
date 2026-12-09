/*
 * Cloudflare Workers VLM プロキシのクライアント。
 *
 * セキュリティ方針:
 *   - 送るのは actionId（許可リストの ID）と縮小した JPEG だけ。プロンプト文字列は送らない
 *   - 位置情報・端末情報は送らない（画像は canvas で再エンコードするため EXIF も含まれない）
 *   - 応答は Worker 側で検証済みだが、ここでも同じスキーマ検証を行う（多層防御）
 *   - 通信先は index.html の CSP connect-src でも制限される
 */

export const MAX_IMAGE_BYTES = 1.5 * 1024 * 1024;

/**
 * VLM 応答の検証と正規化（Worker と同じ規則）。
 *   - outcomes の id 列が完全一致すること（順序のずれを検出）
 *   - probabilities が outcomes と同じ長さの、0.0〜1.0 の有限数の配列であること
 *   - 合計が 0 より大きいこと → 合計 1 に再正規化
 * @returns {{ probabilities: number[], reason: string }}
 */
export function validateVlmResponse(json, outcomes) {
  if (!json || typeof json !== 'object') throw new Error('応答が JSON オブジェクトではありません');
  const expectedIds = outcomes.map((o) => o.id);
  if (!Array.isArray(json.outcomes) || json.outcomes.length !== expectedIds.length
      || json.outcomes.some((id, i) => id !== expectedIds[i])) {
    throw new Error('outcomes の定義がアプリと一致しません（Worker とデータの版ずれ）');
  }
  const probs = json.probabilities;
  if (!Array.isArray(probs) || probs.length !== expectedIds.length) {
    throw new Error('probabilities の要素数が不正です');
  }
  if (probs.some((v) => typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1)) {
    throw new Error('probabilities に 0〜1 の範囲外の値があります');
  }
  const total = probs.reduce((a, b) => a + b, 0);
  if (!(total > 0)) throw new Error('probabilities の合計が 0 です');
  const reason = typeof json.reason === 'string'
    // 制御文字を除去し長さを制限（表示は textContent のみ）
    ? json.reason.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 200)
    : '';
  return { probabilities: probs.map((v) => v / total), reason };
}

/** 画像を長辺 maxEdge 以下の JPEG に縮小（EXIF 等のメタデータも落ちる） */
async function downscaleJpeg(blob, maxEdge, quality) {
  const bitmap = await createImageBitmap(blob);
  try {
    const scale = Math.min(1, maxEdge / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return await new Promise((resolve, reject) => {
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('JPEG 変換に失敗'))), 'image/jpeg', quality);
    });
  } finally {
    bitmap.close?.();
  }
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result);
      resolve(result.slice(result.indexOf(',') + 1)); // "data:image/jpeg;base64," を除去
    };
    reader.onerror = () => reject(reader.error || new Error('画像の読み込みに失敗'));
    reader.readAsDataURL(blob);
  });
}

export class VlmClient {
  #endpoint;
  #token;
  #timeoutMs;
  #maxEdge;

  constructor({ endpoint = '', clientToken = '', timeoutMs = 20000, maxEdge = 1024 } = {}) {
    this.#endpoint = VlmClient.#sanitizeEndpoint(endpoint);
    this.#token = String(clientToken || '');
    this.#timeoutMs = timeoutMs;
    this.#maxEdge = maxEdge;
  }

  /** https の URL のみ受け付ける（localhost は開発用に http も可） */
  static #sanitizeEndpoint(endpoint) {
    if (!endpoint) return '';
    try {
      const url = new URL(endpoint);
      const isLocal = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
      if (url.protocol === 'https:' || (isLocal && url.protocol === 'http:')) return url.href;
    } catch { /* fallthrough */ }
    console.warn('vlmEndpoint が不正なため AI 判定を無効化しました');
    return '';
  }

  get isConfigured() {
    return this.#endpoint !== '';
  }

  isAvailable() {
    return this.isConfigured && (typeof navigator === 'undefined' || navigator.onLine !== false);
  }

  async analyze({ actionId, outcomes, blob }) {
    if (!this.isAvailable()) throw new Error('AI 判定は利用できません');

    let jpeg = await downscaleJpeg(blob, this.#maxEdge, 0.82);
    if (jpeg.size > MAX_IMAGE_BYTES) jpeg = await downscaleJpeg(blob, Math.round(this.#maxEdge * 0.7), 0.7);
    if (jpeg.size > MAX_IMAGE_BYTES) throw new Error('画像サイズが上限を超えています');

    const image = await blobToBase64(jpeg);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#timeoutMs);
    let res;
    try {
      res = await fetch(this.#endpoint, {
        method: 'POST',
        mode: 'cors',
        credentials: 'omit',
        cache: 'no-store',
        referrerPolicy: 'no-referrer',
        headers: { 'Content-Type': 'application/json', 'X-App-Token': this.#token },
        body: JSON.stringify({ actionId, image }),
        signal: controller.signal,
      });
    } catch (err) {
      throw new Error(err?.name === 'AbortError' ? 'タイムアウトしました' : '通信できませんでした（CSP・ネットワークを確認）');
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) {
      const messages = { 401: '認証エラー', 403: '許可されていないオリジン', 413: '画像が大きすぎます', 429: '利用回数の上限に達しました' };
      throw new Error(messages[res.status] || `サーバーエラー (${res.status})`);
    }
    let json;
    try { json = await res.json(); } catch { throw new Error('応答を解析できません'); }
    return validateVlmResponse(json, outcomes);
  }
}
