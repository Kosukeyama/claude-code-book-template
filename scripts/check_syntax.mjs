#!/usr/bin/env node
// すべての JS / MJS ファイルを `node --check` で構文チェックし、JSON ファイルのパースを確認する。
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TARGET_DIRS = ['web-poc', 'scripts', 'worker', 'tests'];
const IGNORE = new Set(['node_modules', '.wrangler', '.git']);

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (IGNORE.has(name)) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path, out);
    else out.push(path);
  }
  return out;
}

let failed = 0;
for (const file of TARGET_DIRS.flatMap((d) => walk(join(ROOT, d)))) {
  const rel = relative(ROOT, file);
  try {
    if (/\.(m?js)$/.test(file)) execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
    else if (file.endsWith('.json')) JSON.parse(readFileSync(file, 'utf8'));
    else continue;
    console.log(`ok   ${rel}`);
  } catch (err) {
    failed += 1;
    console.error(`FAIL ${rel}\n${err.stderr?.toString() || err.message}`);
  }
}
if (failed) {
  console.error(`\n${failed} 件のエラー`);
  process.exit(1);
}
console.log('\nすべての構文チェックに合格しました');
