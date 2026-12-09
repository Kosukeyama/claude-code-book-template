/*
 * ベイズ推論・期待情報利得（EIG）の純粋関数群。
 * DOM・ネットワークに依存しないため、ブラウザと Node.js（tests/）の両方から import できる。
 *
 * 記法:
 *   S      … 種（species）
 *   Y_a    … 観測アクション a の結果（outcome）
 *   L_a[s][y] = P(Y_a = y | S = s)   … species_traits.json の likelihoods
 *   p      … 現在の事後確率 P(S | E_t)
 */

const EPS = 1e-12;

/** 非負ベクトルを和 1 に正規化（全て 0 なら一様分布） */
export function normalize(values) {
  const clean = values.map((v) => (Number.isFinite(v) && v > 0 ? v : 0));
  const total = clean.reduce((a, b) => a + b, 0);
  if (total <= 0) return clean.map(() => 1 / clean.length);
  return clean.map((v) => v / total);
}

/** シャノンエントロピー（ビット） */
export function entropy(p) {
  let h = 0;
  for (const v of p) if (v > EPS) h -= v * Math.log2(v);
  return h;
}

/**
 * species_traits.json と reference_dataset.json から推論用モデルを組み立てる。
 * 形質データに存在しない種や、和が 1 でないベクトルがあれば例外にする（データ破損の早期検出）。
 */
export function buildModel(traits, dataset) {
  const speciesIds = traits.species_order;
  const datasetById = new Map((dataset?.species ?? []).map((s) => [s.id, s]));
  const actions = new Map();
  const likelihood = new Map(); // actionId -> number[][]（species × outcome）

  for (const action of traits.actions) {
    actions.set(action.id, action);
    const matrix = speciesIds.map((sid) => {
      const vec = traits.likelihoods?.[sid]?.[action.id];
      if (!Array.isArray(vec) || vec.length !== action.outcomes.length) {
        throw new Error(`likelihoods[${sid}][${action.id}] の長さが不正です`);
      }
      const sum = vec.reduce((a, b) => a + b, 0);
      if (vec.some((v) => !Number.isFinite(v) || v < 0) || Math.abs(sum - 1) > 1e-6) {
        throw new Error(`likelihoods[${sid}][${action.id}] が確率ベクトルではありません`);
      }
      return vec;
    });
    likelihood.set(action.id, matrix);
  }

  return {
    speciesIds,
    species: speciesIds.map((id) => datasetById.get(id) ?? { id, japanese_name: id, scientific_name: id, flowering_months: [] }),
    actions,
    likelihood,
  };
}

/**
 * 事前分布 P(S | E_0)。開花期（flowering_months）で重み付けする。
 * 花期外でも葉などで見つかるため 0 にはせず offSeasonWeight を掛ける。
 * latitude（任意・端末内でのみ使用）が北日本（≥ 40°）なら花期を 1 か月遅らせて評価する。
 */
export function computePrior(model, { month, latitude = null, offSeasonWeight = 0.3 } = {}) {
  const m = Number.isInteger(month) && month >= 1 && month <= 12 ? month : null;
  if (m == null) return normalize(model.speciesIds.map(() => 1));
  const shift = latitude != null && latitude >= 40 ? -1 : 0;   // 北日本は季節が遅れる
  const effectiveMonth = ((m - 1 + shift + 12) % 12) + 1;
  return normalize(model.species.map((sp) => {
    const months = sp.flowering_months ?? [];
    if (!months.length) return 1;
    return months.includes(effectiveMonth) ? 1 : offSeasonWeight;
  }));
}

/**
 * 観測の信頼度で尤度証拠をなまらせる：λ' = r·λ + (1 − r)/K
 * VLM の出力を過信しないため（r = 1 で元の値、r = 0 で無情報）。
 */
export function temperEvidence(evidence, reliability = 1) {
  const r = Math.min(1, Math.max(0, reliability));
  const lam = normalize(evidence);
  return lam.map((v) => r * v + (1 - r) / lam.length);
}

/**
 * ベイズ更新（ソフトエビデンス＝尤度証拠 / virtual evidence 方式）
 *   P(S | E_t, e) ∝ P(S | E_t) · Σ_y P(Y_a = y | S) · λ_y
 * evidence が one-hot（手動回答）なら通常のベイズ更新と一致する。
 */
export function bayesUpdate(prior, likelihoodMatrix, evidence) {
  if (!Array.isArray(evidence) || evidence.length !== likelihoodMatrix[0].length) {
    throw new Error('evidence の長さが outcomes と一致しません');
  }
  const lam = normalize(evidence);
  const posterior = prior.map((ps, s) => {
    let support = 0;
    const row = likelihoodMatrix[s];
    for (let y = 0; y < row.length; y += 1) support += row[y] * lam[y];
    return ps * support;
  });
  return normalize(posterior);
}

/** 予測分布 P(Y_a = y | E_t) = Σ_s p(s) L[s][y] */
export function predictiveDistribution(posterior, likelihoodMatrix) {
  const K = likelihoodMatrix[0].length;
  const py = new Array(K).fill(0);
  posterior.forEach((ps, s) => {
    const row = likelihoodMatrix[s];
    for (let y = 0; y < K; y += 1) py[y] += ps * row[y];
  });
  return py;
}

/**
 * 期待情報利得（相互情報量） I(S; Y_a | E_t) = H(Y_a) − Σ_s p(s) H(Y_a | S = s)
 * （= H(S) − E_y[H(S | y)] と同値。こちらの形の方が計算が安定）
 */
export function expectedInformationGain(posterior, likelihoodMatrix) {
  const hy = entropy(predictiveDistribution(posterior, likelihoodMatrix));
  let hyGivenS = 0;
  posterior.forEach((ps, s) => {
    if (ps > EPS) hyGivenS += ps * entropy(likelihoodMatrix[s]);
  });
  return Math.max(0, hy - hyGivenS);
}

/**
 * 次の観測アクションを選ぶ：argmax_a  I(S; Y_a | E_t) − λ·Cost(a)
 * @returns {{ actionId, eig, score, ranking }|null}  候補がない・利得が minGain 以下なら null
 */
export function selectNextAction(posterior, model, { candidates, lambda = 0.3, minGain = 0.02 } = {}) {
  const ranking = [];
  for (const actionId of candidates) {
    const action = model.actions.get(actionId);
    const matrix = model.likelihood.get(actionId);
    if (!action || !matrix) continue;
    const eig = expectedInformationGain(posterior, matrix);
    ranking.push({ actionId, eig, score: eig - lambda * (action.cost ?? 0) });
  }
  ranking.sort((a, b) => b.score - a.score);
  const best = ranking[0];
  if (!best || best.eig <= minGain) return null;
  return { ...best, ranking };
}

/** 上位候補（確率降順） */
export function topCandidates(posterior, model, k = 5) {
  return posterior
    .map((probability, index) => ({ index, id: model.speciesIds[index], probability }))
    .sort((a, b) => b.probability - a.probability)
    .slice(0, k);
}

/**
 * 終了判定
 * @returns {null | 'confident' | 'max_turns' | 'no_actions'}
 */
export function finishReason({ posterior, turn, maxTurns = 4, threshold = 0.85, hasNextAction = true }) {
  if (Math.max(...posterior) >= threshold) return 'confident';
  if (turn >= maxTurns) return 'max_turns';
  if (!hasNextAction) return 'no_actions';
  return null;
}

/**
 * 候補種の典型形質と観測結果の照合。
 *   agreement = Σ_y obs(y)·L[s][y] / max_y L[s][y]   （1 に近いほど典型的）
 */
export function compareObservations(model, speciesIndex, observations) {
  return observations.map((obs) => {
    const action = model.actions.get(obs.actionId);
    const row = model.likelihood.get(obs.actionId)[speciesIndex];
    const lam = normalize(obs.evidence);
    const maxL = Math.max(...row);
    const agreement = lam.reduce((sum, v, y) => sum + v * row[y], 0) / maxL;
    const observedIndex = lam.indexOf(Math.max(...lam));
    const typicalIndex = row.indexOf(maxL);
    let verdict = 'mismatch';
    if (agreement >= 0.7) verdict = 'match';
    else if (agreement >= 0.35) verdict = 'partial';
    return {
      actionId: obs.actionId,
      label: action.label,
      observed: action.outcomes[observedIndex].label,
      observedConfidence: lam[observedIndex],
      typical: action.outcomes[typicalIndex].label,
      agreement,
      verdict,
      source: obs.source,
    };
  });
}
