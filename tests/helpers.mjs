import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildModel } from '../web-poc/inference.js';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export function readJson(relPath) {
  return JSON.parse(readFileSync(join(ROOT, relPath), 'utf8'));
}

export function readText(relPath) {
  return readFileSync(join(ROOT, relPath), 'utf8');
}

export function loadData() {
  const traits = readJson('web-poc/species_traits.json');
  const dataset = readJson('web-poc/reference_dataset.json');
  return { traits, dataset, model: buildModel(traits, dataset) };
}

/** index.html の CSP をディレクティブごとの配列に分解 */
export function parseCsp() {
  const html = readText('web-poc/index.html');
  const m = html.match(/http-equiv="Content-Security-Policy"\s+content="([^"]+)"/);
  if (!m) throw new Error('CSP meta タグが見つかりません');
  const directives = {};
  for (const part of m[1].split(';')) {
    const [name, ...values] = part.trim().split(/\s+/);
    if (name) directives[name] = values;
  }
  return directives;
}
