// 対話型同定エンジンの分岐テスト（模擬ユーザー・模擬 VLM を流す）
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { IdentificationEngine } from '../web-poc/engine.js';
import { loadData } from './helpers.mjs';

const { model, traits } = loadData();

/** 種 s の典型（最尤）outcome index */
function typicalOutcome(speciesId, actionId) {
  const row = traits.likelihoods[speciesId][actionId];
  return row.indexOf(Math.max(...row));
}

function createEngine(opts = {}) {
  const engine = new IdentificationEngine({ model, maxTurns: 4, threshold: 0.85, ...opts });
  const commands = [];
  engine.onGuidance((c) => commands.push(c));
  return { engine, commands, last: () => commands[commands.length - 1] };
}

const fakePacket = (actionId) => ({ id: `pkt-${actionId}`, actionId, blob: { size: 1 } });

/** 模擬ユーザー：種 s の典型形質で答え続ける（VLM なし → 撮影後に質問で回答） */
async function runSimulatedUser(engine, last, speciesId, { maxSteps = 20 } = {}) {
  for (let i = 0; i < maxSteps; i += 1) {
    const cmd = last();
    if (cmd.type === 'finished') return cmd.result;
    if (cmd.type === 'capture') {
      await engine.submitCapture(fakePacket(cmd.action.id));
      continue;
    }
    if (cmd.type === 'question') {
      engine.answer(cmd.action.id, typicalOutcome(speciesId, cmd.action.id), cmd.packet?.id ?? null);
      continue;
    }
    // evidence / analyzing 等の後は次のコマンドが続いているはず
  }
  throw new Error('終了しませんでした');
}

test('VLM なし: capture → 撮影 → 質問（手動回答フォールバック）→ 次のアクション', async () => {
  const { engine, commands, last } = createEngine();
  engine.start({ month: 4 });
  assert.equal(commands[0].type === 'capture' || commands[0].type === 'question', true);
  // 初手は観測コストの低い・情報量の大きいアクション
  assert.ok(commands[0].eig > 0);

  if (last().type === 'capture') {
    const actionId = last().action.id;
    await engine.submitCapture(fakePacket(actionId));
    assert.equal(last().type, 'question');
    assert.equal(last().cause, 'vlm_unavailable');
    assert.equal(last().action.id, actionId, '同じアクションを質問として出し直す');
    assert.equal(last().packet.id, `pkt-${actionId}`);
    assert.ok(engine.answer(actionId, 0, last().packet.id));
    assert.equal(engine.turn, 1);
    assert.ok(['capture', 'question', 'finished'].includes(last().type));
    assert.notEqual(last().action?.id, actionId, '同じアクションは繰り返さない');
  }
});

test('模擬ユーザー: 典型形質で答えると最大 4 ターン以内にその種が最有力になる', async () => {
  const targets = ['taraxacum_platycarpum', 'houttuynia_cordata', 'stellaria_media', 'commelina_communis', 'artemisia_indica'];
  for (const sid of targets) {
    const { engine, last } = createEngine();
    engine.start({ month: 5 });
    const result = await runSimulatedUser(engine, last, sid);
    assert.ok(result.turns <= 4, `${sid}: ${result.turns} ターン`);
    assert.equal(model.speciesIds[result.candidates[0].index], sid, `${sid}: 最有力が ${result.candidates[0].id}`);
    assert.ok(['confident', 'max_turns', 'no_actions'].includes(result.reason));
    if (result.confident) assert.ok(result.candidates[0].probability >= 0.85);
  }
});

test('全 30 種で模擬ユーザーを走らせ、正解が上位 3 位以内に入る割合を確認', async () => {
  let top1 = 0;
  let top3 = 0;
  for (const sid of model.speciesIds) {
    const { engine, last } = createEngine();
    engine.start({ month: 5 });
    const result = await runSimulatedUser(engine, last, sid);
    const ranks = result.candidates.map((c) => c.id);
    if (ranks[0] === sid) top1 += 1;
    if (ranks.slice(0, 3).includes(sid)) top3 += 1;
  }
  // 4 ターン制限のため全種を確定はできないが、典型形質なら大半は上位に来るはず
  assert.ok(top3 >= 27, `top-3 正解 ${top3}/30`);
  assert.ok(top1 >= 20, `top-1 正解 ${top1}/30`);
});

test('最大ターンに達して確信度が閾値未満なら、断定せず max_turns で終了', async () => {
  // 閾値を極端に高くし、利得の下限を 0 にして「観測を続けられる」状況で 4 ターン目に止まることを確認
  const { engine, last } = createEngine({ threshold: 0.999, minGain: 0 });
  engine.start({ month: 4 });
  for (let i = 0; i < 20 && last().type !== 'finished'; i += 1) {
    const cmd = last();
    if (cmd.type === 'capture') await engine.submitCapture(fakePacket(cmd.action.id));
    else if (cmd.type === 'question') engine.answer(cmd.action.id, 0);
  }
  const { result } = last();
  assert.equal(result.reason, 'max_turns');
  assert.equal(result.turns, 4);
  assert.equal(result.confident, false);
  assert.ok(result.candidates.length >= 3, '上位候補を併記できる');
});

test('残りの観測の期待情報利得が minGain 以下なら no_actions で終了（断定しない）', () => {
  const { engine, last } = createEngine({ minGain: 100 });
  engine.start({ month: 4 });
  assert.equal(last().type, 'finished');
  assert.equal(last().result.reason, 'no_actions');
  assert.equal(last().result.turns, 0);
  assert.equal(last().result.confident, false);
});

test('全アクションを部位スキップで除外すると no_actions で終了', () => {
  const { engine, last } = createEngine();
  engine.start({ month: 4 });
  for (const part of ['flower', 'leaf', 'stem', 'whole', 'odor']) {
    if (last().type !== 'finished') engine.skipPart(part);
  }
  assert.equal(last().type, 'finished');
  assert.equal(last().result.reason, 'no_actions');
  assert.equal(last().result.skippedParts.length, 5);
});

test('部位スキップ: flower を除外すると以後 flower のアクションは出ない（ターン消費なし）', async () => {
  const { engine, commands, last } = createEngine();
  engine.start({ month: 4 });
  engine.skipPart('flower');
  assert.equal(engine.turn, 0);
  const startIndex = commands.length;
  for (let i = 0; i < 20 && last().type !== 'finished'; i += 1) {
    const cmd = last();
    if (cmd.type === 'capture') await engine.submitCapture(fakePacket(cmd.action.id));
    else if (cmd.type === 'question') engine.answer(cmd.action.id, typicalOutcome('artemisia_indica', cmd.action.id));
  }
  const asked = commands.slice(startIndex).filter((c) => c.action).map((c) => c.action.part);
  assert.ok(!asked.includes('flower'), `flower が出た: ${asked}`);
  assert.deepEqual(last().result.skippedParts, ['flower']);
});

test('「わからない」: 現在のアクションだけ除外し、ターンは消費しない', () => {
  const { engine, last } = createEngine();
  engine.start({ month: 4 });
  const first = last().action.id;
  engine.skipAction(first);
  assert.equal(engine.turn, 0);
  assert.notEqual(last().action.id, first);
});

test('模擬 VLM: ソフトエビデンスで更新し、信頼度でなまらせる', async () => {
  const calls = [];
  const vlm = {
    isAvailable: () => true,
    analyze: async ({ actionId, outcomes }) => {
      calls.push(actionId);
      const p = outcomes.map((_, i) => (i === 0 ? 0.9 : 0.1 / (outcomes.length - 1)));
      return { probabilities: p, reason: 'テスト' };
    },
  };
  const { engine, commands, last } = createEngine({ vlm, vlmReliability: 0.8 });
  engine.start({ month: 4 });
  while (last().type === 'question') engine.answer(last().action.id, 0); // manual アクションが先に来た場合
  const actionId = last().action.id;
  await engine.submitCapture(fakePacket(actionId));
  assert.deepEqual(calls, [actionId]);
  const evidence = commands.find((c) => c.type === 'evidence' && c.source === 'vlm');
  assert.ok(evidence, 'evidence コマンドが出る');
  assert.ok(evidence.evidence[0] < 0.9 && evidence.evidence[0] > 0.5, 'reliability 0.8 で 0.9 → 0.74 程度');
  assert.ok(Math.abs(evidence.evidence.reduce((a, b) => a + b, 0) - 1) < 1e-9);
  assert.equal(engine.observations.at(-1).source, 'vlm');
  assert.equal(engine.observations.at(-1).reason, 'テスト');
  assert.ok(commands.some((c) => c.type === 'analyzing'));
});

test('模擬 VLM エラー: 同じアクションを手動回答の質問として出す', async () => {
  const vlm = { isAvailable: () => true, analyze: async () => { throw new Error('サーバーエラー (502)'); } };
  const { engine, last } = createEngine({ vlm });
  engine.start({ month: 4 });
  while (last().type === 'question') engine.answer(last().action.id, 0);
  const actionId = last().action.id;
  await engine.submitCapture(fakePacket(actionId));
  assert.equal(last().type, 'question');
  assert.equal(last().cause, 'vlm_error');
  assert.match(last().message, /502/);
  assert.equal(engine.turn, 0, 'エラー時は更新しない');
});

test('オフライン（isAvailable=false）では VLM を呼ばない', async () => {
  let called = false;
  const vlm = { isAvailable: () => false, analyze: async () => { called = true; return {}; } };
  const { engine, last } = createEngine({ vlm });
  engine.start({ month: 4 });
  while (last().type === 'question') engine.answer(last().action.id, 0);
  await engine.submitCapture(fakePacket(last().action.id));
  assert.equal(called, false);
  assert.equal(last().cause, 'vlm_unavailable');
});

test('不正な操作は無視される（別アクションへの回答・範囲外 index・解析中の回答・古い撮影）', async () => {
  let release;
  const vlm = {
    isAvailable: () => true,
    analyze: () => new Promise((resolve) => { release = resolve; }),
  };
  const { engine, last } = createEngine({ vlm });
  engine.start({ month: 4 });
  while (last().type === 'question') engine.answer(last().action.id, 0);
  const current = last().action;
  const other = [...model.actions.keys()].find((id) => id !== current.id);
  assert.equal(engine.answer(other, 0), false, '別アクションへの回答');
  assert.equal(engine.answer(current.id, 99), false, '範囲外 index');
  await engine.submitCapture(fakePacket(other));
  assert.equal(engine.turn, 0, '別アクションの撮影は無視');

  const pending = engine.submitCapture(fakePacket(current.id));
  assert.equal(engine.pending.stage, 'analyzing');
  assert.equal(engine.answer(current.id, 0), false, '解析中は回答不可');

  // 解析中に再スタート → 古い VLM 結果は破棄される
  engine.start({ month: 4 });
  release({ probabilities: current.outcomes.map(() => 1 / current.outcomes.length), reason: '' });
  await pending;
  assert.equal(engine.turn, 0, '古いセッションの結果で更新しない');
});

test('finishNow: 途中終了すると user_stopped で結果を返す', () => {
  const { engine, last } = createEngine();
  engine.start({ month: 4 });
  engine.finishNow();
  assert.equal(last().type, 'finished');
  assert.equal(last().result.reason, 'user_stopped');
  assert.equal(last().result.candidates.length, 5);
});
