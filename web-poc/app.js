/*
 * Plant Scanner PoC (Web / iOS Safari)
 *
 * 構成（Swift 版と同じ責務分割）:
 *   1. Models        … 撮影ステップ定義・設定値
 *   2. Inference     … InferenceBackend(モック) + IdentificationEngine（差し替えポイント）
 *   3. Sensors       … SharpnessAnalyzer（Canvas + ラプラシアン分散）, OrientationTracker（仰角）
 *   4. Camera        … CameraController（getUserMedia / レンズ切替 / フル解像度 JPEG キャプチャ）
 *   5. App           … 状態管理・解析ループ・自動撮影判定・描画
 *
 * セキュリティ方針:
 *   - 外部ライブラリ・外部リソースなし。CSP で通信 (connect-src) を禁止しているため画像は外部に出ない。
 *   - DOM への出力は textContent / 固定の属性名のみ（innerHTML は使わない）。
 *   - 画像は Blob としてメモリ上に保持し、再撮影・ページ離脱時に Object URL を破棄。
 *   - 結果画面に移ったらカメラのトラックを停止する（カメラを点けっぱなしにしない）。
 */
'use strict';

(() => {
  // =====================================================================
  // 1. Models
  // =====================================================================

  const CONFIG = Object.freeze({
    analysisSize: 240,          // 解析用キャンバスの一辺(px)
    roiRatio: 0.6,              // 映像短辺に対する中央 ROI の割合（レティクルと一致）
    analysisIntervalMs: 120,    // 解析間隔 ≒ 8fps
    emaAlpha: 0.4,              // シャープネススコアの平滑化係数
    defaultSharpnessK: 150,     // score = 1 - exp(-variance / k)
    autoTriggerRawRatio: 0.9,   // 撮影瞬間の生スコアも閾値×0.9 以上であること
    jpegQuality: 0.9,
    orientationGraceMs: 1500,   // この時間センサー値が来なければ角度判定をスキップ
  });

  /**
   * 撮影ステップ。elevationRange はカメラ光軸の仰角(度):
   *   -90 = 真下を向く（俯瞰） / 0 = 水平 / +90 = 真上（見上げ） / null = 角度不問
   */
  const STEPS = Object.freeze([
    Object.freeze({
      kind: 'overview',
      title: '植物の全体を映してください',
      instruction: '少し離れて、上から見下ろす角度（俯角 15〜75°）で全体を枠に収めます',
      elevationRange: Object.freeze([-75, -15]),
      threshold: 0.55,
      holdMs: 500,
      preferMacroCamera: false,
    }),
    Object.freeze({
      kind: 'leafUnderside',
      title: '下からカメラを傾けて葉の裏を映してください',
      instruction: '葉の下にカメラを入れ、見上げる角度（仰角 15〜85°）にします',
      elevationRange: Object.freeze([15, 85]),
      threshold: 0.45,          // 逆光で低コントラストになりやすいので少し甘め
      holdMs: 500,
      preferMacroCamera: false,
    }),
    Object.freeze({
      kind: 'macro',
      title: '花や茎に近づいてください（マクロ）',
      instruction: '数 cm まで近づき、花・茎・毛などの細部を枠いっぱいに映します',
      elevationRange: null,
      threshold: 0.6,
      holdMs: 500,
      preferMacroCamera: true,  // 対応機種ではトリプル/デュアル広角/超広角カメラへ切替
    }),
  ]);

  const SPECIES = Object.freeze([
    { name: 'ソメイヨシノ', scientificName: 'Cerasus × yedoensis' },
    { name: 'ヤマザクラ', scientificName: 'Cerasus jamasakura' },
    { name: 'ウメ', scientificName: 'Prunus mume' },
    { name: 'モモ', scientificName: 'Prunus persica' },
    { name: 'アンズ', scientificName: 'Prunus armeniaca' },
  ]);

  // ---------- utilities ----------
  const $ = (id) => document.getElementById(id);
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const DEG = Math.PI / 180;

  const sleep = (ms, signal) => new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new DOMException('Aborted', 'AbortError')); return; }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    }, { once: true });
  });

  const newId = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`);

  /** 安全な要素生成（textContent のみ使用） */
  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = String(text);
    return node;
  }

  // =====================================================================
  // 2. Inference（差し替えポイント）
  // =====================================================================

  /**
   * InferenceBackend インターフェース:
   *   initialCandidates(): Promise<Candidate[]>
   *   update({ prior, packet, history, remainingSteps, signal }): Promise<{ posterior, nextStep }>
   *     - posterior: 確率降順の候補
   *     - nextStep : 次に撮るステップ（remainingSteps の要素）。null なら終了
   *
   * 本番では VLM API 呼び出し → 検索表の尤度でベイズ更新 → 期待情報利得最大のステップ選択 に置き換える。
   * （外部 API を使う場合は index.html の CSP connect-src に送信先を追加すること）
   */
  class MockInferenceBackend {
    constructor({ latencyMs = 1000, stopConfidence = 0.97 } = {}) {
      this.latencyMs = latencyMs;
      this.stopConfidence = stopConfidence;
      // P(観測 | 種) のダミー値（ステップ別）
      this.likelihoods = {
        overview:      [0.30, 0.25, 0.20, 0.15, 0.10],
        leafUnderside: [0.40, 0.20, 0.15, 0.15, 0.10],
        macro:         [0.50, 0.15, 0.10, 0.15, 0.10],
      };
    }

    async initialCandidates() {
      const p = 1 / SPECIES.length;
      return SPECIES.map((s) => ({ ...s, probability: p }));
    }

    async update({ prior, packet, remainingSteps, signal }) {
      await sleep(this.latencyMs, signal);   // VLM 通信の代わりの待機

      const table = this.likelihoods[packet.step.kind] || [];
      const weight = 0.5 + 0.5 * clamp(packet.sharpness, 0, 1); // 画質が低いほど証拠を弱める
      let posterior = prior.map((c) => {
        const index = SPECIES.findIndex((s) => s.scientificName === c.scientificName);
        const likelihood = table[index] ?? 0.2;
        const noise = 0.9 + Math.random() * 0.2;
        return { ...c, probability: c.probability * Math.pow(likelihood, weight) * noise };
      });
      const total = posterior.reduce((sum, c) => sum + c.probability, 0);
      if (total > 0) posterior = posterior.map((c) => ({ ...c, probability: c.probability / total }));
      posterior.sort((a, b) => b.probability - a.probability);

      // 本来は remainingSteps の各候補について期待情報利得
      // (現在のエントロピー − 期待事後エントロピー) を計算し最大のものを選ぶ。モックは予定順。
      const confident = (posterior[0]?.probability ?? 0) >= this.stopConfidence;
      return { posterior, nextStep: confident ? null : (remainingSteps[0] ?? null) };
    }
  }

  /**
   * キーフレームを受け取り、次の撮影指示 (GuidanceCommand) をリスナーへ流す非同期エンジン。
   * GuidanceCommand:
   *   { type: 'capture', step, index, total, confidence }
   *   { type: 'finished', result: { candidates, keyframeCount } }
   */
  class IdentificationEngine {
    #backend;
    #plan;
    #listeners = new Set();
    #remaining = [];
    #history = [];
    #posterior = [];
    #processing = false;
    #generation = 0;
    #abort = new AbortController();

    constructor(backend, plan = STEPS) {
      this.#backend = backend;
      this.#plan = plan;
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

    /** 新しいスキャンを開始（進行中の推論は破棄） */
    async start() {
      this.#generation += 1;
      const generation = this.#generation;
      this.#abort.abort();
      this.#abort = new AbortController();
      this.#history = [];
      this.#remaining = [...this.#plan];
      this.#processing = false;

      const prior = await this.#backend.initialCandidates();
      if (generation !== this.#generation) return;
      this.#posterior = prior;

      if (this.#remaining.length === 0) {
        this.#emit({ type: 'finished', result: { candidates: prior, keyframeCount: 0 } });
        return;
      }
      const first = this.#remaining.shift();
      this.#emit({ type: 'capture', step: first, index: 0, total: this.#plan.length, confidence: null });
    }

    /** キーフレームを投入。推論後に次の GuidanceCommand が流れる */
    async submit(packet) {
      if (this.#processing) return;
      this.#processing = true;
      const generation = this.#generation;
      this.#history.push(packet);

      try {
        const out = await this.#backend.update({
          prior: this.#posterior,
          packet,
          history: [...this.#history],
          remainingSteps: [...this.#remaining],
          signal: this.#abort.signal,
        });
        if (generation !== this.#generation) return;
        this.#processing = false;
        this.#posterior = out.posterior;

        const index = out.nextStep ? this.#remaining.indexOf(out.nextStep) : -1;
        if (index >= 0) {
          const [next] = this.#remaining.splice(index, 1);
          this.#emit({
            type: 'capture',
            step: next,
            index: this.#history.length,
            total: this.#plan.length,
            confidence: this.#posterior[0]?.probability ?? null,
          });
        } else {
          this.#emit({
            type: 'finished',
            result: { candidates: this.#posterior, keyframeCount: this.#history.length },
          });
        }
      } catch (err) {
        if (generation !== this.#generation) return;
        console.warn('推論に失敗。同じステップを撮り直します', err);
        this.#processing = false;
        this.#history.pop();
        this.#emit({
          type: 'capture',
          step: packet.step,
          index: this.#history.length,
          total: this.#plan.length,
          confidence: this.#posterior[0]?.probability ?? null,
        });
      }
    }
  }

  // =====================================================================
  // 3. Sensors
  // =====================================================================

  /** 中央 ROI を縮小キャンバスへ描画 → グレースケール → ラプラシアン → 分散 */
  class SharpnessAnalyzer {
    constructor(size, roiRatio) {
      this.size = size;
      this.roiRatio = roiRatio;
      this.canvas = document.createElement('canvas');
      this.canvas.width = size;
      this.canvas.height = size;
      this.ctx = this.canvas.getContext('2d', { willReadFrequently: true });
      this.gray = new Float32Array(size * size);
    }

    /** @returns {number|null} ラプラシアン応答の分散 */
    measure(video) {
      const vw = video.videoWidth;
      const vh = video.videoHeight;
      if (!vw || !vh || video.readyState < 2) return null;

      const side = Math.min(vw, vh) * this.roiRatio;
      const sx = (vw - side) / 2;
      const sy = (vh - side) / 2;
      const n = this.size;
      this.ctx.drawImage(video, sx, sy, side, side, 0, 0, n, n);
      const { data } = this.ctx.getImageData(0, 0, n, n);

      const g = this.gray;
      for (let i = 0, p = 0; i < g.length; i += 1, p += 4) {
        g[i] = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
      }

      // 4 近傍ラプラシアン [0,1,0; 1,-4,1; 0,1,0]
      let sum = 0;
      let sumSq = 0;
      let count = 0;
      for (let y = 1; y < n - 1; y += 1) {
        const row = y * n;
        for (let x = 1; x < n - 1; x += 1) {
          const i = row + x;
          const lap = g[i - n] + g[i + n] + g[i - 1] + g[i + 1] - 4 * g[i];
          sum += lap;
          sumSq += lap * lap;
          count += 1;
        }
      }
      const mean = sum / count;
      return Math.max(0, sumSq / count - mean * mean);
    }
  }

  /**
   * DeviceOrientation からカメラ光軸の仰角を求める。
   * 端末→地球座標の回転 R = Rz(α)·Rx(β)·Ry(γ)。背面カメラ光軸 (0,0,-1) の鉛直成分は
   * -R[2][2] = -cosβ·cosγ なので、仰角 = asin(-cosβ·cosγ)。縦持ち・横持ちに依存しない。
   */
  class OrientationTracker {
    elevation = null;
    beta = null;
    gamma = null;
    permission = 'unknown';   // 'granted' | 'denied' | 'unsupported' | 'unknown'
    startedAt = 0;
    lastEventAt = 0;

    /** 必ずタップイベントのハンドラ内（最初の await より前）で呼ぶこと */
    requestPermission() {
      const DOE = window.DeviceOrientationEvent;
      if (!DOE) {
        this.permission = 'unsupported';
        return Promise.resolve(false);
      }
      if (typeof DOE.requestPermission === 'function') {
        // iOS 13+ Safari: ユーザー操作内での呼び出しが必須
        return DOE.requestPermission()
          .then((result) => {
            this.permission = result === 'granted' ? 'granted' : 'denied';
            return this.permission === 'granted';
          })
          .catch((err) => {
            console.warn('DeviceOrientation permission error', err);
            this.permission = 'denied';
            return false;
          });
      }
      this.permission = 'granted';
      return Promise.resolve(true);
    }

    start() {
      this.startedAt = performance.now();
      window.addEventListener('deviceorientation', this.#onOrientation);
    }

    stop() {
      window.removeEventListener('deviceorientation', this.#onOrientation);
    }

    /** センサーが使えないと判断できる状態か（その場合は角度判定をスキップ） */
    get isUnavailable() {
      if (this.permission === 'denied' || this.permission === 'unsupported') return true;
      return this.elevation === null && performance.now() - this.startedAt > CONFIG.orientationGraceMs;
    }

    #onOrientation = (event) => {
      if (event.beta == null || event.gamma == null) return;
      this.beta = event.beta;
      this.gamma = event.gamma;
      const s = clamp(-Math.cos(event.beta * DEG) * Math.cos(event.gamma * DEG), -1, 1);
      const elevation = Math.asin(s) / DEG;
      // 軽い平滑化
      this.elevation = this.elevation == null ? elevation : this.elevation * 0.6 + elevation * 0.4;
      this.lastEventAt = performance.now();
    };
  }

  // =====================================================================
  // 4. Camera
  // =====================================================================

  class CameraController {
    constructor(video) {
      this.video = video;
      this.stream = null;
      this.backCameras = [];
      this.label = '';
      this.captureCanvas = document.createElement('canvas');
    }

    get track() {
      return this.stream?.getVideoTracks()[0] ?? null;
    }

    get isActive() {
      return this.track?.readyState === 'live';
    }

    get deviceId() {
      return this.track?.getSettings?.().deviceId ?? null;
    }

    /** deviceId 指定なしなら背面カメラ (facingMode: environment) */
    async start(deviceId = null) {
      this.stop();
      const video = {
        width: { ideal: 1920 },
        height: { ideal: 1080 },
        frameRate: { ideal: 30 },
      };
      if (deviceId) video.deviceId = { exact: deviceId };
      else video.facingMode = { ideal: 'environment' };

      this.stream = await navigator.mediaDevices.getUserMedia({ audio: false, video });
      this.video.srcObject = this.stream;
      await this.#waitForMetadata();
      try { await this.video.play(); } catch (err) { console.warn('video.play()', err); }

      this.label = this.track?.label ?? '';
      // 連続 AF が指定できる環境では指定（iOS Safari では未対応のことが多い）
      try {
        const caps = this.track?.getCapabilities?.();
        if (caps?.focusMode?.includes('continuous')) {
          await this.track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] });
        }
      } catch (err) { /* 非対応環境は無視 */ }

      await this.refreshDevices();
    }

    stop() {
      if (this.stream) {
        this.stream.getTracks().forEach((t) => t.stop());
      }
      this.stream = null;
      this.video.srcObject = null;
    }

    async refreshDevices() {
      try {
        const devices = await navigator.mediaDevices.enumerateDevices();
        this.backCameras = devices.filter((d) => d.kind === 'videoinput' && !/front|前面|フロント|facetime/i.test(d.label));
      } catch {
        this.backCameras = [];
      }
    }

    /**
     * マクロ向けカメラを探す（ラベルによるヒューリスティック）。
     * iOS 17+ Safari では「背面トリプルカメラ / 背面デュアル広角カメラ」等の仮想カメラが列挙され、
     * Pro 機種では近接時に自動でマクロ（超広角）へ切り替わる。無ければ超広角、無ければ null。
     */
    findMacroCamera() {
      const byLabel = (re) => this.backCameras.find((d) => re.test(d.label));
      return byLabel(/triple|dual wide|トリプル|デュアル広角/i)
        || byLabel(/ultra ?wide|超広角/i)
        || null;
    }

    /** 標準の背面広角カメラ（見つからなければ null → facingMode で取得） */
    findDefaultCamera() {
      return this.backCameras.find((d) => /^(back camera|背面カメラ)$/i.test(d.label.trim())) || null;
    }

    /** 映像の現在フレームをフル解像度 JPEG Blob として取得 */
    captureJPEG(quality) {
      const v = this.video;
      if (!v.videoWidth || !v.videoHeight) return Promise.resolve(null);
      const c = this.captureCanvas;
      c.width = v.videoWidth;
      c.height = v.videoHeight;
      c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
      return new Promise((resolve) => c.toBlob((blob) => resolve(blob), 'image/jpeg', quality));
    }

    #waitForMetadata() {
      if (this.video.readyState >= 1 && this.video.videoWidth) return Promise.resolve();
      return new Promise((resolve) => {
        const done = () => { this.video.removeEventListener('loadedmetadata', done); resolve(); };
        this.video.addEventListener('loadedmetadata', done);
        setTimeout(done, 3000);
      });
    }
  }

  // =====================================================================
  // 5. App
  // =====================================================================

  const ui = {
    startScreen: $('start-screen'),
    startBtn: $('start-btn'),
    startError: $('start-error'),
    scannerScreen: $('scanner-screen'),
    video: $('video'),
    reticle: $('reticle'),
    reticleProgress: $('reticle-progress'),
    analyzing: $('analyzing'),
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
    debugPanel: $('debug-panel'),
    debugText: $('debug-text'),
    kSlider: $('k-slider'),
    kValue: $('k-value'),
    thSlider: $('th-slider'),
    thValue: $('th-value'),
    thReset: $('th-reset'),
    shutterBtn: $('shutter-btn'),
    resumeBox: $('resume-box'),
    resumeMessage: $('resume-message'),
    resumeBtn: $('resume-btn'),
    resultScreen: $('result-screen'),
    candidateList: $('candidate-list'),
    keyframeList: $('keyframe-list'),
    restartBtn: $('restart-btn'),
  };

  const camera = new CameraController(ui.video);
  const analyzer = new SharpnessAnalyzer(CONFIG.analysisSize, CONFIG.roiRatio);
  const orientation = new OrientationTracker();
  const engine = new IdentificationEngine(new MockInferenceBackend());

  const state = {
    phase: 'start',            // start | preparing | scanning | analyzing | finished
    step: null,
    stepIndex: 0,
    total: STEPS.length,
    confidence: null,
    armed: false,
    manualRequested: false,
    capturing: false,
    holdStart: null,
    smoothed: 0,
    metrics: null,
    sharpnessK: CONFIG.defaultSharpnessK,
    thresholdOverride: null,   // デバッグスライダーで上書きした閾値（null = ステップ既定値）
    keyframes: [],             // { packet, url }
    candidates: [],
    loopTimer: null,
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

  // ---------- 起動（必ずタップから） ----------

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

    try {
      await camera.start();
    } catch (err) {
      showStartError(describeCameraError(err));
      ui.startBtn.disabled = false;
      return;
    }

    showScreen('scanner');
    state.phase = 'preparing';
    layoutReticle();
    updateLensButton();
    requestWakeLock();
    startLoop();
    await engine.start();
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

  // ---------- エンジンからの誘導コマンド ----------

  engine.onGuidance(async (command) => {
    if (command.type === 'capture') {
      state.step = command.step;
      state.stepIndex = command.index;
      state.total = command.total;
      if (command.confidence != null) state.confidence = command.confidence;
      state.holdStart = null;
      syncThresholdSlider();
      await applyPreferredCamera(command.step);
      state.armed = true;
      state.manualRequested = false;
      state.phase = 'scanning';
      renderStepInfo();
    } else if (command.type === 'finished') {
      state.armed = false;
      state.step = null;
      state.candidates = command.result.candidates;
      state.confidence = command.result.candidates[0]?.probability ?? null;
      state.phase = 'finished';
      stopLoop();
      camera.stop();          // 結果画面ではカメラを止める
      releaseWakeLock();
      renderResults();
      showScreen('result');
    }
  });

  /** ステップの希望カメラへ切替（失敗・非対応なら現在のカメラのまま） */
  async function applyPreferredCamera(step) {
    try {
      if (step.preferMacroCamera) {
        const macro = camera.findMacroCamera();
        if (macro && macro.deviceId !== camera.deviceId) await camera.start(macro.deviceId);
      } else if (camera.findMacroCamera() && camera.deviceId === camera.findMacroCamera().deviceId) {
        const def = camera.findDefaultCamera();
        await camera.start(def ? def.deviceId : null);
      }
    } catch (err) {
      console.warn('カメラ切替に失敗', err);
      if (!camera.isActive) {
        try { await camera.start(); } catch (e) { showResume('カメラを再開できませんでした。'); }
      }
    }
    layoutReticle();
    updateLensButton();
  }

  // ---------- 解析ループ（≒8fps に間引き） ----------

  function startLoop() {
    stopLoop();
    const tick = async () => {
      await analyzeFrame();
      if (state.phase === 'preparing' || state.phase === 'scanning' || state.phase === 'analyzing') {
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

    // 条件の継続時間
    if (state.armed && allOK) {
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

    // 自動 / 手動キャプチャ
    const autoTrigger = m.holdProgress >= 1 && raw >= threshold * CONFIG.autoTriggerRawRatio;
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
    const step = state.step;

    let blob = null;
    try {
      blob = await camera.captureJPEG(CONFIG.jpegQuality);
    } catch (err) {
      console.warn('キャプチャ失敗', err);
    }
    state.capturing = false;

    if (!blob) {
      state.armed = true;   // 再試行可能にする
      return;
    }

    const packet = Object.freeze({
      id: newId(),
      step,
      stepIndex: state.stepIndex,
      blob,                                   // JPEG（フル解像度のビデオフレーム）
      width: ui.video.videoWidth,
      height: ui.video.videoHeight,
      pitchDegrees: metrics.elevation,        // カメラ光軸の仰角
      sharpness: metrics.sharpness,
      laplacianVariance: metrics.variance,
      cameraLabel: camera.label,
      isManual,
      timestamp: new Date(),
    });
    state.keyframes.push({ packet, url: URL.createObjectURL(blob) });

    feedbackCapture();
    state.phase = 'analyzing';
    renderStepInfo();
    engine.submit(packet);  // 結果は onGuidance で返ってくる
  }

  // ---------- 描画 ----------

  function renderStepInfo() {
    // ステップドット
    ui.stepDots.replaceChildren(...Array.from({ length: state.total }, (_, i) => {
      const dot = el('span', 'step-dot');
      if (i < state.keyframes.length) dot.classList.add('done');
      else if (i === state.stepIndex) dot.classList.add('current');
      return dot;
    }));

    if (state.confidence != null) {
      ui.confidence.textContent = `確信度 ${Math.round(state.confidence * 100)}%`;
      ui.confidence.hidden = false;
    } else {
      ui.confidence.hidden = true;
    }

    const step = state.step;
    if (step) {
      ui.stepTitle.textContent = `${state.stepIndex + 1}/${state.total}: ${step.title}`;
      ui.stepInstruction.textContent = step.instruction;
      if (step.elevationRange) {
        const [lo, hi] = step.elevationRange;
        ui.angleBand.style.top = `${elevationToPercent(hi)}%`;
        ui.angleBand.style.height = `${elevationToPercent(lo) - elevationToPercent(hi)}%`;
        ui.angleBand.hidden = false;
      } else {
        ui.angleBand.hidden = true;
      }
    }
    ui.analyzing.hidden = state.phase !== 'analyzing';
    ui.shutterBtn.disabled = state.phase !== 'scanning';
  }

  function render() {
    const m = state.metrics;
    if (!m) return;
    const step = state.step;
    const threshold = currentThreshold();
    const allOK = m.isSharp && m.isAngleOK;

    // レティクル: 未達=赤 / 一部達成=白 / 全達成=緑
    ui.reticle.classList.toggle('state-ok', allOK);
    ui.reticle.classList.toggle('state-partial', !allOK && (m.isSharp || m.isAngleOK));
    ui.reticle.classList.toggle('state-ng', !m.isSharp && !m.isAngleOK);
    ui.reticleProgress.style.strokeDashoffset = String(100 - m.holdProgress * 100);

    // ピントゲージ（0 → 赤, 閾値 → 緑）
    const ratio = clamp(m.sharpness / Math.max(threshold, 0.01), 0, 1);
    ui.gaugeFill.style.width = `${clamp(m.sharpness, 0, 1) * 100}%`;
    ui.gaugeFill.style.background = `hsl(${Math.round(120 * ratio)}, 85%, 50%)`;
    ui.gaugeThreshold.style.left = `${threshold * 100}%`;
    ui.gaugeValue.textContent = String(Math.round(m.sharpness * 100));

    // 角度インジケータ
    if (m.elevation != null) {
      ui.angleMarker.hidden = false;
      ui.angleMarker.style.top = `${elevationToPercent(m.elevation)}%`;
      ui.angleMarker.classList.toggle('ok', m.isAngleOK && !m.angleSkipped);
      ui.angleValue.textContent = `${Math.round(m.elevation)}°`;
    } else {
      ui.angleMarker.hidden = true;
      ui.angleValue.textContent = '--';
    }

    // チップ
    ui.chipSharp.classList.toggle('ok', m.isSharp);
    ui.chipAngle.classList.toggle('ok', m.isAngleOK && !m.angleSkipped);
    ui.chipAngle.classList.toggle('skipped', m.angleSkipped || (step && !step.elevationRange));
    ui.chipAngle.textContent = m.angleSkipped ? '角度（センサー無効）' : '角度';

    // ヒント
    ui.hint.textContent = hintText(m);
    ui.hint.classList.toggle('ok', allOK || state.phase === 'analyzing');

    if (!ui.debugPanel.hidden) renderDebug(m);
  }

  function hintText(m) {
    const step = state.step;
    if (!step) return '';
    if (state.phase === 'analyzing') return '撮影OK！ 解析しています…';
    if (!m.isAngleOK && step.elevationRange) {
      if (m.elevation == null) return '姿勢センサーを取得中…';
      return m.elevation < step.elevationRange[0]
        ? 'カメラをもう少し上に向けてください ↑'
        : 'カメラをもう少し下に向けてください ↓';
    }
    if (!m.isSharp) return step.kind === 'macro' ? '近づいて、ピントが合うまで静止してください' : 'ピントが合うまで静止してください';
    return 'そのままキープ…';
  }

  function renderDebug(m) {
    const fmt = (v, d = 1) => (v == null ? '--' : Number(v).toFixed(d));
    ui.debugText.textContent = [
      `Laplacian分散 ${fmt(m.variance)}  生スコア ${fmt(m.raw, 2)}  平滑 ${fmt(m.sharpness, 2)}`,
      `仰角 ${fmt(m.elevation)}°  β ${fmt(orientation.beta)}  γ ${fmt(orientation.gamma)}  (${orientation.permission})`,
      `保持 ${Math.round(m.holdProgress * 100)}%  解析 ${fmt(state.fps)}fps  閾値 ${fmt(currentThreshold(), 2)}`,
      `カメラ ${camera.label || '-'}  ${ui.video.videoWidth}×${ui.video.videoHeight}`,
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

  // ---------- 結果画面 ----------

  function renderResults() {
    ui.candidateList.replaceChildren(...state.candidates.map((c) => {
      const li = el('li', 'candidate');
      const head = el('div', 'candidate-head');
      const names = el('div');
      names.append(el('div', 'candidate-name', c.name), el('div', 'candidate-sci', c.scientificName));
      head.append(names, el('span', 'candidate-prob', `${(c.probability * 100).toFixed(1)}%`));
      const bar = el('div', 'bar');
      const fill = el('div', 'bar-fill');
      fill.style.width = `${clamp(c.probability, 0, 1) * 100}%`;
      bar.append(fill);
      li.append(head, bar);
      return li;
    }));

    ui.keyframeList.replaceChildren(...state.keyframes.map(({ packet: p, url }) => {
      const li = el('li', 'keyframe');
      const img = document.createElement('img');
      img.src = url;
      img.alt = p.step.title;
      const body = el('div', 'keyframe-body');
      const pitch = p.pitchDegrees == null ? '--' : `${Math.round(p.pitchDegrees)}°`;
      const kb = Math.round(p.blob.size / 1024);
      const time = p.timestamp.toLocaleTimeString('ja-JP');
      const save = document.createElement('a');
      save.href = url;
      save.download = `plant-step${p.stepIndex + 1}-${p.step.kind}.jpg`;
      save.textContent = '保存';
      body.append(
        el('div', 'keyframe-title', `${p.stepIndex + 1}. ${p.step.title}`),
        el('div', 'keyframe-meta', `仰角 ${pitch} / ピント ${Math.round(p.sharpness * 100)} / 分散 ${p.laplacianVariance.toFixed(0)}`),
        el('div', 'keyframe-meta', `${p.width}×${p.height} / ${kb}KB / ${p.isManual ? '手動' : '自動'} / ${time}`),
        save,
      );
      li.append(img, body);
      return li;
    }));
  }

  async function restart() {
    ui.restartBtn.disabled = true;
    releaseKeyframes();
    state.candidates = [];
    state.confidence = null;
    state.step = null;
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
    showScreen('scanner');
    layoutReticle();
    updateLensButton();
    requestWakeLock();
    renderStepInfo();
    startLoop();
    await engine.start();
  }

  /** メモリ上の画像を破棄 */
  function releaseKeyframes() {
    state.keyframes.forEach(({ url }) => URL.revokeObjectURL(url));
    state.keyframes = [];
    ui.keyframeList.replaceChildren();
  }

  // ---------- フィードバック（iOS Safari は vibrate 非対応のため 音 + 画面フラッシュ） ----------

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

  // ---------- 画面スリープ防止 ----------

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

  // ---------- 再開 ----------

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

  // ---------- イベント登録 ----------

  ui.startBtn.addEventListener('click', () => { onStartTap(); });

  ui.shutterBtn.addEventListener('click', () => {
    if (state.phase === 'scanning' && state.armed) state.manualRequested = true;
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
    const scanning = ['preparing', 'scanning', 'analyzing'].includes(state.phase);
    if (document.hidden) return;   // 解析ループは document.hidden の間スキップされる
    if (scanning) {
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
})();
