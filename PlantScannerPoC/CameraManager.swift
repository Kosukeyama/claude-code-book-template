//
//  CameraManager.swift
//  PlantScannerPoC
//
//  AVFoundation（プレビュー/フレーム取得/レンズ切替） + CoreMotion（仰角） + vImage（ブレ・ピント評価）
//  + 自動ベストショット判定。
//
//  スレッドモデル:
//    - sessionQueue : AVCaptureSession の構成・開始・停止・レンズ切替
//    - videoQueue   : フレーム毎の解析・JPEG 化（CVPixelBuffer はこのキューの同期処理内でのみ触る）
//    - motionQueue  : CoreMotion のコールバック
//    - 共有状態は NSLock で保護した SharedState に集約
//  UI / エンジンへは AsyncStream で値型のみを渡す。
//

import AVFoundation
import Accelerate
import CoreImage
import CoreMotion
import ImageIO
import QuartzCore

final class CameraManager: NSObject, @unchecked Sendable {

    // MARK: Public

    let session = AVCaptureSession()
    /// 毎フレームの解析結果（最新 1 件のみ保持。UI が遅れても溜まらない）
    let metricsStream: AsyncStream<FrameMetrics>
    /// 自動 / 手動で確定したキーフレーム
    let captureStream: AsyncStream<KeyframePacket>

    static var isUltraWideAvailable: Bool {
        AVCaptureDevice.default(.builtInUltraWideCamera, for: .video, position: .back) != nil
    }

    /// シャープネススコア = 1 - exp(-分散 / scale)。scale が大きいほど判定が厳しくなる
    static let defaultSharpnessScale: Double = 150
    /// lensPosition がこれ以下なら「近接」とみなす（0 = 最短撮影距離, 1 = 無限遠）
    static let nearLensPositionThreshold: Float = 0.35

    // MARK: Private - streams

    private let metricsContinuation: AsyncStream<FrameMetrics>.Continuation
    private let captureContinuation: AsyncStream<KeyframePacket>.Continuation

    // MARK: Private - queues / AV

    private let sessionQueue = DispatchQueue(label: "poc.camera.session")
    private let videoQueue = DispatchQueue(label: "poc.camera.video", qos: .userInitiated)
    private let videoOutput = AVCaptureVideoDataOutput()

    // sessionQueue でのみアクセス
    private var isConfigured = false
    private var currentInput: AVCaptureDeviceInput?

    // メインスレッドでのみアクセス
    private let motionManager = CMMotionManager()
    private let motionQueue: OperationQueue = {
        let queue = OperationQueue()
        queue.name = "poc.camera.motion"
        queue.maxConcurrentOperationCount = 1
        return queue
    }()

    // videoQueue でのみアクセス
    private let analyzer = SharpnessAnalyzer()
    private lazy var ciContext = CIContext(options: [.cacheIntermediates: false])
    private var smoothedSharpness: Double = 0
    private var holdStart: CFTimeInterval?

    // MARK: Private - shared state (lock)

    private struct SharedState {
        var step: CaptureStep?
        var stepIndex = 0
        var armed = false
        var manualRequested = false
        var elevation: Double?
        var device: AVCaptureDevice?
        var lens: LensMode = .wide
        var focusAdjustable = true
        var sharpnessScale = CameraManager.defaultSharpnessScale
    }

    private let lock = NSLock()
    private var state = SharedState()

    private func withState<T>(_ body: (inout SharedState) -> T) -> T {
        lock.lock()
        defer { lock.unlock() }
        return body(&state)
    }

    // MARK: Init

    override init() {
        let metrics = AsyncStream.makeStream(of: FrameMetrics.self, bufferingPolicy: .bufferingNewest(1))
        metricsStream = metrics.stream
        metricsContinuation = metrics.continuation

        let captures = AsyncStream.makeStream(of: KeyframePacket.self, bufferingPolicy: .unbounded)
        captureStream = captures.stream
        captureContinuation = captures.continuation
        super.init()
    }

    deinit {
        metricsContinuation.finish()
        captureContinuation.finish()
    }

    // MARK: Lifecycle（メインスレッドから呼ぶ）

    func start() {
        sessionQueue.async { [self] in
            if !isConfigured { configureSession() }
            if !session.isRunning { session.startRunning() }
        }
        startMotion()
    }

    /// セッションとモーションを止める（撮影ステップの状態は保持）
    func stop() {
        sessionQueue.async { [self] in
            if session.isRunning { session.stopRunning() }
        }
        motionManager.stopDeviceMotionUpdates()
    }

    // MARK: Capture control（任意スレッド）

    /// ステップの撮影条件をセットし、自動撮影を有効化する
    func arm(step: CaptureStep, index: Int) {
        withState {
            $0.step = step
            $0.stepIndex = index
            $0.armed = true
            $0.manualRequested = false
        }
    }

    func disarm() {
        withState {
            $0.armed = false
            $0.manualRequested = false
        }
    }

    /// 次のフレームを条件に関係なくキャプチャする（手動シャッター）
    func requestManualCapture() {
        withState {
            if $0.armed { $0.manualRequested = true }
        }
    }

    func setSharpnessScale(_ scale: Double) {
        withState { $0.sharpnessScale = max(1, scale) }
    }

    /// レンズを切り替える。非対応機種では広角にフォールバックし、実際に使われたレンズを返す。
    @discardableResult
    func setLens(_ requested: LensMode, focusNear: Bool) async -> LensMode {
        await withCheckedContinuation { continuation in
            sessionQueue.async { [self] in
                if !isConfigured { configureSession() }
                continuation.resume(returning: applyLens(requested, focusNear: focusNear))
            }
        }
    }

    // MARK: Session configuration（sessionQueue）

    private func configureSession() {
        isConfigured = true

        session.beginConfiguration()
        session.sessionPreset = session.canSetSessionPreset(.hd1920x1080) ? .hd1920x1080 : .high

        videoOutput.alwaysDiscardsLateVideoFrames = true   // 遅延フレームは捨てる（メモリ圧迫・遅延防止）
        videoOutput.videoSettings = [
            // Y プレーン = そのままグレースケールとして使える
            kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_420YpCbCr8BiPlanarFullRange
        ]
        videoOutput.setSampleBufferDelegate(self, queue: videoQueue)
        if session.canAddOutput(videoOutput) {
            session.addOutput(videoOutput)
        }
        session.commitConfiguration()

        _ = applyLens(.wide, focusNear: false)
    }

    private func applyLens(_ requested: LensMode, focusNear: Bool) -> LensMode {
        let wide = AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: .back)
        let ultra = AVCaptureDevice.default(.builtInUltraWideCamera, for: .video, position: .back)

        var mode: LensMode
        let target: AVCaptureDevice?
        if requested == .ultraWide, let ultra {
            target = ultra
            mode = .ultraWide
        } else {
            target = wide   // 単眼機・超広角非搭載機はここにフォールバック
            mode = .wide
        }
        guard let device = target else {
            print("[Camera] 背面カメラが見つかりません（シミュレータでは動作しません）")
            return withState { $0.lens }
        }

        if currentInput?.device.uniqueID != device.uniqueID {
            do {
                let newInput = try AVCaptureDeviceInput(device: device)
                session.beginConfiguration()
                if let old = currentInput { session.removeInput(old) }
                if session.canAddInput(newInput) {
                    session.addInput(newInput)
                    currentInput = newInput
                } else if let old = currentInput, session.canAddInput(old) {
                    session.addInput(old)   // 切替失敗 → 元に戻す
                    mode = old.device.deviceType == .builtInUltraWideCamera ? .ultraWide : .wide
                }
                session.sessionPreset = session.canSetSessionPreset(.hd1920x1080) ? .hd1920x1080 : .high
                session.commitConfiguration()
            } catch {
                print("[Camera] 入力の作成に失敗: \(error)")
                return withState { $0.lens }
            }
        }

        guard let active = currentInput?.device else { return mode }
        configureFocus(active, near: focusNear)

        let adjustable = active.isFocusModeSupported(.continuousAutoFocus)
            || active.isFocusModeSupported(.autoFocus)
        withState {
            $0.device = active
            $0.lens = mode
            $0.focusAdjustable = adjustable   // 固定焦点レンズでは「近接」判定をスキップする
        }
        return mode
    }

    /// 中央 AF/AE。near = true の場合は AF 探索範囲を近距離に制限（近接フォーカス制御）
    private func configureFocus(_ device: AVCaptureDevice, near: Bool) {
        do {
            try device.lockForConfiguration()
            defer { device.unlockForConfiguration() }

            let center = CGPoint(x: 0.5, y: 0.5)
            if device.isFocusPointOfInterestSupported {
                device.focusPointOfInterest = center
            }
            if device.isAutoFocusRangeRestrictionSupported {
                device.autoFocusRangeRestriction = near ? .near : .none
            }
            if device.isFocusModeSupported(.continuousAutoFocus) {
                device.focusMode = .continuousAutoFocus
            }
            if device.isExposurePointOfInterestSupported {
                device.exposurePointOfInterest = center
            }
            if device.isExposureModeSupported(.continuousAutoExposure) {
                device.exposureMode = .continuousAutoExposure
            }
        } catch {
            print("[Camera] lockForConfiguration 失敗: \(error)")
        }
    }

    // MARK: Motion（メインスレッド）

    private func startMotion() {
        guard motionManager.isDeviceMotionAvailable, !motionManager.isDeviceMotionActive else { return }
        motionManager.deviceMotionUpdateInterval = 1.0 / 30.0
        motionManager.startDeviceMotionUpdates(to: motionQueue) { [weak self] motion, _ in
            guard let self, let gravity = motion?.gravity else { return }
            // 背面カメラの光軸はデバイス座標の -Z 方向。
            // 上向きベクトル (-g) と光軸 (0,0,-1) の内積 = g.z → 仰角 = asin(g.z)
            // 端末を縦/横どちらに持っても成り立つ。-90: 真下, 0: 水平, +90: 真上
            let elevation = asin(max(-1, min(1, gravity.z))) * 180 / .pi
            self.withState { $0.elevation = elevation }
        }
    }

    // MARK: Frame processing（videoQueue・同期）

    private func process(_ pixelBuffer: CVPixelBuffer) {
        let snapshot = withState { $0 }
        let now = CACurrentMediaTime()

        // 1. ブレ・ピント評価
        let variance = analyzer.laplacianVariance(of: pixelBuffer) ?? 0
        let rawScore = Self.sharpnessScore(variance: variance, scale: snapshot.sharpnessScale)
        smoothedSharpness = smoothedSharpness * 0.7 + rawScore * 0.3   // EMA でチラつき抑制

        // 2. 条件判定
        let lensPosition: Float? = snapshot.device?.lensPosition
        var metrics = FrameMetrics()
        metrics.sharpness = smoothedSharpness
        metrics.laplacianVariance = variance
        metrics.elevation = snapshot.elevation
        metrics.lensPosition = lensPosition
        metrics.isArmed = snapshot.armed

        if let step = snapshot.step {
            metrics.isSharp = smoothedSharpness >= step.sharpnessThreshold

            if let range = step.elevationRange {
                metrics.isAngleOK = snapshot.elevation.map { range.contains($0) } ?? false
            } else {
                metrics.isAngleOK = true
            }

            if step.requiresNear, snapshot.focusAdjustable, let lensPosition {
                metrics.isNear = lensPosition <= Self.nearLensPositionThreshold
            } else {
                metrics.isNear = true
            }
        }

        // 3. 一定時間の継続判定
        if snapshot.armed, metrics.allSatisfied, let step = snapshot.step {
            let start = holdStart ?? now
            holdStart = start
            metrics.holdProgress = min(1, (now - start) / max(0.01, step.holdDuration))
        } else {
            holdStart = nil
        }

        // 4. 自動 / 手動キャプチャ
        let threshold = snapshot.step?.sharpnessThreshold ?? 1
        let autoTrigger = metrics.holdProgress >= 1 && rawScore >= threshold * 0.9   // 撮る瞬間のフレーム自体もシャープであること
        if snapshot.armed, let step = snapshot.step, snapshot.manualRequested || autoTrigger {
            if claimCapture() {
                if let jpeg = makeJPEG(from: pixelBuffer) {
                    let packet = KeyframePacket(
                        id: UUID(),
                        step: step,
                        stepIndex: snapshot.stepIndex,
                        jpegData: jpeg,
                        pitchDegrees: snapshot.elevation,
                        sharpness: smoothedSharpness,
                        laplacianVariance: variance,
                        lens: snapshot.lens,
                        isManual: snapshot.manualRequested && !autoTrigger,
                        timestamp: Date()
                    )
                    captureContinuation.yield(packet)
                    metrics.isArmed = false
                } else {
                    withState { $0.armed = true }   // JPEG 化失敗 → 再試行できるように戻す
                }
            }
            holdStart = nil
        }

        metricsContinuation.yield(metrics)
        // ここで関数を抜けると pixelBuffer への参照はすべて消え、プールへ返却される
    }

    /// 二重撮影防止：armed を原子的に下ろせたフレームだけが撮影する
    private func claimCapture() -> Bool {
        withState { state -> Bool in
            guard state.armed else { return false }
            state.armed = false
            state.manualRequested = false
            return true
        }
    }

    /// 同期的に JPEG Data へ変換（CIImage は render 完了後に破棄され、バッファを保持し続けない）
    private func makeJPEG(from pixelBuffer: CVPixelBuffer) -> Data? {
        // 背面カメラのバッファは横向き → 縦持ち表示に合わせて 90° 回転
        let image = CIImage(cvPixelBuffer: pixelBuffer).oriented(.right)
        guard let colorSpace = CGColorSpace(name: CGColorSpace.sRGB) else { return nil }
        let quality = CIImageRepresentationOption(rawValue: kCGImageDestinationLossyCompressionQuality as String)
        return ciContext.jpegRepresentation(of: image, colorSpace: colorSpace, options: [quality: 0.85])
    }

    static func sharpnessScore(variance: Double, scale: Double) -> Double {
        1 - exp(-variance / max(1, scale))
    }
}

// MARK: - AVCaptureVideoDataOutputSampleBufferDelegate

extension CameraManager: AVCaptureVideoDataOutputSampleBufferDelegate {
    func captureOutput(_ output: AVCaptureOutput,
                       didOutput sampleBuffer: CMSampleBuffer,
                       from connection: AVCaptureConnection) {
        guard let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
        process(pixelBuffer)
    }
}

// MARK: - SharpnessAnalyzer (vImage)

/// 中央 ROI の輝度を縮小 → ラプラシアン畳み込み → 応答の分散 を計算する。
/// 作業バッファは初期化時に一度だけ確保し、毎フレーム使い回す（videoQueue 専用）。
final class SharpnessAnalyzer {
    private let side: Int
    private let roiRatio: Double
    private var scaled: vImage_Buffer       // Planar8  side x side
    private var floatSource: vImage_Buffer  // PlanarF  side x side
    private var laplacian: vImage_Buffer    // PlanarF  side x side
    private let kernel: [Float] = [
        0,  1, 0,
        1, -4, 1,
        0,  1, 0,
    ]

    /// - Parameters:
    ///   - side: 解析解像度（256 程度で十分。小さいほど高速）
    ///   - roiRatio: 短辺に対する中央 ROI の割合（画面のレティクル枠と一致させる）
    init(side: Int = 256, roiRatio: Double = 0.6) {
        self.side = side
        self.roiRatio = roiRatio
        do {
            scaled = try vImage_Buffer(width: side, height: side, bitsPerPixel: 8)
            floatSource = try vImage_Buffer(width: side, height: side, bitsPerPixel: 32)
            laplacian = try vImage_Buffer(width: side, height: side, bitsPerPixel: 32)
        } catch {
            fatalError("vImage バッファの確保に失敗: \(error)")
        }
    }

    deinit {
        scaled.free()
        floatSource.free()
        laplacian.free()
    }

    func laplacianVariance(of pixelBuffer: CVPixelBuffer) -> Double? {
        CVPixelBufferLockBaseAddress(pixelBuffer, .readOnly)
        defer { CVPixelBufferUnlockBaseAddress(pixelBuffer, .readOnly) }

        // 420YpCbCr8BiPlanar の plane 0 (Y) = グレースケール画像
        guard CVPixelBufferIsPlanar(pixelBuffer),
              let base = CVPixelBufferGetBaseAddressOfPlane(pixelBuffer, 0) else { return nil }
        let width = CVPixelBufferGetWidthOfPlane(pixelBuffer, 0)
        let height = CVPixelBufferGetHeightOfPlane(pixelBuffer, 0)
        let rowBytes = CVPixelBufferGetBytesPerRowOfPlane(pixelBuffer, 0)

        // 中央の正方形 ROI（コピーせずポインタオフセットで参照）
        let crop = Int(Double(min(width, height)) * roiRatio)
        guard crop >= 16 else { return nil }
        let x0 = (width - crop) / 2
        let y0 = (height - crop) / 2
        var source = vImage_Buffer(
            data: base.advanced(by: y0 * rowBytes + x0),
            height: vImagePixelCount(crop),
            width: vImagePixelCount(crop),
            rowBytes: rowBytes
        )

        // 1. 縮小
        guard vImageScale_Planar8(&source, &scaled, nil, vImage_Flags(kvImageNoFlags)) == kvImageNoError else {
            return nil
        }
        // 2. Float 化（0...255）
        guard vImageConvert_Planar8toPlanarF(&scaled, &floatSource, 255, 0,
                                             vImage_Flags(kvImageNoFlags)) == kvImageNoError else {
            return nil
        }
        // 3. ラプラシアン（負値を保持するため PlanarF で畳み込む）
        let error = kernel.withUnsafeBufferPointer { k in
            vImageConvolve_PlanarF(&floatSource, &laplacian, nil, 0, 0,
                                   k.baseAddress!, 3, 3, 0, vImage_Flags(kvImageEdgeExtend))
        }
        guard error == kvImageNoError else { return nil }

        // 4. 分散 = E[x^2] - E[x]^2（rowBytes のパディングを考慮して行ごとに集計）
        var sum: Float = 0
        var sumSquares: Float = 0
        let n = vDSP_Length(side)
        for row in 0..<side {
            let rowPointer = laplacian.data
                .advanced(by: row * laplacian.rowBytes)
                .assumingMemoryBound(to: Float.self)
            var rowSum: Float = 0
            var rowSquares: Float = 0
            vDSP_sve(rowPointer, 1, &rowSum, n)
            vDSP_svesq(rowPointer, 1, &rowSquares, n)
            sum += rowSum
            sumSquares += rowSquares
        }
        let count = Float(side * side)
        let mean = sum / count
        return Double(max(0, sumSquares / count - mean * mean))
    }
}
