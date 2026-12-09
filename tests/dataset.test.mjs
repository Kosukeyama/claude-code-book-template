// データセットの整合性・ライセンス・CSP・Worker 許可リストとの一致を検証する
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

import { loadData, parseCsp, readText, ROOT } from './helpers.mjs';
import { ALLOWED_IMAGE_HOSTS, profileToLikelihood } from '../scripts/build_reference_dataset.mjs';
import { ACTIONS as WORKER_ACTIONS } from '../worker/src/actions.js';

const { traits, dataset } = loadData();
const ALLOWED_LICENSES = new Set(['cc0', 'cc-by', 'cc-by-sa']);

test('reference_dataset.json: 30 種・ID 一意・必須項目', () => {
  assert.equal(dataset.species.length, 30);
  const ids = dataset.species.map((s) => s.id);
  assert.equal(new Set(ids).size, 30);
  for (const s of dataset.species) {
    for (const key of ['japanese_name', 'scientific_name', 'habitat', 'key_feature', 'origin']) {
      assert.ok(typeof s[key] === 'string' && s[key].length > 0, `${s.id}.${key}`);
    }
    assert.ok(s.taxonomy?.family, `${s.id}: 科がない`);
    assert.ok(s.taxonomy?.family_ja, `${s.id}: 科（和名）がない`);
    assert.ok(s.taxonomy?.genus, `${s.id}: 属がない`);
    for (const part of ['flower', 'leaf', 'stem', 'fruit']) {
      assert.ok(s.diagnostic_traits?.[part], `${s.id}: diagnostic_traits.${part}`);
    }
    assert.ok(Array.isArray(s.similar_species_diff) && s.similar_species_diff.length > 0, `${s.id}: similar_species_diff`);
    assert.ok(s.flowering_months.every((m) => Number.isInteger(m) && m >= 1 && m <= 12), `${s.id}: flowering_months`);
    if (s.caution_toxic_lookalike) {
      assert.ok(s.caution_toxic_lookalike.lookalikes.length > 0);
      assert.ok(s.caution_toxic_lookalike.distinguishing_points.length > 0);
    }
  }
  // 有毒類似種の注意が付いた種が存在すること（UI の注意表示の対象）
  assert.ok(dataset.species.filter((s) => s.caution_toxic_lookalike).length >= 3);
});

test('reference_photos: オープンライセンス・出典必須・許可ホストの https URL のみ', () => {
  let count = 0;
  for (const s of dataset.species) {
    assert.ok(s.reference_photos.length <= 3, `${s.id}: 写真は最大 3 枚`);
    for (const p of s.reference_photos) {
      count += 1;
      assert.ok(ALLOWED_LICENSES.has(p.license_code), `${s.id}: ライセンス ${p.license_code}`);
      assert.ok(p.license && p.attribution && p.creator, `${s.id}: クレジット欠落`);
      for (const key of ['image_url', 'thumbnail_url']) {
        const u = new URL(p[key]);
        assert.equal(u.protocol, 'https:', `${s.id}: ${key} が https でない`);
        assert.ok(ALLOWED_IMAGE_HOSTS.includes(u.hostname), `${s.id}: 未許可ホスト ${u.hostname}`);
        assert.equal(u.search, '', `${s.id}: ${key} にクエリ文字列（トラッキング）が残っている`);
      }
      assert.equal(new URL(p.source_url).protocol, 'https:');
      assert.equal(new URL(p.license_url).protocol, 'https:');
      assert.ok(!/[<>]/.test(p.attribution), `${s.id}: attribution に HTML が混入`);
    }
  }
  assert.ok(count > 0, '参照写真が 1 枚もない');
});

test('species_traits.json: 10 アクション・30 種分の確率ベクトル（和 = 1）', () => {
  assert.equal(traits.actions.length, 10);
  const expectedActions = ['flower_color', 'flower_structure', 'involucre_reflexed', 'growth_habit', 'leaf_shape',
    'leaf_underside_hairs', 'stem_cross_section', 'stem_hair_pattern', 'leaf_clasping_stem', 'plant_odor'];
  assert.deepEqual(traits.actions.map((a) => a.id).sort(), [...expectedActions].sort());
  for (const a of traits.actions) {
    assert.ok(['overview', 'underside', 'macro', 'manual'].includes(a.capture_mode), `${a.id}.capture_mode`);
    assert.ok(a.part && a.cost > 0 && a.outcomes.length >= 2, a.id);
    assert.ok(a.target_pitch_deg === null || (a.target_pitch_deg.length === 2 && a.target_pitch_deg[0] < a.target_pitch_deg[1]));
    assert.equal(new Set(a.outcomes.map((o) => o.id)).size, a.outcomes.length, `${a.id}: outcome id 重複`);
  }
  assert.deepEqual(traits.species_order, dataset.species.map((s) => s.id));
  for (const sid of traits.species_order) {
    for (const a of traits.actions) {
      const vec = traits.likelihoods[sid][a.id];
      assert.equal(vec.length, a.outcomes.length, `${sid}/${a.id} 長さ`);
      assert.ok(vec.every((v) => Number.isFinite(v) && v > 0 && v <= 1), `${sid}/${a.id} 値域`);
      const sum = vec.reduce((x, y) => x + y, 0);
      assert.ok(Math.abs(sum - 1) < 1e-9, `${sid}/${a.id} 和 = ${sum}`);
    }
  }
});

test('profileToLikelihood: ノイズ付き正規化で和が 1', () => {
  const outcomes = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  const v = profileToLikelihood({ a: 1 }, outcomes, 0.09);
  assert.ok(Math.abs(v.reduce((x, y) => x + y, 0) - 1) < 1e-9);
  assert.ok(v[0] > 0.9 && v[1] > 0 && v[2] > 0);
  const u = profileToLikelihood({}, outcomes);
  assert.ok(u.every((x) => Math.abs(x - 1 / 3) < 1e-3), '空プロファイルは一様');
});

test('CSP: ワイルドカード禁止・img-src が参照写真のホストを網羅', () => {
  const csp = parseCsp();
  for (const [name, values] of Object.entries(csp)) {
    assert.ok(!values.some((v) => v.includes('*')), `${name} にワイルドカード`);
  }
  assert.deepEqual(csp['default-src'], ["'none'"]);
  assert.deepEqual(csp['script-src'], ["'self'"]);
  const imgHosts = csp['img-src'].filter((v) => v.startsWith('https://')).map((v) => new URL(v).hostname);
  assert.deepEqual([...imgHosts].sort(), [...ALLOWED_IMAGE_HOSTS].sort());
  const photoHosts = new Set(dataset.species.flatMap((s) => s.reference_photos.map((p) => new URL(p.thumbnail_url).hostname)));
  for (const h of photoHosts) assert.ok(imgHosts.includes(h), `CSP img-src に ${h} がない`);
  assert.ok(csp['connect-src'].includes("'self'"));
  assert.ok(csp['connect-src'].every((v) => v === "'self'" || v.startsWith('https://')), 'connect-src は self と https のみ');
});

test('Worker の許可リストと species_traits.json の outcomes が完全一致（manual は除外）', () => {
  const traitMap = new Map(traits.actions.map((a) => [a.id, a]));
  const vlmActions = traits.actions.filter((a) => a.capture_mode !== 'manual').map((a) => a.id).sort();
  assert.deepEqual(WORKER_ACTIONS.map((a) => a.id).sort(), vlmActions);
  for (const wa of WORKER_ACTIONS) {
    assert.deepEqual(wa.outcomes.map((o) => o.id), traitMap.get(wa.id).outcomes.map((o) => o.id), wa.id);
  }
});

test('フロントエンドに innerHTML・eval・API キーらしき文字列がない', () => {
  const dir = join(ROOT, 'web-poc');
  for (const name of readdirSync(dir).filter((n) => n.endsWith('.js') || n.endsWith('.html'))) {
    const src = readText(`web-poc/${name}`);
    const code = src.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
    assert.ok(!/\.innerHTML\s*=|insertAdjacentHTML|outerHTML\s*=/.test(code), `${name}: innerHTML 系 API`);
    assert.ok(!/\beval\s*\(|new Function\s*\(/.test(code), `${name}: eval`);
    assert.ok(!/AIza[0-9A-Za-z_-]{20,}/.test(src), `${name}: Google API キーらしき文字列`);
    assert.ok(!/sk-[A-Za-z0-9]{20,}/.test(src), `${name}: API キーらしき文字列`);
  }
});
