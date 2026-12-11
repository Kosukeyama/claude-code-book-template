// 貼り付け用の 1 ファイル版 Worker（worker/dist/worker.js）が最新で、元のソースと同じように動くことを確認する。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { buildBundle, BUNDLE_PATH } from '../scripts/bundle_worker.mjs';

const ORIGIN = 'https://example.github.io';
const ENV = { ALLOWED_ORIGIN: ORIGIN, GEMINI_API_KEY: 'test-key', APP_CLIENT_TOKEN: 'tok-123' };

test('worker/dist/worker.js が worker/src と一致している（npm run bundle:worker 済み）', () => {
  assert.equal(readFileSync(BUNDLE_PATH, 'utf8'), buildBundle());
});

test('1 ファイル版は default export だけを持ち、import を含まない', async () => {
  const code = readFileSync(BUNDLE_PATH, 'utf8');
  assert.doesNotMatch(code, /^import /m);
  const mod = await import(pathToFileURL(BUNDLE_PATH).href);
  assert.deepEqual(Object.keys(mod), ['default']);
  assert.equal(typeof mod.default.fetch, 'function');
});

test('1 ファイル版も CORS・トークン・fail closed が効く', async () => {
  const { default: worker } = await import(pathToFileURL(BUNDLE_PATH).href);
  const req = (origin, token) => new Request('https://w.example/api/analyze-trait', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin, 'X-App-Token': token },
    body: JSON.stringify({ actionId: 'leaf_shape', image: '/9j/AAAA' }),
  });
  assert.equal((await worker.fetch(req('https://evil.example', 'tok-123'), ENV)).status, 403);
  assert.equal((await worker.fetch(req(ORIGIN, 'wrong'), ENV)).status, 401);
  const noKey = await worker.fetch(req(ORIGIN, 'tok-123'), { ...ENV, GEMINI_API_KEY: '' });
  assert.ok(noKey.status >= 500, `設定不足は拒否されるべき: ${noKey.status}`);
  const pre = await worker.fetch(new Request('https://w.example/api/analyze-trait', {
    method: 'OPTIONS', headers: { Origin: ORIGIN, 'Access-Control-Request-Method': 'POST' } }), ENV);
  assert.equal(pre.headers.get('Access-Control-Allow-Origin'), ORIGIN);
});
