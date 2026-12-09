/*
 * 対話型同定エンジン（DOM 非依存。tests/ から Node.js でも動かせる）
 *
 *  ┌──────── start(context) ────────┐
 *  │ 事前分布 P(S|E0)（開花期・緯度） │
 *  └───────────────┬────────────────┘
 *                  ▼
 *   EIG − λ·Cost 最大のアクションを選択 ──▶ guidance: capture / question
 *                  ▲                              │
 *                  │       submitCapture(packet) ─┤─▶ VLM（Soft Evidence）→ bayesUpdate
 *                  │       answer(outcome)  ──────┤─▶ 手動回答（one-hot）  → bayesUpdate
 *                  │       skipPart / skipAction ─┘─▶ 候補アクションから除外
 *                  └──────── 終了判定（確信度 ≥ 0.85 / 最大 4 ターン / 候補なし）──▶ finished
 *
 * VLM が未設定・オフライン・エラーのときは、同じアクションを「質問（手動回答）」として出し直す。
 */

import {
  bayesUpdate,
  computePrior,
  finishReason,
  selectNextAction,
  temperEvidence,
  topCandidates,
} from './inference.js';

export class IdentificationEngine {
  #model;
  #vlm;
  #opts;
  #listeners = new Set();
  #generation = 0;
  #prior = [];
  #posterior = [];
  #done = new Set();       // 観測済みアクション
  #excluded = new Set();   // スキップで除外したアクション
  #skippedParts = new Set();
  #observations = [];      // { actionId, evidence, source, reason, packetId }
  #pending = null;         // { actionId, stage: 'capture' | 'analyzing' | 'question' }
  #finished = false;

  /**
   * @param {object} p
   * @param {object} p.model  inference.buildModel() の戻り値
   * @param {object|null} p.vlm  { isAvailable(): boolean, analyze({ actionId, outcomes, blob }): Promise<{ probabilities, reason }> }
   */
  constructor({ model, vlm = null, maxTurns = 4, threshold = 0.85, lambda = 0.3, vlmReliability = 0.8, minGain = 0.02 }) {
    this.#model = model;
    this.#vlm = vlm;
    this.#opts = { maxTurns, threshold, lambda, vlmReliability, minGain };
  }

  onGuidance(listener) {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #emit(command) {
    for (const listener of this.#listeners) {
      try { listener(command); } catch (err) { console.error(err); }
    }
  }

  get posterior() { return [...this.#posterior]; }
  get turn() { return this.#observations.length; }
  get pending() { return this.#pending ? { ...this.#pending } : null; }
  get observations() { return this.#observations.map((o) => ({ ...o, evidence: [...o.evidence] })); }

  /** 新しいスキャンを開始。context.month / context.latitude は端末内でのみ使う */
  start(context = {}) {
    this.#generation += 1;
    this.#prior = computePrior(this.#model, context);
    this.#posterior = [...this.#prior];
    this.#done.clear();
    this.#excluded.clear();
    this.#skippedParts.clear();
    this.#observations = [];
    this.#pending = null;
    this.#finished = false;
    this.#next();
  }

  /** 撮影したキーフレームを投入（packet.actionId が現在のアクションであること） */
  async submitCapture(packet) {
    const pending = this.#pending;
    if (this.#finished || !pending || pending.actionId !== packet.actionId || pending.stage !== 'capture') return;
    const action = this.#model.actions.get(packet.actionId);
    const generation = this.#generation;

    if (!this.#vlm || !this.#vlm.isAvailable()) {
      this.#ask(action, 'vlm_unavailable', 'AI 判定が使えないため（未設定またはオフライン）、写真を見ながら手動で回答してください。', packet);
      return;
    }

    this.#pending = { actionId: action.id, stage: 'analyzing' };
    this.#emit({ type: 'analyzing', action });
    try {
      const { probabilities, reason } = await this.#vlm.analyze({ actionId: action.id, outcomes: action.outcomes, blob: packet.blob });
      if (generation !== this.#generation || this.#finished) return;
      const evidence = temperEvidence(probabilities, this.#opts.vlmReliability);
      this.#emit({ type: 'evidence', action, evidence, source: 'vlm', reason });
      this.#apply(action.id, evidence, 'vlm', reason, packet.id);
    } catch (err) {
      if (generation !== this.#generation || this.#finished) return;
      this.#ask(action, 'vlm_error', `AI 判定に失敗しました（${String(err?.message || err).slice(0, 80)}）。手動で回答してください。`, packet);
    }
  }

  /** 手動回答（one-hot の確定的な証拠） */
  answer(actionId, outcomeIndex, packetId = null) {
    const pending = this.#pending;
    if (this.#finished || !pending || pending.actionId !== actionId || pending.stage === 'analyzing') return false;
    const action = this.#model.actions.get(actionId);
    if (!Number.isInteger(outcomeIndex) || outcomeIndex < 0 || outcomeIndex >= action.outcomes.length) return false;
    const evidence = action.outcomes.map((_, i) => (i === outcomeIndex ? 1 : 0));
    this.#emit({ type: 'evidence', action, evidence, source: 'manual', reason: null });
    this.#apply(actionId, evidence, 'manual', null, packetId);
    return true;
  }

  /** 「この部位は見えない」：同じ part の未実施アクションをすべて除外（ターンは消費しない） */
  skipPart(part) {
    if (this.#finished || this.#pending?.stage === 'analyzing') return;
    this.#skippedParts.add(part);
    for (const [id, action] of this.#model.actions) {
      if (action.part === part && !this.#done.has(id)) this.#excluded.add(id);
    }
    this.#pending = null;
    this.#next();
  }

  /** 「わからない」：現在のアクションだけを除外 */
  skipAction(actionId) {
    if (this.#finished || this.#pending?.actionId !== actionId || this.#pending.stage === 'analyzing') return;
    this.#excluded.add(actionId);
    this.#pending = null;
    this.#next();
  }

  /** ユーザーが途中で終了 */
  finishNow() {
    if (!this.#finished) this.#finish('user_stopped');
  }

  // ---------------------------------------------------------------------------

  #remainingActions() {
    return [...this.#model.actions.keys()].filter((id) => !this.#done.has(id) && !this.#excluded.has(id));
  }

  #apply(actionId, evidence, source, reason, packetId) {
    this.#posterior = bayesUpdate(this.#posterior, this.#model.likelihood.get(actionId), evidence);
    this.#done.add(actionId);
    this.#observations.push({ actionId, evidence: [...evidence], source, reason: reason ?? null, packetId: packetId ?? null });
    this.#pending = null;
    this.#next();
  }

  #next() {
    const selection = selectNextAction(this.#posterior, this.#model, {
      candidates: this.#remainingActions(),
      lambda: this.#opts.lambda,
      minGain: this.#opts.minGain,
    });
    const reason = finishReason({
      posterior: this.#posterior,
      turn: this.turn,
      maxTurns: this.#opts.maxTurns,
      threshold: this.#opts.threshold,
      hasNextAction: !!selection,
    });
    if (reason) {
      this.#finish(reason);
      return;
    }
    const action = this.#model.actions.get(selection.actionId);
    const common = {
      action,
      turn: this.turn + 1,
      maxTurns: this.#opts.maxTurns,
      eig: selection.eig,
      top: topCandidates(this.#posterior, this.#model, 3),
    };
    if (action.capture_mode === 'manual') {
      this.#pending = { actionId: action.id, stage: 'question' };
      this.#emit({ type: 'question', ...common, cause: 'manual_only', message: null, packet: null });
    } else {
      this.#pending = { actionId: action.id, stage: 'capture' };
      this.#emit({ type: 'capture', ...common });
    }
  }

  #ask(action, cause, message, packet) {
    this.#pending = { actionId: action.id, stage: 'question' };
    this.#emit({
      type: 'question',
      action,
      turn: this.turn + 1,
      maxTurns: this.#opts.maxTurns,
      eig: null,
      top: topCandidates(this.#posterior, this.#model, 3),
      cause,
      message,
      packet: packet ?? null,
    });
  }

  #finish(reason) {
    this.#finished = true;
    this.#pending = null;
    const top = topCandidates(this.#posterior, this.#model, 5);
    this.#emit({
      type: 'finished',
      result: {
        reason,                                   // confident | max_turns | no_actions | user_stopped
        confident: top[0].probability >= this.#opts.threshold,
        threshold: this.#opts.threshold,
        turns: this.turn,
        candidates: top,
        posterior: [...this.#posterior],
        prior: [...this.#prior],
        observations: this.observations,
        skippedParts: [...this.#skippedParts],
      },
    });
  }
}
