/**
 * Plant Scanner VLM プロキシ（Cloudflare Workers）
 *
 *   POST /api/analyze-trait
 *     headers: Content-Type: application/json, X-App-Token: <APP_CLIENT_TOKEN>, Origin: <ALLOWED_ORIGIN>
 *     body:    { "actionId": "leaf_shape", "image": "<base64 JPEG>" }
 *     200:     { "actionId": "...", "outcomes": ["..."], "probabilities": [0.1, ...], "reason": "..." }
 *
 * 安全対策:
 *   - API キー（GEMINI_API_KEY）は Worker の Secret のみに保存し、クライアントには一切返さない
 *   - CORS とリクエスト受付を ALLOWED_ORIGIN（カンマ区切り可）に限定
 *   - X-App-Token による簡易認証（定数時間比較）、IP 単位のレート制限
 *   - 本文サイズ上限（画像 1.5MB）、JPEG マジックナンバー検証、未知フィールドの拒否
 *   - プロンプトは actionId の許可リストから固定テンプレートで組み立てる（自由記述は受け取らない）
 *   - VLM 出力は JSON スキーマ検証 → 0〜1 の有限数・要素数一致を確認 → 合計 1 に再正規化
 *   - 画像は保存もログ出力もせず、メモリ上で中継して破棄する
 *   - 必須の設定が欠けている場合は「閉じた状態」で失敗する（fail closed）
 */

import { ACTION_MAP, SYSTEM_PROMPT, buildPrompt } from './actions.js';

export const MAX_IMAGE_BYTES = 1.5 * 1024 * 1024;
const MAX_BODY_BYTES = Math.ceil((MAX_IMAGE_BYTES * 4) / 3) + 4096;
const GEMINI_ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/models';
const DEFAULT_MODEL = 'gemini-2.5-flash';
const UPSTREAM_TIMEOUT_MS = 20000;

// ---------------------------------------------------------------------------
// レスポンスヘルパ
// ---------------------------------------------------------------------------

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
};

function json(body, status, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...SECURITY_HEADERS, ...extraHeaders },
  });
}

function corsHeaders(origin) {
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-App-Token',
    'Access-Control-Max-Age': '600',
    Vary: 'Origin',
  };
}

export function parseAllowedOrigins(value) {
  return new Set(String(value || '')
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter((s) => /^https?:\/\/[^/\s]+$/.test(s)));
}

// ---------------------------------------------------------------------------
// 認証・レート制限
// ---------------------------------------------------------------------------

/** 定数時間比較（長さの違いも漏らさないよう SHA-256 同士を比較） */
async function tokensEqual(a, b) {
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(a)),
    crypto.subtle.digest('SHA-256', enc.encode(b)),
  ]);
  if (typeof crypto.subtle.timingSafeEqual === 'function') {
    return crypto.subtle.timingSafeEqual(ha, hb);   // Cloudflare Workers 拡張
  }
  const x = new Uint8Array(ha);
  const y = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < x.length; i += 1) diff |= x[i] ^ y[i];
  return diff === 0;
}

/** 分散環境では isolate ごとの簡易カウンタ（ベストエフォート）。本格的には RATE_LIMITER バインディングを使う */
const memoryBuckets = new Map();
export function memoryRateLimit(key, limitPerMinute, now = Date.now()) {
  const windowStart = Math.floor(now / 60000) * 60000;
  const bucket = memoryBuckets.get(key);
  if (!bucket || bucket.windowStart !== windowStart) {
    memoryBuckets.set(key, { windowStart, count: 1 });
    if (memoryBuckets.size > 5000) memoryBuckets.clear(); // メモリ暴走防止
    return true;
  }
  bucket.count += 1;
  return bucket.count <= limitPerMinute;
}

async function checkRateLimit(request, env) {
  const key = request.headers.get('CF-Connecting-IP') || 'unknown';
  if (env.RATE_LIMITER && typeof env.RATE_LIMITER.limit === 'function') {
    const { success } = await env.RATE_LIMITER.limit({ key });
    return success;
  }
  const limit = Math.max(1, Number(env.RATE_LIMIT_PER_MINUTE) || 20);
  return memoryRateLimit(key, limit);
}

// ---------------------------------------------------------------------------
// 入力検証
// ---------------------------------------------------------------------------

/** 上限を超えたら読み込みを打ち切る（Content-Length を偽装・省略されても守る） */
async function readBodyLimited(request, limit) {
  const reader = request.body?.getReader();
  if (!reader) return '';
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const buf = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) { buf.set(c, offset); offset += c.byteLength; }
  return new TextDecoder().decode(buf);
}

export class HttpError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

/** リクエスト本文の検証。{ action, image(base64) } を返す */
export function validateRequestPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new HttpError(400, 'invalid_json');
  const keys = Object.keys(payload);
  if (keys.some((k) => k !== 'actionId' && k !== 'image')) throw new HttpError(400, 'unexpected_field');

  const { actionId, image } = payload;
  if (typeof actionId !== 'string' || !ACTION_MAP.has(actionId)) throw new HttpError(400, 'unknown_action');
  if (typeof image !== 'string' || image.length < 16) throw new HttpError(400, 'invalid_image');
  if (image.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(image)) throw new HttpError(400, 'invalid_base64');

  const padding = image.endsWith('==') ? 2 : image.endsWith('=') ? 1 : 0;
  const byteLength = (image.length / 4) * 3 - padding;
  if (byteLength > MAX_IMAGE_BYTES) throw new HttpError(413, 'image_too_large');

  // JPEG マジックナンバー（FF D8 FF）
  const head = atob(image.slice(0, 8));
  if (head.charCodeAt(0) !== 0xff || head.charCodeAt(1) !== 0xd8 || head.charCodeAt(2) !== 0xff) {
    throw new HttpError(415, 'not_jpeg');
  }
  return { action: ACTION_MAP.get(actionId), image };
}

// ---------------------------------------------------------------------------
// VLM 出力の検証
// ---------------------------------------------------------------------------

/**
 * VLM の JSON 出力を検証・正規化する。
 *   - probabilities: outcomes と同じ要素数の配列、各要素は 0.0〜1.0 の有限数
 *   - 合計 > 0 を確認して合計 1 に再正規化
 *   - reason: 文字列（制御文字除去・200 文字まで）。欠落時は空文字
 */
export function validateModelOutput(output, expectedLength) {
  if (!output || typeof output !== 'object' || Array.isArray(output)) throw new HttpError(502, 'invalid_model_output');
  const probs = output.probabilities;
  if (!Array.isArray(probs) || probs.length !== expectedLength) throw new HttpError(502, 'invalid_model_output');
  if (probs.some((v) => typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1)) {
    throw new HttpError(502, 'invalid_model_output');
  }
  const total = probs.reduce((a, b) => a + b, 0);
  if (!(total > 0)) throw new HttpError(502, 'invalid_model_output');
  const reason = typeof output.reason === 'string'
    ? output.reason.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 200)
    : '';
  return { probabilities: probs.map((v) => v / total), reason };
}

// ---------------------------------------------------------------------------
// Gemini 呼び出し
// ---------------------------------------------------------------------------

function responseSchema(action) {
  const n = action.outcomes.length;
  return {
    type: 'OBJECT',
    properties: {
      probabilities: {
        type: 'ARRAY',
        items: { type: 'NUMBER' },
        minItems: n,
        maxItems: n,
        description: `Exactly ${n} probabilities (0..1), in option order, summing to 1.`,
      },
      reason: { type: 'STRING', description: 'Short visual justification in Japanese (max 80 characters).' },
    },
    required: ['probabilities', 'reason'],
    propertyOrdering: ['probabilities', 'reason'],
  };
}

async function callGemini(env, action, image) {
  const model = String(env.GEMINI_MODEL || DEFAULT_MODEL);
  if (!/^[a-z0-9][a-z0-9.\-]{0,63}$/.test(model)) throw new HttpError(500, 'server_not_configured');

  const body = {
    systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
    contents: [{
      role: 'user',
      parts: [
        { text: buildPrompt(action) },
        { inlineData: { mimeType: 'image/jpeg', data: image } },
      ],
    }],
    generationConfig: {
      temperature: 0,
      maxOutputTokens: 400,
      responseMimeType: 'application/json',
      responseSchema: responseSchema(action),
    },
  };

  let res;
  try {
    res = await fetch(`${GEMINI_ENDPOINT}/${model}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
  } catch {
    throw new HttpError(504, 'upstream_timeout');
  }
  if (res.status === 429) throw new HttpError(429, 'upstream_rate_limited');
  if (!res.ok) throw new HttpError(502, 'upstream_error');   // 上流のエラー本文はクライアントに返さない

  const data = await res.json().catch(() => null);
  const text = data?.candidates?.[0]?.content?.parts?.map((p) => p?.text ?? '').join('') ?? '';
  let parsed;
  try { parsed = JSON.parse(text); } catch { throw new HttpError(502, 'invalid_model_output'); }
  return validateModelOutput(parsed, action.outcomes.length);
}

// ---------------------------------------------------------------------------
// ハンドラ
// ---------------------------------------------------------------------------

export async function handleRequest(request, env) {
  const url = new URL(request.url);
  const origin = request.headers.get('Origin');
  const allowed = parseAllowedOrigins(env.ALLOWED_ORIGIN);
  const originOk = !!origin && allowed.has(origin);
  const cors = originOk ? corsHeaders(origin) : {};

  if (url.pathname !== '/api/analyze-trait') return json({ error: 'not_found' }, 404, cors);

  if (request.method === 'OPTIONS') {
    return originOk
      ? new Response(null, { status: 204, headers: { ...SECURITY_HEADERS, ...cors } })
      : new Response(null, { status: 403, headers: SECURITY_HEADERS });
  }
  if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, { ...cors, Allow: 'POST, OPTIONS' });
  if (!originOk) return json({ error: 'forbidden_origin' }, 403);

  // 必須設定が欠けていれば閉じた状態で失敗
  if (!env.GEMINI_API_KEY || !env.APP_CLIENT_TOKEN || allowed.size === 0) {
    return json({ error: 'server_not_configured' }, 500, cors);
  }

  const token = request.headers.get('X-App-Token') || '';
  // ダッシュボードへのコピー＆ペーストで紛れ込みやすい前後の空白・改行・引用符は無視する
  const expected = String(env.APP_CLIENT_TOKEN).trim().replace(/^["']|["']$/g, '');
  if (!(await tokensEqual(token.trim(), expected))) return json({ error: 'unauthorized' }, 401, cors);

  if (!(await checkRateLimit(request, env))) return json({ error: 'rate_limited' }, 429, { ...cors, 'Retry-After': '60' });

  const contentType = request.headers.get('Content-Type') || '';
  if (!contentType.toLowerCase().startsWith('application/json')) return json({ error: 'unsupported_media_type' }, 415, cors);

  const declared = Number(request.headers.get('Content-Length'));
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return json({ error: 'payload_too_large' }, 413, cors);

  const started = Date.now();
  let actionId = null;
  try {
    const raw = await readBodyLimited(request, MAX_BODY_BYTES);
    if (raw === null) throw new HttpError(413, 'payload_too_large');
    let payload;
    try { payload = JSON.parse(raw); } catch { throw new HttpError(400, 'invalid_json'); }

    const { action, image } = validateRequestPayload(payload);
    actionId = action.id;
    const { probabilities, reason } = await callGemini(env, action, image);

    // ログには画像・理由文を出さない（メタデータのみ）
    console.log(JSON.stringify({ event: 'analyze', actionId, status: 200, ms: Date.now() - started }));
    return json({ actionId: action.id, outcomes: action.outcomes.map((o) => o.id), probabilities, reason }, 200, cors);
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 500;
    const code = err instanceof HttpError ? err.code : 'internal_error';
    console.log(JSON.stringify({ event: 'analyze', actionId, status, code, ms: Date.now() - started }));
    return json({ error: code }, status, cors);
  }
}

export default {
  async fetch(request, env) {
    try {
      return await handleRequest(request, env);
    } catch {
      return json({ error: 'internal_error' }, 500);
    }
  },
};
