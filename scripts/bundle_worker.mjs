#!/usr/bin/env node
// worker/src/*.js を 1 ファイル（worker/dist/worker.js）にまとめる。
// PC が無い場合に、Cloudflare ダッシュボードのブラウザエディタへそのまま貼り付けるためのもの。
// 使い方: npm run bundle:worker   （--check で「最新かどうか」だけを確認）
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = resolve(ROOT, 'worker/src');
export const BUNDLE_PATH = resolve(ROOT, 'worker/dist/worker.js');

/** 名前付き export を外す（Workers のエントリでは default 以外の export は不要） */
function stripNamedExports(code) {
  return code.replace(/^export (?!default\b)/gm, '');
}

export function buildBundle() {
  const actions = stripNamedExports(readFileSync(resolve(SRC, 'actions.js'), 'utf8'));
  let index = readFileSync(resolve(SRC, 'index.js'), 'utf8');
  const importLine = /^import \{[^}]*\} from '\.\/actions\.js';\n/m;
  if (!importLine.test(index)) throw new Error('index.js の actions.js の import 行が見つかりません');
  index = stripNamedExports(index.replace(importLine, ''));
  if (/^import /m.test(actions + index)) throw new Error('未処理の import が残っています');
  return [
    '// ============================================================================',
    '// 自動生成ファイル（編集しないこと）: node scripts/bundle_worker.mjs',
    '// 元: worker/src/actions.js + worker/src/index.js',
    '// Cloudflare ダッシュボードの「コードを編集」に、このファイルの中身を丸ごと貼り付けて使う。',
    '// API キーはここに書かず、ダッシュボードの「変数とシークレット」で Secret として登録する。',
    '// ============================================================================',
    '',
    '// ---- actions.js ----',
    actions.trimEnd(),
    '',
    '// ---- index.js ----',
    index.trimEnd(),
    '',
  ].join('\n');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const bundle = buildBundle();
  if (process.argv.includes('--check')) {
    let current = '';
    try { current = readFileSync(BUNDLE_PATH, 'utf8'); } catch {}
    if (current !== bundle) {
      console.error('worker/dist/worker.js が古いです。npm run bundle:worker を実行してください');
      process.exit(1);
    }
    console.log('worker/dist/worker.js は最新です');
  } else {
    mkdirSync(dirname(BUNDLE_PATH), { recursive: true });
    writeFileSync(BUNDLE_PATH, bundle);
    console.log(`wrote ${BUNDLE_PATH} (${bundle.split('\n').length} lines)`);
  }
}
