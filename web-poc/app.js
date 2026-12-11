/*
 * Plant Scanner PoC (Web / iOS Safari) — UI コントローラ
 *
 * モジュール構成:
 *   config.js      … 公開設定（VLM エンドポイント・推論パラメータ）。秘密情報は置かない
 *   inference.js   … ベイズ更新・期待情報利得（純粋関数）
 *   engine.js      … 対話型同定エンジン（EIG でアクション選択 → 撮影 / 質問 → 更新 → 終了判定）
 *   vlm-client.js  … Cloudflare Workers VLM プロキシのクライアント（応答のスキーマ検証付き）
 *   sensors.js     … カメラ・姿勢センサー・ピント評価
 *   app.js         … 画面・状態管理・撮影判定（このファイル）
 *
 * セキュリティ方針:
 *   - DOM 出力は textContent と createElement のみ（innerHTML 不使用）
 *   - 外部 URL（参照写真・出典リンク）は許可ホストの https URL だけを使う（CSP でも二重に制限）
 *   - 撮影画像はメモリ上の Blob のみ。VLM 未設定時は一切送信しない
 *   - 位置情報（任意）は緯度のみを端末内の事前確率補正に使い、保存・送信しない
 */

import { buildModel, compareObservations } from './inference.js';
import { IdentificationEngine } from './engine.js';
import { VlmClient } from './vlm-client.js';
import { APP_CONFIG } from './config.js';
import { SharpnessAnalyzer, OrientationTracker, CameraController } from './sensors.js';

// =====================================================================
// 設定
// =====================================================================

const CONFIG = Object.freeze({
  analysisSize: 240,          // 解析用キャンバスの一辺(px)
  roiRatio: 0.6,              // 映像短辺に対する中央 ROI の割合（レティクルと一致）
  analysisIntervalMs: 120,    // 解析間隔 ≒ 8fps
  emaAlpha: 0.4,              // シャープネススコアの平滑化係数
  defaultSharpnessK: 150,     // score = 1 - exp(-variance / k)
  autoTriggerRawRatio: 0.9,   // 撮影瞬間の生スコアも閾値×0.9 以上であること
  holdMs: 500,                // 条件を満たし続ける時間
  jpegQuality: 0.9,
});

/** 撮影モードごとのピント閾値 */
const CAPTURE_THRESHOLDS = Object.freeze({ overview: 0.5, underside: 0.45, macro: 0.6 });

const PART_SKIP_LABELS = Object.freeze({
  flower: '花が見えない・咲いていない',
  leaf: '葉が見えない',
  stem: '茎が見えない',
  whole: '全体が映せない',
  odor: '匂いは確認しない',
});

/** 参照写真として表示してよい画像ホスト（CSP img-src と同じ） */
const ALLOWED_IMAGE_HOSTS = new Set([
  'inaturalist-open-data.s3.amazonaws.com',
  'static.inaturalist.org',
  'upload.wikimedia.org',
]);
/** 出典・ライセンスとしてリンクしてよいホスト */
const ALLOWED_LINK_HOSTS = new Set([
  'www.inaturalist.org',
  'inaturalist.org',
  'commons.wikimedia.org',
  'creativecommons.org',
  'www.gbif.org',
]);

const SOURCE_LABELS = Object.freeze({ vlm: 'AI 判定', manual: '手動回答' });
const FINISH_REASON_LABELS = Object.freeze({
  confident: '確信度が閾値に達しました',
  max_turns: '最大観測回数に達しました',
  no_actions: 'これ以上有効な観測がありません',
  user_stopped: '途中で終了しました',
});

// =====================================================================
// ユーティリティ
// =====================================================================

const $ = (id) => document.getElementById(id);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const newId = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`);
const pct = (p) => `${(p * 100).toFixed(p >= 0.995 || p < 0.1 ? 1 : 0)}%`;

/** 安全な要素生成（テキストは textContent でのみ設定） */
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = String(text);
  return node;
}

/** 許可ホストの https URL のみ返す（javascript: などを排除） */
function safeUrl(value, allowedHosts) {
  try {
    const url = new URL(String(value));
    return url.protocol === 'https:' && allowedHosts.has(url.hostname) ? url.href : null;
  } catch {
    return null;
  }
}

function externalLink(text, href) {
  const url = safeUrl(href, ALLOWED_LINK_HOSTS);
  if (!url) return el('span', null, text);
  const a = el('a', null, text);
  a.href = url;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  return a;
}

// =====================================================================
// 画面要素・状態
// =====================================================================

const ui = {
  startScreen: $('start-screen'),
  startBtn: $('start-btn'),
  startError: $('start-error'),
  dataStatus: $('data-status'),
  modeStatus: $('mode-status'),
  geoToggle: $('geo-toggle'),
  scannerScreen: $('scanner-screen'),
  video: $('video'),
  reticle: $('reticle'),
  reticleProgress: $('reticle-progress'),
  analyzing: $('analyzing'),
  analyzingText: $('analyzing-text'),
  flash: $('flash'),
  stepDots: $('step-dots'),
  confidence: $('confidence'),
  debugBtn: $('debug-btn'),
  lensBtn: $('lens-btn'),
  angleBand: $('angle-band'),
  angleMarker: $('angle-marker'),
  angleValue: $('angle-value'),
  stepTitle: $('step-title'),
  stepInstruction: $('step-instruction'),
  hint: $('hint'),
  chipSharp: $('chip-sharp'),
  chipAngle: $('chip-angle'),
  gaugeFill: $('gauge-fill'),
  gaugeThreshold: $('gauge-threshold'),
  gaugeValue: $('gauge-value'),
  skipPartBtn: $('skip-part-btn'),
  answerBtn: $('answer-btn'),
  finishBtn: $('finish-btn'),
  debugPanel: $('debug-panel'),
  debugText: $('debug-text'),
  kSlider: $('k-slider'),
  kValue: $('k-value'),
  thSlider: $('th-slider'),
  thValue: $('th-value'),
  thReset: $('th-reset'),
  shutterBtn: $('shutter-btn'),
  toast: $('toast'),
  questionSheet: $('question-sheet'),
  qTitle: $('q-title'),
  qMessage: $('q-message'),
  qImage: $('q-image'),
  qOptions: $('q-options'),
  qUnknown: $('q-unknown'),
  qSkipPart: $('q-skip-part'),
  resumeBox: $('resume-box'),
  resumeMessage: $('resume-message'),
  resumeBtn: $('resume-btn'),
  resultScreen: $('result-screen'),
  resultSummary: $('result-summary'),
  toxicBanner: $('toxic-banner'),
  candidateList: $('candidate-list'),
  keyframeList: $('keyframe-list'),
  observationList: $('observation-list'),
  restartBtn: $('restart-btn'),
};

const camera = new CameraController(ui.video);
const analyzer = new SharpnessAnalyzer(CONFIG.analysisSize, CONFIG.roiRatio);
const orientation = new OrientationTracker();
const vlm = new VlmClient({ endpoint: APP_CONFIG.vlmEndpoint, clientToken: APP_CONFIG.appClientToken });

let model = null;
let engine = null;

const state = {
  phase: 'start',            // start | preparing | scanning | analyzing | question | finished
  action: null,              // 現在の観測アクション
  step: null,                // action から導出した撮影条件
  turn: 0,
  maxTurns: APP_CONFIG.maxTurns,
  top: [],
  armed: false,
  manualRequested: false,
  capturing: false,
  holdStart: null,
  smoothed: 0,
  metrics: null,
  sharpnessK: CONFIG.defaultSharpnessK,
  thresholdOverride: null,
  keyframes: [],             // { packet, url, actionLabel }
  question: null,            // 表示中の質問コマンド
  context: { month: null, latitude: null },
  loopTimer: null,
  toastTimer: null,
  fps: 0,
  lastTickAt: 0,
  audio: null,
  wakeLock: null,
};

const currentThreshold = () => state.thresholdOverride ?? state.step?.threshold ?? 0.5;

function showScreen(name) {
  ui.startScreen.hidden = name !== 'start';
  ui.scannerScreen.hidden = name !== 'scanner';
  ui.resultScreen.hidden = name !== 'result';
}

// =====================================================================
// データ読み込み
// =====================================================================

async function loadModel() {
  const fetchJson = async (path) => {
    const res = await fetch(path, { cache: 'no-cache', credentials: 'same-origin' });
    if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
    return res.json();
  };
  const [traits, dataset] = await Promise.all([fetchJson('species_traits.json'), fetchJson('reference_dataset.json')]);
  return buildModel(traits, dataset);
}

async function init() {
  ui.modeStatus.textContent = vlm.isConfigured
    ? 'AI 判定: 有効（撮影画像を AI プロキシへ送信して形質を判定します）'
    : 'AI 判定: 未設定（手動回答モード。画像はどこにも送信されません）';
  try {
    model = await loadModel();
    engine = new IdentificationEngine({
      model,
      vlm,
      maxTurns: APP_CONFIG.maxTurns,
      threshold: APP_CONFIG.confidenceThreshold,
      lambda: APP_CONFIG.costLambda,
      vlmReliability: APP_CONFIG.vlmReliability,
    });
    engine.onGuidance(onGuidance);
    ui.dataStatus.textContent = `参照データ: ${model.speciesIds.length} 種・${model.actions.size} 形質を読み込みました`;
    ui.startBtn.disabled = false;
  } catch (err) {
    console.error(err);
    ui.dataStatus.textContent = '';
    showStartError(`参照データを読み込めませんでした（${err.message}）。ページを再読み込みしてください。`);
  }
}

// =====================================================================
// 起動（必ずタップから）
// =====================================================================

async function onStartTap() {
  // ① DeviceOrientation の許可は、ユーザー操作の中で「最初の await より前」に呼ぶ
  const orientationPromise = orientation.requestPermission();
  // ② 撮影音用の AudioContext もユーザー操作内で生成
  initAudio();

  ui.startBtn.disabled = true;
  ui.startError.hidden = true;

  if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
    showStartError('カメラを使うには HTTPS でページを開いてください（GitHub Pages の https:// URL など）。');
    ui.startBtn.disabled = false;
    return;
  }

  await orientationPromise;
  orientation.start();

  state.context = { month: new Date().getMonth() + 1, latitude: ui.geoToggle.checked ? await getLatitude() : null };

  try {
    await camera.start();
  } catch (err) {
    showStartError(describeCameraError(err));
    ui.startBtn.disabled = false;
    return;
  }
  beginSession();
}

/** 任意：緯度だけを取得（端末内で事前確率の季節補正にのみ使用。保存・送信しない） */
function getLatitude() {
  if (!navigator.geolocation) return Promise.resolve(null);
  return new Promise((resolve) => {
    navigator.geolocation.getCurrentPosition(
      (pos) => resolve(Math.round(pos.coords.latitude * 10) / 10),
      () => resolve(null),
      { enableHighAccuracy: false, timeout: 8000, maximumAge: 600000 },
    );
  });
}

function beginSession() {
  showScreen('scanner');
  state.phase = 'preparing';
  layoutReticle();
  updateLensButton();
  requestWakeLock();
  startLoop();
  engine.start(state.context);
}

function describeCameraError(err) {
  switch (err?.name) {
    case 'NotAllowedError':
      return 'カメラへのアクセスが拒否されました。\n設定アプリ → Safari → カメラ を「確認」または「許可」にして、ページを再読み込みしてください。';
    case 'NotFoundError':
    case 'OverconstrainedError':
      return '利用できるカメラが見つかりませんでした。';
    case 'NotReadableError':
      return 'カメラが他のアプリで使用中の可能性があります。';
    default:
      return `カメラを起動できませんでした（${err?.name || 'Error'}）。`;
  }
}

function showStartError(message) {
  ui.startError.textContent = message;
  ui.startError.hidden = false;
}

// =====================================================================
// エンジンからの誘導コマンド
// =====================================================================

function stepFromAction(action) {
  return {
    title: action.label,
    instruction: action.instruction,
    elevationRange: action.target_pitch_deg,
    threshold: CAPTURE_THRESHOLDS[action.capture_mode] ?? 0.5,
    holdMs: CONFIG.holdMs,
    preferMacroCamera: action.capture_mode === 'macro',
  };
}

async function onGuidance(command) {
  switch (command.type) {
    case 'capture': {
      hideQuestion();
      state.action = command.action;
      state.step = stepFromAction(command.action);
      state.turn = command.turn;
      state.maxTurns = command.maxTurns;
      state.top = command.top;
      state.holdStart = null;
      state.armed = false;
      syncThresholdSlider();
      renderStepInfo();
      await applyPreferredCamera(state.step);
      // カメラ切替中に別のコマンドが来ていないか確認
      if (state.action !== command.action || state.phase === 'finished') return;
      state.armed = true;
      state.manualRequested = false;
      state.phase = 'scanning';
      renderStepInfo();
      break;
    }
    case 'question':
      state.action = command.action;
      state.turn = command.turn;
      state.top = command.top;
      state.armed = false;
      state.phase = 'question';
      if (command.action.capture_mode === 'manual') state.step = null;
      renderStepInfo();
      showQuestion(command);
      break;
    case 'analyzing':
      state.phase = 'analyzing';
      ui.analyzingText.textContent = 'AI が形質を判定しています…';
      renderStepInfo();
      break;
    case 'evidence':
      showEvidenceToast(command);
      break;
    case 'finished':
      finishSession(command.result);
      break;
    default:
      break;
  }
}

function showEvidenceToast({ action, evidence, source, reason }) {
  const best = evidence.indexOf(Math.max(...evidence));
  const text = source === 'vlm'
    ? `AI 判定「${action.label}」: ${action.outcomes[best].label}（${pct(evidence[best])}）${reason ? `\n${reason}` : ''}`
    : `回答「${action.label}」: ${action.outcomes[best].label}`;
  ui.toast.textContent = text;
  ui.toast.hidden = false;
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => { ui.toast.hidden = true; }, source === 'vlm' ? 4500 : 2000);
}

/** 撮影モードの希望カメラへ切替（失敗・非対応なら現在のカメラのまま） */
async function applyPreferredCamera(step) {
  try {
    const macro = camera.findMacroCamera();
    if (step.preferMacroCamera) {
      if (macro && macro.deviceId !== camera.deviceId) await camera.start(macro.deviceId);
    } else if (macro && camera.deviceId === macro.deviceId) {
      const def = camera.findDefaultCamera();
      await camera.start(def ? def.deviceId : null);
    }
  } catch (err) {
    console.warn('カメラ切替に失敗', err);
    if (!camera.isActive) {
      try { await camera.start(); } catch { showResume('カメラを再開できませんでした。'); }
    }
  }
  layoutReticle();
  updateLensButton();
}

// =====================================================================
// 質問シート（手動回答フォールバック）
// =====================================================================

function showQuestion(command) {
  const { action, message, packet } = command;
  state.question = command;
  ui.qTitle.textContent = action.question;
  const instruction = action.capture_mode === 'manual' ? action.instruction : null;
  const msg = [message, instruction].filter(Boolean).join('\n');
  ui.qMessage.textContent = msg;
  ui.qMessage.hidden = !msg;

  const kf = packet ? state.keyframes.find((k) => k.packet.id === packet.id) : null;
  if (kf) {
    ui.qImage.src = kf.url;
    ui.qImage.alt = action.label;
    ui.qImage.hidden = false;
  } else {
    ui.qImage.removeAttribute('src');
    ui.qImage.hidden = true;
  }

  ui.qOptions.replaceChildren(...action.outcomes.map((outcome, index) => {
    const btn = el('button', 'option-btn', outcome.label);
    btn.type = 'button';
    btn.addEventListener('click', () => {
      hideQuestion();
      engine.answer(action.id, index, packet?.id ?? null);
    });
    return btn;
  }));
  ui.qSkipPart.textContent = PART_SKIP_LABELS[action.part] ?? 'この部位は確認できない';
  ui.questionSheet.hidden = false;
}

function hideQuestion() {
  ui.questionSheet.hidden = true;
  state.question = null;
}

/** 撮影せずに今のアクションへ手動で答える */
function openManualAnswer() {
  if (!state.action || state.phase !== 'scanning') return;
  state.armed = false;
  state.phase = 'question';
  renderStepInfo();
  showQuestion({ action: state.action, message: null, packet: null, cause: 'user' });
}

// =====================================================================
// 解析ループ（≒8fps に間引き）
// =====================================================================

function startLoop() {
  stopLoop();
  const tick = async () => {
    await analyzeFrame();
    if (state.phase !== 'finished' && state.phase !== 'start') {
      state.loopTimer = setTimeout(tick, CONFIG.analysisIntervalMs);
    }
  };
  state.loopTimer = setTimeout(tick, CONFIG.analysisIntervalMs);
}

function stopLoop() {
  clearTimeout(state.loopTimer);
  state.loopTimer = null;
}

async function analyzeFrame() {
  if (document.hidden || !camera.isActive || state.capturing) return;

  const now = performance.now();
  if (state.lastTickAt) state.fps = state.fps * 0.8 + (1000 / (now - state.lastTickAt)) * 0.2;
  state.lastTickAt = now;

  const variance = analyzer.measure(ui.video);
  if (variance == null) return;
  const raw = 1 - Math.exp(-variance / Math.max(1, state.sharpnessK));
  state.smoothed = state.smoothed * (1 - CONFIG.emaAlpha) + raw * CONFIG.emaAlpha;

  const step = state.step;
  const threshold = currentThreshold();
  const elevation = orientation.elevation;
  const angleSkipped = orientation.isUnavailable;

  const m = {
    variance,
    raw,
    sharpness: state.smoothed,
    elevation,
    isSharp: !!step && state.smoothed >= threshold,
    isAngleOK: false,
    angleSkipped,
    holdProgress: 0,
  };
  if (step) {
    if (!step.elevationRange || angleSkipped) m.isAngleOK = true;
    else m.isAngleOK = elevation != null && elevation >= step.elevationRange[0] && elevation <= step.elevationRange[1];
  }
  const allOK = m.isSharp && m.isAngleOK;

  // 自動撮影が無効なら保持タイマーは使わない（枠の色とヒントで「撮りどき」だけを知らせる）
  if (APP_CONFIG.autoCapture && state.armed && allOK) {
    if (state.holdStart == null) {
      state.holdStart = now;
      feedbackTick();
    }
    m.holdProgress = clamp((now - state.holdStart) / step.holdMs, 0, 1);
  } else {
    state.holdStart = null;
  }
  state.metrics = m;
  render();

  const autoTrigger = APP_CONFIG.autoCapture && m.holdProgress >= 1 && raw >= threshold * CONFIG.autoTriggerRawRatio;
  if (state.armed && (state.manualRequested || autoTrigger)) {
    await capture({ isManual: state.manualRequested && !autoTrigger, metrics: m });
  }
}

async function capture({ isManual, metrics }) {
  // 二重撮影防止：先に disarm
  state.armed = false;
  state.manualRequested = false;
  state.holdStart = null;
  state.capturing = true;
  const action = state.action;

  let blob = null;
  try {
    blob = await camera.captureJPEG(CONFIG.jpegQuality);
  } catch (err) {
    console.warn('キャプチャ失敗', err);
  }
  state.capturing = false;

  if (!blob) {
    state.armed = true;
    return;
  }

  const packet = Object.freeze({
    id: newId(),
    actionId: action.id,
    blob,
    width: ui.video.videoWidth,
    height: ui.video.videoHeight,
    pitchDegrees: metrics.elevation,
    sharpness: metrics.sharpness,
    laplacianVariance: metrics.variance,
    cameraLabel: camera.label,
    isManual,
    timestamp: new Date(),
  });
  state.keyframes.push({ packet, url: URL.createObjectURL(blob), actionLabel: action.label });

  feedbackCapture();
  state.phase = 'analyzing';
  ui.analyzingText.textContent = '処理中…';
  renderStepInfo();
  engine.submitCapture(packet);  // 結果は onGuidance（question / evidence / capture / finished）で返る
}

// =====================================================================
// 描画（スキャン画面）
// =====================================================================

function renderStepInfo() {
  const done = engine?.turn ?? 0;
  ui.stepDots.replaceChildren(...Array.from({ length: state.maxTurns }, (_, i) => {
    const dot = el('span', 'step-dot');
    if (i < done) dot.classList.add('done');
    else if (i === done) dot.classList.add('current');
    return dot;
  }));

  const best = state.top[0];
  if (best && done > 0) {
    const sp = model.species[best.index];
    ui.confidence.textContent = `最有力 ${sp.japanese_name} ${pct(best.probability)}`;
    ui.confidence.hidden = false;
  } else {
    ui.confidence.hidden = true;
  }

  const action = state.action;
  if (action) {
    ui.stepTitle.textContent = `観測 ${state.turn}/${state.maxTurns}: ${action.label}`;
    ui.stepInstruction.textContent = action.capture_mode === 'manual' ? action.question : action.instruction;
    ui.skipPartBtn.textContent = PART_SKIP_LABELS[action.part] ?? 'この部位は見えない';
    ui.skipPartBtn.hidden = false;
    const range = state.step?.elevationRange;
    if (range) {
      const [lo, hi] = range;
      ui.angleBand.style.top = `${elevationToPercent(hi)}%`;
      ui.angleBand.style.height = `${elevationToPercent(lo) - elevationToPercent(hi)}%`;
      ui.angleBand.hidden = false;
    } else {
      ui.angleBand.hidden = true;
    }
  }
  const scanning = state.phase === 'scanning';
  ui.analyzing.hidden = state.phase !== 'analyzing';
  ui.shutterBtn.disabled = !scanning;
  ui.answerBtn.disabled = !scanning;
  ui.skipPartBtn.disabled = !(scanning || state.phase === 'question');
  ui.finishBtn.disabled = state.phase === 'analyzing' || !engine || engine.turn === 0;
}

function render() {
  const m = state.metrics;
  if (!m) return;
  const threshold = currentThreshold();
  const allOK = m.isSharp && m.isAngleOK;

  ui.reticle.classList.toggle('state-ok', allOK);
  ui.reticle.classList.toggle('state-partial', !allOK && (m.isSharp || m.isAngleOK));
  ui.reticle.classList.toggle('state-ng', !m.isSharp && !m.isAngleOK);
  ui.reticleProgress.style.strokeDashoffset = String(100 - m.holdProgress * 100);

  const ratio = clamp(m.sharpness / Math.max(threshold, 0.01), 0, 1);
  ui.gaugeFill.style.width = `${clamp(m.sharpness, 0, 1) * 100}%`;
  ui.gaugeFill.style.background = `hsl(${Math.round(120 * ratio)}, 85%, 50%)`;
  ui.gaugeThreshold.style.left = `${threshold * 100}%`;
  ui.gaugeValue.textContent = String(Math.round(m.sharpness * 100));

  if (m.elevation != null) {
    ui.angleMarker.hidden = false;
    ui.angleMarker.style.top = `${elevationToPercent(m.elevation)}%`;
    ui.angleMarker.classList.toggle('ok', m.isAngleOK && !m.angleSkipped);
    ui.angleValue.textContent = `${Math.round(m.elevation)}°`;
  } else {
    ui.angleMarker.hidden = true;
    ui.angleValue.textContent = '--';
  }

  ui.chipSharp.classList.toggle('ok', m.isSharp);
  ui.chipAngle.classList.toggle('ok', m.isAngleOK && !m.angleSkipped && !!state.step?.elevationRange);
  ui.chipAngle.classList.toggle('skipped', m.angleSkipped || !state.step?.elevationRange);
  ui.chipAngle.textContent = m.angleSkipped ? '角度（センサー無効）' : '角度';

  ui.hint.textContent = hintText(m);
  ui.hint.classList.toggle('ok', allOK || state.phase === 'analyzing');

  if (!ui.debugPanel.hidden) renderDebug(m);
}

function hintText(m) {
  const step = state.step;
  if (state.phase === 'analyzing') return '撮影OK！ 判定しています…';
  if (state.phase === 'question') return '画面の質問に答えてください';
  if (!step) return '';
  if (!m.isAngleOK && step.elevationRange) {
    if (m.elevation == null) return '姿勢センサーを取得中…';
    return m.elevation < step.elevationRange[0]
      ? 'カメラをもう少し上に向けてください ↑'
      : 'カメラをもう少し下に向けてください ↓';
  }
  if (!m.isSharp) return step.preferMacroCamera ? '近づいて、ピントが合うまで静止してください' : 'ピントが合うまで静止してください';
  return APP_CONFIG.autoCapture ? 'そのままキープ…' : '撮りどきです。シャッターを押してください';
}

function renderDebug(m) {
  const fmt = (v, d = 1) => (v == null ? '--' : Number(v).toFixed(d));
  const top = (state.top ?? []).map((c) => `${model.species[c.index].japanese_name} ${pct(c.probability)}`).join(' / ');
  ui.debugText.textContent = [
    `Laplacian分散 ${fmt(m.variance)}  生スコア ${fmt(m.raw, 2)}  平滑 ${fmt(m.sharpness, 2)}`,
    `仰角 ${fmt(m.elevation)}°  β ${fmt(orientation.beta)}  γ ${fmt(orientation.gamma)}  (${orientation.permission})`,
    `保持 ${Math.round(m.holdProgress * 100)}%  解析 ${fmt(state.fps)}fps  閾値 ${fmt(currentThreshold(), 2)}`,
    `カメラ ${camera.label || '-'}  ${ui.video.videoWidth}×${ui.video.videoHeight}`,
    `AI判定 ${vlm.isConfigured ? (vlm.isAvailable() ? '有効' : 'オフライン') : '未設定'}  上位: ${top || '-'}`,
  ].join('\n');
}

/** +90°(真上) → 0%, -90°(真下) → 100% */
function elevationToPercent(deg) {
  return ((90 - clamp(deg, -90, 90)) / 180) * 100;
}

/** レティクルを解析 ROI と同じ位置・サイズにする（object-fit: cover の倍率を考慮） */
function layoutReticle() {
  const vw = ui.video.videoWidth;
  const vh = ui.video.videoHeight;
  const W = ui.video.clientWidth;
  const H = ui.video.clientHeight;
  if (!vw || !vh || !W || !H) return;
  const scale = Math.max(W / vw, H / vh);
  const side = Math.min(vw, vh) * CONFIG.roiRatio * scale;
  document.documentElement.style.setProperty('--reticle-size', `${Math.round(side)}px`);
}

function updateLensButton() {
  ui.lensBtn.hidden = camera.backCameras.length < 2;
}

// =====================================================================
// 結果画面
// =====================================================================

function finishSession(result) {
  state.armed = false;
  state.phase = 'finished';
  hideQuestion();
  stopLoop();
  camera.stop();          // 結果画面ではカメラを止める
  releaseWakeLock();
  renderResults(result);
  showScreen('result');
  window.scrollTo(0, 0);
}

function renderResults(result) {
  const top = result.candidates[0];
  const topSpecies = model.species[top.index];

  // --- サマリー（断定 or 候補併記） ---
  const summary = [];
  if (result.confident) {
    summary.push(el('p', 'result-verdict', `推定: ${topSpecies.japanese_name}（${pct(top.probability)}）`));
  } else {
    summary.push(el('p', 'result-verdict uncertain', '1 種に断定できませんでした'));
    summary.push(el('p', 'result-note',
      `最大事後確率が閾値（${pct(result.threshold)}）に達しなかったため、上位候補と確率を併記します。下の参照写真・分類基準と見比べて確認してください。`));
  }
  summary.push(el('p', 'result-meta',
    `観測 ${result.turns} 回 ・ ${FINISH_REASON_LABELS[result.reason] ?? ''}`
    + (result.skippedParts.length ? ` ・ 確認できなかった部位: ${result.skippedParts.map((p) => PART_SKIP_LABELS[p] ?? p).join('、')}` : '')));
  ui.resultSummary.replaceChildren(...summary);

  // --- 表示する候補（上位 5 件のうち 1% 以上。最低 3 件） ---
  const shown = result.candidates.filter((c, i) => i < 3 || c.probability >= 0.01);

  // --- 有毒類似種の警告バナー ---
  const toxic = shown.filter((c) => model.species[c.index].caution_toxic_lookalike);
  if (toxic.length) {
    const names = toxic.map((c) => model.species[c.index].japanese_name).join('・');
    ui.toxicBanner.replaceChildren(
      el('strong', null, '⚠ 有毒植物との誤認に注意'),
      el('span', null, `候補の ${names} には、見た目のよく似た有毒植物があります。各候補の「誤認防止の識別ポイント」を必ず確認してください。`),
    );
    ui.toxicBanner.hidden = false;
  } else {
    ui.toxicBanner.hidden = true;
  }

  ui.candidateList.replaceChildren(...shown.map((c, rank) => renderCandidateCard(c, rank, result)));
  renderObservationList(result);
  renderKeyframes(result);
}

function renderCandidateCard(candidate, rank, result) {
  const sp = model.species[candidate.index];
  const li = el('li', 'candidate');
  if (rank === 0) li.classList.add('first');

  // 見出し
  const head = el('div', 'candidate-head');
  const names = el('div');
  names.append(el('div', 'candidate-name', `${rank + 1}. ${sp.japanese_name}`));
  const tax = sp.taxonomy ?? {};
  names.append(el('div', 'candidate-sci', `${sp.scientific_name}（${[tax.family_ja, tax.family].filter(Boolean).join(' / ')}）`));
  head.append(names, el('span', 'candidate-prob', pct(candidate.probability)));
  const bar = el('div', 'bar');
  const fill = el('div', 'bar-fill');
  fill.style.width = `${clamp(candidate.probability, 0, 1) * 100}%`;
  bar.append(fill);
  li.append(head, bar);

  // 有毒類似種の注意バッジと識別ポイント
  const caution = sp.caution_toxic_lookalike;
  if (caution) {
    const box = el('div', 'caution-box');
    box.append(el('div', 'caution-badge', `⚠ 有毒類似種あり: ${caution.lookalikes.join('、')}`));
    box.append(el('div', 'caution-title', '誤認防止の識別ポイント'));
    const ul = el('ul');
    caution.distinguishing_points.forEach((p) => ul.append(el('li', null, p)));
    box.append(ul);
    li.append(box);
  }

  // 写真の比較（自分の写真 ↔ 参照写真）
  const compare = el('div', 'compare');
  compare.append(el('div', 'compare-label', 'あなたの写真'));
  const mine = el('div', 'photo-strip');
  if (state.keyframes.length) {
    state.keyframes.forEach((k) => {
      const fig = el('figure', 'photo');
      const img = document.createElement('img');
      img.src = k.url;
      img.alt = k.actionLabel;
      fig.append(img, el('figcaption', null, k.actionLabel));
      mine.append(fig);
    });
  } else {
    mine.append(el('div', 'photo-empty', '撮影した写真はありません（手動回答のみ）'));
  }
  compare.append(mine);
  compare.append(el('div', 'compare-label', '参照写真（オープンライセンス）'));
  compare.append(renderReferencePhotos(sp));
  li.append(compare);

  // 分類基準
  const details = el('details', 'criteria');
  details.open = rank === 0;
  details.append(el('summary', null, '分類基準と見分け方'));
  details.append(el('p', 'key-feature', `決め手: ${sp.key_feature}`));
  const dl = el('dl', 'traits');
  const partLabels = { flower: '花', leaf: '葉', stem: '茎', fruit: '果実' };
  for (const [key, label] of Object.entries(partLabels)) {
    if (!sp.diagnostic_traits?.[key]) continue;
    dl.append(el('dt', null, label), el('dd', null, sp.diagnostic_traits[key]));
  }
  dl.append(el('dt', null, '生育環境'), el('dd', null, sp.habitat));
  dl.append(el('dt', null, '開花期'), el('dd', null, `${sp.flowering_months.join('・')} 月`));
  dl.append(el('dt', null, '由来'), el('dd', null, sp.origin));
  details.append(dl);
  if (sp.similar_species_diff?.length) {
    details.append(el('div', 'sub-title', '類似種との見分け方'));
    const ul = el('ul', 'similar');
    sp.similar_species_diff.forEach((d) => ul.append(el('li', null, `${d.name}: ${d.diff}`)));
    details.append(ul);
  }

  // 観測結果との照合
  if (result.observations.length) {
    details.append(el('div', 'sub-title', '今回の観測との照合'));
    const table = el('table', 'match-table');
    const thead = el('tr');
    ['形質', '観測', 'この種の典型', ''].forEach((h) => thead.append(el('th', null, h)));
    table.append(thead);
    for (const row of compareObservations(model, candidate.index, result.observations)) {
      const tr = el('tr', `verdict-${row.verdict}`);
      tr.append(
        el('td', null, row.label),
        el('td', null, `${row.observed}${row.source === 'vlm' ? `（AI ${pct(row.observedConfidence)}）` : ''}`),
        el('td', null, row.typical),
        el('td', 'verdict', { match: '✓ 一致', partial: '△ 一部', mismatch: '✗ 不一致' }[row.verdict]),
      );
      table.append(tr);
    }
    details.append(table);
  }
  li.append(details);
  return li;
}

function renderReferencePhotos(sp) {
  const strip = el('div', 'photo-strip');
  const photos = (sp.reference_photos ?? []).filter((p) => safeUrl(p.thumbnail_url, ALLOWED_IMAGE_HOSTS));
  if (!photos.length) {
    strip.append(el('div', 'photo-empty', '参照写真はまだ登録されていません'));
    return strip;
  }
  for (const p of photos) {
    const fig = el('figure', 'photo ref');
    const img = document.createElement('img');
    img.loading = 'lazy';
    img.decoding = 'async';
    img.referrerPolicy = 'no-referrer';
    img.alt = `${sp.japanese_name} の参照写真`;
    img.src = safeUrl(p.thumbnail_url, ALLOWED_IMAGE_HOSTS);
    img.addEventListener('error', () => {
      // 読み込み失敗（オフライン・削除済み）でもクレジットは残す
      img.replaceWith(el('div', 'photo-fallback', '画像を読み込めません'));
    }, { once: true });
    const caption = el('figcaption', 'credit');
    caption.append(el('span', null, p.attribution));
    caption.append(document.createTextNode(' '));
    caption.append(externalLink(p.license, p.license_url));
    caption.append(document.createTextNode(' / '));
    caption.append(externalLink(p.source, p.source_url));
    fig.append(img, caption);
    strip.append(fig);
  }
  return strip;
}

function renderObservationList(result) {
  ui.observationList.replaceChildren(...result.observations.map((o) => {
    const action = model.actions.get(o.actionId);
    const best = o.evidence.indexOf(Math.max(...o.evidence));
    const li = el('li', 'observation');
    li.append(
      el('div', 'obs-title', `${action.label}: ${action.outcomes[best].label}`),
      el('div', 'obs-meta', `${SOURCE_LABELS[o.source] ?? o.source}${o.source === 'vlm' ? `（確度 ${pct(o.evidence[best])}）` : ''}`),
    );
    if (o.reason) li.append(el('div', 'obs-reason', `AI の判定理由: ${o.reason}`));
    return li;
  }));
  if (!result.observations.length) ui.observationList.append(el('li', 'observation', '観測はありません'));
}

function renderKeyframes(result) {
  const used = new Set(result.observations.map((o) => o.packetId).filter(Boolean));
  ui.keyframeList.replaceChildren(...state.keyframes.map(({ packet: p, url, actionLabel }) => {
    const li = el('li', 'keyframe');
    const img = document.createElement('img');
    img.src = url;
    img.alt = actionLabel;
    const body = el('div', 'keyframe-body');
    const pitch = p.pitchDegrees == null ? '--' : `${Math.round(p.pitchDegrees)}°`;
    const save = el('a', null, '保存');
    save.href = url;
    save.download = `plant-${p.actionId}.jpg`;
    body.append(
      el('div', 'keyframe-title', actionLabel),
      el('div', 'keyframe-meta', `仰角 ${pitch} / ピント ${Math.round(p.sharpness * 100)} / 分散 ${p.laplacianVariance.toFixed(0)}`),
      el('div', 'keyframe-meta', `${p.width}×${p.height} / ${Math.round(p.blob.size / 1024)}KB / ${p.isManual ? '手動' : '自動'}撮影 / ${p.timestamp.toLocaleTimeString('ja-JP')}${used.has(p.id) ? '' : ' / 判定未使用'}`),
      save,
    );
    li.append(img, body);
    return li;
  }));
  if (!state.keyframes.length) ui.keyframeList.append(el('li', 'keyframe', '撮影した写真はありません'));
}

async function restart() {
  ui.restartBtn.disabled = true;
  releaseKeyframes();
  state.action = null;
  state.step = null;
  state.top = [];
  state.metrics = null;
  state.smoothed = 0;
  state.phase = 'preparing';
  ui.stepTitle.textContent = 'カメラを準備しています…';
  ui.stepInstruction.textContent = '';
  ui.hint.textContent = '';
  try {
    await camera.start();
  } catch (err) {
    ui.restartBtn.disabled = false;
    showScreen('start');
    showStartError(describeCameraError(err));
    ui.startBtn.disabled = false;
    return;
  }
  ui.restartBtn.disabled = false;
  state.context.month = new Date().getMonth() + 1;
  beginSession();
}

/** メモリ上の画像を破棄 */
function releaseKeyframes() {
  state.keyframes.forEach(({ url }) => URL.revokeObjectURL(url));
  state.keyframes = [];
  ui.keyframeList.replaceChildren();
}

// =====================================================================
// フィードバック（iOS Safari は vibrate 非対応のため 音 + 画面フラッシュ）
// =====================================================================

function initAudio() {
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    state.audio = state.audio || new Ctx();
    state.audio.resume?.();
  } catch { state.audio = null; }
}

function beep(freq, durationMs, volume) {
  const ctx = state.audio;
  if (!ctx) return;
  try {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.frequency.value = freq;
    gain.gain.setValueAtTime(volume, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + durationMs / 1000);
    osc.connect(gain).connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + durationMs / 1000);
  } catch { /* ignore */ }
}

function feedbackTick() {
  navigator.vibrate?.(15);
  beep(660, 60, 0.05);
}

function feedbackCapture() {
  navigator.vibrate?.([30, 40, 30]);
  beep(1040, 140, 0.15);
  ui.flash.classList.remove('active');
  void ui.flash.offsetWidth;   // アニメーションの再始動
  ui.flash.classList.add('active');
}

// =====================================================================
// 画面スリープ防止・再開
// =====================================================================

async function requestWakeLock() {
  try {
    if ('wakeLock' in navigator && !state.wakeLock) {
      state.wakeLock = await navigator.wakeLock.request('screen');
      state.wakeLock.addEventListener('release', () => { state.wakeLock = null; });
    }
  } catch { /* 非対応・拒否は無視 */ }
}

function releaseWakeLock() {
  state.wakeLock?.release().catch(() => {});
  state.wakeLock = null;
}

function showResume(message) {
  ui.resumeMessage.textContent = message;
  ui.resumeBox.hidden = false;
}

async function resumeCamera() {
  ui.resumeBox.hidden = true;
  try {
    const preferred = state.step?.preferMacroCamera ? camera.findMacroCamera() : null;
    await camera.start(preferred ? preferred.deviceId : null);
    layoutReticle();
    requestWakeLock();
    startLoop();
  } catch (err) {
    showResume(describeCameraError(err));
  }
}

// =====================================================================
// イベント登録
// =====================================================================

ui.startBtn.addEventListener('click', () => { onStartTap(); });

ui.shutterBtn.addEventListener('click', () => {
  if (state.phase === 'scanning' && state.armed) state.manualRequested = true;
});

ui.answerBtn.addEventListener('click', openManualAnswer);

ui.skipPartBtn.addEventListener('click', () => {
  if (!state.action) return;
  hideQuestion();
  engine.skipPart(state.action.part);
});

ui.finishBtn.addEventListener('click', () => {
  hideQuestion();
  engine.finishNow();
});

ui.qUnknown.addEventListener('click', () => {
  const action = state.question?.action;
  hideQuestion();
  if (action) engine.skipAction(action.id);
});

ui.qSkipPart.addEventListener('click', () => {
  const action = state.question?.action;
  hideQuestion();
  if (action) engine.skipPart(action.part);
});

ui.debugBtn.addEventListener('click', () => {
  ui.debugPanel.hidden = !ui.debugPanel.hidden;
});

ui.lensBtn.addEventListener('click', async () => {
  const cams = camera.backCameras;
  if (cams.length < 2) return;
  const index = cams.findIndex((d) => d.deviceId === camera.deviceId);
  const next = cams[(index + 1) % cams.length];
  ui.lensBtn.disabled = true;
  try {
    await camera.start(next.deviceId);
  } catch (err) {
    console.warn(err);
    try { await camera.start(); } catch { showResume('カメラを切り替えられませんでした。'); }
  }
  ui.lensBtn.disabled = false;
  layoutReticle();
});

ui.kSlider.value = String(state.sharpnessK);
ui.kValue.textContent = String(state.sharpnessK);
ui.kSlider.addEventListener('input', () => {
  state.sharpnessK = Number(ui.kSlider.value);
  ui.kValue.textContent = ui.kSlider.value;
});

function syncThresholdSlider() {
  const t = currentThreshold();
  ui.thSlider.value = String(t);
  ui.thValue.textContent = t.toFixed(2);
}
ui.thSlider.addEventListener('input', () => {
  state.thresholdOverride = Number(ui.thSlider.value);
  ui.thValue.textContent = state.thresholdOverride.toFixed(2);
});
ui.thReset.addEventListener('click', () => {
  state.thresholdOverride = null;
  syncThresholdSlider();
});
syncThresholdSlider();

ui.restartBtn.addEventListener('click', () => { restart(); });
ui.resumeBtn.addEventListener('click', () => { resumeCamera(); });

ui.video.addEventListener('loadedmetadata', layoutReticle);
ui.video.addEventListener('resize', layoutReticle);
window.addEventListener('resize', layoutReticle);

document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;   // 解析ループは document.hidden の間スキップされる
  if (['preparing', 'scanning', 'analyzing', 'question'].includes(state.phase)) {
    requestWakeLock();
    if (!camera.isActive) showResume('バックグラウンドから復帰しました。カメラを再開してください。');
  }
});

// bfcache から復元された場合はカメラ状態が不整合になるので読み込み直す
window.addEventListener('pageshow', (event) => {
  if (event.persisted) window.location.reload();
});

window.addEventListener('pagehide', () => {
  camera.stop();
  orientation.stop();
  releaseKeyframes();
});

init();
