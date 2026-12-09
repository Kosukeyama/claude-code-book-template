// ベイズ更新・期待情報利得（EIG）・事前分布・終了判定の単体テスト
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  bayesUpdate,
  compareObservations,
  computePrior,
  entropy,
  expectedInformationGain,
  finishReason,
  normalize,
  predictiveDistribution,
  selectNextAction,
  temperEvidence,
  topCandidates,
} from '../web-poc/inference.js';
import { loadData } from './helpers.mjs';

const { model } = loadData();
const idx = (id) => model.speciesIds.indexOf(id);
const close = (a, b, eps = 1e-9) => Math.abs(a - b) < eps;
const oneHot = (actionId, outcomeId) => model.actions.get(actionId).outcomes.map((o) => (o.id === outcomeId ? 1 : 0));

/** 2 種だけに確率を集中させた事後分布 */
function splitBetween(a, b) {
  const p = model.speciesIds.map(() => 0);
  p[idx(a)] = 0.5;
  p[idx(b)] = 0.5;
  return p;
}

test('normalize / entropy の基本性質', () => {
  assert.deepEqual(normalize([1, 1, 2]), [0.25, 0.25, 0.5]);
  assert.deepEqual(normalize([0, 0]), [0.5, 0.5], '全て 0 なら一様');
  assert.deepEqual(normalize([NaN, -1, 2]), [0, 0, 1], '不正値は 0 扱い');
  assert.ok(close(entropy([0.5, 0.5]), 1));
  assert.ok(close(entropy([1, 0, 0]), 0));
  assert.ok(close(entropy(normalize(new Array(8).fill(1))), 3));
});

test('bayesUpdate: one-hot 証拠は通常のベイズ則と一致する', () => {
  const prior = normalize(model.speciesIds.map(() => 1));
  const L = model.likelihood.get('flower_color');
  const y = model.actions.get('flower_color').outcomes.findIndex((o) => o.id === 'yellow');
  const post = bayesUpdate(prior, L, oneHot('flower_color', 'yellow'));
  // 手計算: P(s|y) = P(s)L[s][y] / Σ
  const manual = normalize(prior.map((p, s) => p * L[s][y]));
  post.forEach((v, i) => assert.ok(close(v, manual[i]), `index ${i}`));
  assert.ok(close(post.reduce((a, b) => a + b, 0), 1));
  // 黄色の花の種が上位に来る
  const top = topCandidates(post, model, 5).map((c) => c.id);
  assert.ok(top.includes('taraxacum_officinale') && top.includes('oxalis_corniculata'));
});

test('bayesUpdate: 一様なソフトエビデンスでは事後分布が変わらない', () => {
  const prior = computePrior(model, { month: 4 });
  const L = model.likelihood.get('leaf_shape');
  const post = bayesUpdate(prior, L, new Array(L[0].length).fill(1));
  post.forEach((v, i) => assert.ok(close(v, prior[i]), `index ${i}`));
});

test('bayesUpdate: ソフトエビデンスは one-hot より穏やかに更新する', () => {
  const prior = normalize(model.speciesIds.map(() => 1));
  const L = model.likelihood.get('leaf_underside_hairs');
  const hard = bayesUpdate(prior, L, oneHot('leaf_underside_hairs', 'white_woolly'));
  const soft = bayesUpdate(prior, L, temperEvidence(oneHot('leaf_underside_hairs', 'white_woolly'), 0.6));
  const yomogi = idx('artemisia_indica');
  assert.ok(hard[yomogi] > soft[yomogi] && soft[yomogi] > prior[yomogi]);
  assert.throws(() => bayesUpdate(prior, L, [1, 0]), /長さ/);
});

test('temperEvidence: 信頼度 r で一様分布と混合する', () => {
  assert.deepEqual(temperEvidence([1, 0, 0, 0], 1), [1, 0, 0, 0]);
  assert.deepEqual(temperEvidence([1, 0, 0, 0], 0), [0.25, 0.25, 0.25, 0.25]);
  const t = temperEvidence([0.8, 0.2], 0.5);
  assert.ok(close(t[0], 0.65) && close(t[1], 0.35));
});

test('EIG: 非負・H(S) 以下・識別できない形質では 0 に近い', () => {
  const prior = normalize(model.speciesIds.map(() => 1));
  const hS = entropy(prior);
  for (const [actionId, L] of model.likelihood) {
    const eig = expectedInformationGain(prior, L);
    assert.ok(eig >= 0 && eig <= hS + 1e-9, `${actionId}: ${eig}`);
    assert.ok(eig <= entropy(predictiveDistribution(prior, L)) + 1e-9, `${actionId}: EIG ≤ H(Y)`);
  }
  // 確信済み（1 種に集中）なら、どの観測も情報を持たない
  const certain = model.speciesIds.map((_, i) => (i === 0 ? 1 : 0));
  for (const L of model.likelihood.values()) assert.ok(expectedInformationGain(certain, L) < 1e-9);
});

test('EIG: 2 種のタンポポで迷っているときは「総苞の反り返り」が最も有益', () => {
  const posterior = splitBetween('taraxacum_officinale', 'taraxacum_platycarpum');
  const eigInvolucre = expectedInformationGain(posterior, model.likelihood.get('involucre_reflexed'));
  const eigColor = expectedInformationGain(posterior, model.likelihood.get('flower_color'));
  assert.ok(eigInvolucre > 0.5, `総苞 EIG = ${eigInvolucre}`);
  assert.ok(eigColor < 0.01, `花色 EIG = ${eigColor}（両種とも黄色なので情報なし）`);
  const sel = selectNextAction(posterior, model, { candidates: [...model.actions.keys()], lambda: 0.3 });
  assert.equal(sel.actionId, 'involucre_reflexed');
  // ランキングはスコア降順
  for (let i = 1; i < sel.ranking.length; i += 1) assert.ok(sel.ranking[i - 1].score >= sel.ranking[i].score);
});

test('EIG: 似た 2 種で迷うときは、その 2 種を分ける形質が選ばれ、共通の形質は選ばれない', () => {
  const all = [...model.actions.keys()];
  // ハルジオン／ヒメジョオン：葉が茎を抱くか・茎の毛の密度で分かれる（花色・草姿はほぼ同じ）
  const erigeron = selectNextAction(splitBetween('erigeron_philadelphicus', 'erigeron_annuus'), model, { candidates: all });
  assert.ok(['leaf_clasping_stem', 'stem_hair_pattern'].includes(erigeron.actionId), erigeron.actionId);
  const rank = (sel, id) => sel.ranking.find((r) => r.actionId === id);
  assert.ok(rank(erigeron, 'leaf_clasping_stem').eig > 0.5);
  assert.ok(rank(erigeron, 'growth_habit').eig < 0.01, '草姿は両種とも直立で情報なし');
  // 抱く形質だけに絞れば、それが選ばれる
  assert.equal(selectNextAction(splitBetween('erigeron_philadelphicus', 'erigeron_annuus'), model,
    { candidates: ['leaf_clasping_stem', 'flower_color', 'growth_habit'] }).actionId, 'leaf_clasping_stem');
  // ハコベ／オランダミミナグサ：草姿（這う vs 直立）と茎の毛（片側 1 列 vs 多い）がどちらも同程度に分けるが、
  // 草姿の方が観測コストが低いので −λ·Cost により草姿が選ばれる
  const stellaria = selectNextAction(splitBetween('stellaria_media', 'cerastium_glomeratum'), model, { candidates: all });
  assert.equal(stellaria.actionId, 'growth_habit');
  assert.ok(Math.abs(rank(stellaria, 'growth_habit').eig - rank(stellaria, 'stem_hair_pattern').eig) < 0.05);
  assert.ok(model.actions.get('growth_habit').cost < model.actions.get('stem_hair_pattern').cost);
  // 草姿が観測できない（候補から外れた）場合は茎の毛が選ばれる
  assert.equal(selectNextAction(splitBetween('stellaria_media', 'cerastium_glomeratum'), model,
    { candidates: all.filter((id) => id !== 'growth_habit') }).actionId, 'stem_hair_pattern');
});

test('selectNextAction: コスト λ が大きいと低コストの観測が優先される', () => {
  const prior = normalize(model.speciesIds.map(() => 1));
  const all = [...model.actions.keys()];
  const cheap = selectNextAction(prior, model, { candidates: all, lambda: 10 });
  const minCost = Math.min(...all.map((id) => model.actions.get(id).cost));
  assert.equal(model.actions.get(cheap.actionId).cost, minCost);
});

test('selectNextAction: 候補なし・利得なしなら null', () => {
  const prior = normalize(model.speciesIds.map(() => 1));
  assert.equal(selectNextAction(prior, model, { candidates: [] }), null);
  const certain = model.speciesIds.map((_, i) => (i === 0 ? 1 : 0));
  assert.equal(selectNextAction(certain, model, { candidates: [...model.actions.keys()] }), null);
});

test('computePrior: 開花期の種を重く、花期外も 0 にしない。北日本は 1 か月遅らせる', () => {
  const april = computePrior(model, { month: 4 });
  assert.ok(close(april.reduce((a, b) => a + b, 0), 1));
  // カントウタンポポ（3〜5 月）は 4 月に花期、ヒメジョオン（6〜10 月）は花期外
  assert.ok(april[idx('taraxacum_platycarpum')] > april[idx('erigeron_annuus')]);
  assert.ok(april[idx('erigeron_annuus')] > 0);
  assert.ok(close(april[idx('taraxacum_platycarpum')] / april[idx('erigeron_annuus')], 1 / 0.3));
  // 6 月：南では ハルジオン（4〜6 月）が花期、北（緯度 43°）では実効 5 月なのでヒメジョオン（6〜10 月）は花期外
  const juneSouth = computePrior(model, { month: 6, latitude: 33 });
  const juneNorth = computePrior(model, { month: 6, latitude: 43 });
  assert.ok(juneSouth[idx('erigeron_annuus')] > juneNorth[idx('erigeron_annuus')]);
  // 月不明なら一様
  const uniform = computePrior(model, {});
  assert.ok(uniform.every((v) => close(v, 1 / model.speciesIds.length)));
});

test('finishReason: 確信・最大ターン・候補なし・継続の分岐', () => {
  assert.equal(finishReason({ posterior: [0.9, 0.1], turn: 1 }), 'confident');
  assert.equal(finishReason({ posterior: [0.6, 0.4], turn: 4, maxTurns: 4 }), 'max_turns');
  assert.equal(finishReason({ posterior: [0.6, 0.4], turn: 2, hasNextAction: false }), 'no_actions');
  assert.equal(finishReason({ posterior: [0.6, 0.4], turn: 2, hasNextAction: true }), null);
  assert.equal(finishReason({ posterior: [0.85, 0.15], turn: 0, threshold: 0.85 }), 'confident', '閾値ちょうどは確信');
});

test('compareObservations: 典型形質との一致・不一致を判定', () => {
  const obs = [
    { actionId: 'involucre_reflexed', evidence: oneHot('involucre_reflexed', 'reflexed'), source: 'manual' },
    { actionId: 'flower_color', evidence: oneHot('flower_color', 'yellow'), source: 'vlm' },
  ];
  const seiyou = compareObservations(model, idx('taraxacum_officinale'), obs);
  assert.equal(seiyou[0].verdict, 'match');
  assert.equal(seiyou[1].verdict, 'match');
  const kanto = compareObservations(model, idx('taraxacum_platycarpum'), obs);
  assert.equal(kanto[0].verdict, 'mismatch');
  assert.equal(kanto[0].typical, model.actions.get('involucre_reflexed').outcomes[1].label);
});

test('buildModel: 壊れた確率ベクトルを検出する', async () => {
  const { buildModel } = await import('../web-poc/inference.js');
  const { traits, dataset } = loadData();
  const broken = structuredClone(traits);
  broken.likelihoods[broken.species_order[0]].flower_color[0] += 0.5;
  assert.throws(() => buildModel(broken, dataset), /確率ベクトル/);
  const short = structuredClone(traits);
  short.likelihoods[short.species_order[0]].leaf_shape.pop();
  assert.throws(() => buildModel(short, dataset), /長さ/);
});
