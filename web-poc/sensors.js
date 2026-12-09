/*
 * カメラ・センサー・ピント評価（UI から独立したクラス群）
 *   - SharpnessAnalyzer  … 中央 ROI を縮小キャンバスへ描画 → グレースケール → ラプラシアン分散
 *   - OrientationTracker … DeviceOrientation からカメラ光軸の仰角を計算
 *   - CameraController   … getUserMedia / レンズ切替 / フル解像度 JPEG キャプチャ
 */

const DEG = Math.PI / 180;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** 中央 ROI を縮小キャンバスへ描画 → グレースケール → ラプラシアン → 分散 */
export class SharpnessAnalyzer {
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
export class OrientationTracker {
  elevation = null;
  beta = null;
  gamma = null;
  permission = 'unknown';   // 'granted' | 'denied' | 'unsupported' | 'unknown'
  startedAt = 0;
  graceMs = 1500;   // この時間センサー値が来なければ角度判定をスキップ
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
    return this.elevation === null && performance.now() - this.startedAt > this.graceMs;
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


export class CameraController {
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
