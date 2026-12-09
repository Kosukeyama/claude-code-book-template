//
//  ScannerView.swift
//  PlantScannerPoC
//
//  カメラプレビュー + リアルタイムオーバーレイ（ピントゲージ / 角度インジケータ / レティクル）
//  + 撮影ステップ誘導 + 結果画面。
//  ScannerViewModel (@MainActor) がカメラ層・エンジン層の AsyncStream を購読して UI 状態に変換する。
//

import AVFoundation
import SwiftUI
import UIKit

// MARK: - ViewModel

struct CapturedKeyframe: Identifiable {
    let packet: KeyframePacket
    var thumbnail: UIImage?

    var id: UUID { packet.id }
}

@MainActor
final class ScannerViewModel: ObservableObject {
    enum Phase: Equatable {
        case preparing, scanning, analyzing, finished, permissionDenied
    }

    @Published private(set) var phase: Phase = .preparing
    @Published private(set) var metrics = FrameMetrics.empty
    @Published private(set) var currentStep: CaptureStep?
    @Published private(set) var stepIndex = 0
    @Published private(set) var totalSteps = 0
    @Published private(set) var confidence: Double?
    @Published private(set) var keyframes: [CapturedKeyframe] = []
    @Published private(set) var candidates: [SpeciesCandidate] = []
    @Published private(set) var lens: LensMode = .wide
    @Published private(set) var showFlash = false
    @Published var showDebug = false
    @Published var sharpnessScale: Double = CameraManager.defaultSharpnessScale {
        didSet { camera.setSharpnessScale(sharpnessScale) }
    }

    let camera = CameraManager()
    let isUltraWideAvailable = CameraManager.isUltraWideAvailable
    private let engine: IdentificationEngine

    private var listeners: [Task<Void, Never>] = []
    private var wasHolding = false
    private let successHaptic = UINotificationFeedbackGenerator()
    private let tickHaptic = UIImpactFeedbackGenerator(style: .light)

    init(engine: IdentificationEngine = IdentificationEngine()) {
        self.engine = engine
    }

    // MARK: Lifecycle

    func start() async {
        guard phase == .preparing else { return }
        guard await requestCameraPermission() else {
            phase = .permissionDenied
            return
        }
        bindStreamsIfNeeded()
        successHaptic.prepare()
        tickHaptic.prepare()
        camera.start()
        await engine.start()
    }

    func restart() async {
        keyframes = []
        candidates = []
        confidence = nil
        currentStep = nil
        metrics = .empty
        phase = .preparing
        await start()
    }

    func handleScenePhase(_ scenePhase: ScenePhase) {
        switch scenePhase {
        case .active:
            if phase == .scanning || phase == .analyzing { camera.start() }
        case .background:
            camera.stop()
        default:
            break
        }
    }

    // MARK: User actions

    func manualCapture() {
        guard phase == .scanning else { return }
        camera.requestManualCapture()
    }

    func toggleLens() {
        let next: LensMode = lens == .wide ? .ultraWide : .wide
        let near = currentStep?.prefersNearFocus ?? false
        Task {
            lens = await camera.setLens(next, focusNear: near)
        }
    }

    // MARK: Derived UI text

    var hint: String {
        guard let step = currentStep else { return "" }
        if phase == .analyzing { return "撮影OK！ 解析しています…" }
        if !metrics.isAngleOK, let range = step.elevationRange {
            guard let elevation = metrics.elevation else { return "姿勢センサーを取得中…" }
            return elevation < range.lowerBound
                ? "カメラをもう少し上に向けてください ↑"
                : "カメラをもう少し下に向けてください ↓"
        }
        if !metrics.isNear { return "被写体にもっと近づいてください" }
        if !metrics.isSharp { return "ピントが合うまで静止してください" }
        return "そのままキープ…"
    }

    // MARK: Stream handling

    private func bindStreamsIfNeeded() {
        guard listeners.isEmpty else { return }
        let camera = camera
        let engine = engine
        listeners = [
            Task { [weak self] in
                for await metrics in camera.metricsStream {
                    self?.handleMetrics(metrics)
                }
            },
            Task { [weak self] in
                for await packet in camera.captureStream {
                    self?.handleCapture(packet)
                }
            },
            Task { [weak self] in
                for await command in engine.guidance {
                    await self?.apply(command)
                }
            },
        ]
    }

    private func handleMetrics(_ newMetrics: FrameMetrics) {
        metrics = newMetrics
        // 条件が揃った瞬間に軽いハプティクス（「そのまま」の合図）
        let holding = newMetrics.holdProgress > 0
        if holding && !wasHolding && phase == .scanning {
            tickHaptic.impactOccurred()
        }
        wasHolding = holding
    }

    private func handleCapture(_ packet: KeyframePacket) {
        successHaptic.notificationOccurred(.success)
        successHaptic.prepare()
        flash()
        phase = .analyzing
        keyframes.append(CapturedKeyframe(packet: packet, thumbnail: nil))

        // サムネイル生成（デコードはバックグラウンド）
        Task { [weak self] in
            let thumbnail = await UIImage(data: packet.jpegData)?
                .byPreparingThumbnail(ofSize: CGSize(width: 180, height: 320))
            guard let self, let index = self.keyframes.firstIndex(where: { $0.id == packet.id }) else { return }
            self.keyframes[index].thumbnail = thumbnail
        }

        // エンジンへ投入（結果は guidance ストリームで返ってくる）
        let engine = engine
        Task {
            await engine.submit(packet)
        }
    }

    private func apply(_ command: GuidanceCommand) async {
        switch command {
        case let .capture(step, index, total, confidence):
            currentStep = step
            stepIndex = index
            totalSteps = total
            if let confidence { self.confidence = confidence }
            lens = await camera.setLens(step.preferredLens, focusNear: step.prefersNearFocus)
            camera.arm(step: step, index: index)
            phase = .scanning

        case let .finished(result):
            candidates = result.candidates
            confidence = result.top?.probability
            currentStep = nil
            camera.disarm()
            camera.stop()
            phase = .finished
        }
    }

    private func flash() {
        withAnimation(.easeIn(duration: 0.05)) { showFlash = true }
        Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(120))
            withAnimation(.easeOut(duration: 0.3)) { self?.showFlash = false }
        }
    }

    private func requestCameraPermission() async -> Bool {
        switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .authorized: return true
        case .notDetermined: return await AVCaptureDevice.requestAccess(for: .video)
        default: return false
        }
    }
}

// MARK: - Root view

struct ScannerView: View {
    @StateObject private var model = ScannerViewModel()
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        ZStack {
            switch model.phase {
            case .finished:
                ResultView(model: model)
            case .permissionDenied:
                PermissionDeniedView()
            case .preparing, .scanning, .analyzing:
                scanner
            }
        }
        .task { await model.start() }
        .onChange(of: scenePhase) { _, newPhase in
            model.handleScenePhase(newPhase)
        }
    }

    // MARK: Scanner

    private var scanner: some View {
        ZStack {
            Color.black.ignoresSafeArea()

            CameraPreview(session: model.camera.session)
                .ignoresSafeArea()

            // レティクル：解析 ROI（バッファ短辺の 60% の中央正方形）と同じ位置・大きさに描く
            GeometryReader { geo in
                // hd1920x1080 を縦持ち aspectFill で表示した時の倍率
                let scale = max(geo.size.width / 1080, geo.size.height / 1920)
                let side = 1080 * 0.6 * scale
                ReticleView(metrics: model.metrics, isAnalyzing: model.phase == .analyzing)
                    .frame(width: side, height: side)
                    .position(x: geo.size.width / 2, y: geo.size.height / 2)
            }
            .ignoresSafeArea()
            .allowsHitTesting(false)

            Color.white
                .opacity(model.showFlash ? 0.85 : 0)
                .ignoresSafeArea()
                .allowsHitTesting(false)

            HStack {
                Spacer()
                AngleGauge(elevation: model.metrics.elevation,
                           target: model.currentStep?.elevationRange,
                           isOK: model.metrics.isAngleOK)
                    .frame(height: 240)
                    .padding(.trailing, 6)
            }

            VStack(spacing: 12) {
                topBar
                Spacer()
                bottomPanel
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
        }
        .foregroundStyle(.white)
    }

    private var topBar: some View {
        HStack(spacing: 10) {
            HStack(spacing: 6) {
                ForEach(0..<max(model.totalSteps, 1), id: \.self) { i in
                    Capsule()
                        .fill(i < model.keyframes.count ? Color.green
                              : (i == model.stepIndex ? Color.white : Color.white.opacity(0.3)))
                        .frame(width: 22, height: 6)
                }
            }
            if let confidence = model.confidence {
                Text("確信度 \(Int((confidence * 100).rounded()))%")
                    .font(.caption.bold().monospacedDigit())
                    .padding(.horizontal, 8)
                    .padding(.vertical, 4)
                    .background(Color.black.opacity(0.4), in: Capsule())
            }
            Spacer()
            Button {
                model.showDebug.toggle()
            } label: {
                Image(systemName: "ladybug")
                    .frame(width: 36, height: 36)
                    .background(Color.black.opacity(0.4), in: Circle())
            }
            if model.isUltraWideAvailable {
                Button {
                    model.toggleLens()
                } label: {
                    Text(model.lens.shortLabel)
                        .font(.caption.bold())
                        .frame(width: 44, height: 36)
                        .background(Color.black.opacity(0.4), in: Capsule())
                }
            }
        }
    }

    private var bottomPanel: some View {
        let m = model.metrics
        return VStack(spacing: 10) {
            if let step = model.currentStep {
                VStack(alignment: .leading, spacing: 4) {
                    Label("\(model.stepIndex + 1)/\(max(model.totalSteps, 1)): \(step.title)",
                          systemImage: step.symbolName)
                        .font(.headline)
                    Text(step.instruction)
                        .font(.caption)
                        .opacity(0.85)
                    Text(model.hint)
                        .font(.subheadline.bold())
                        .foregroundStyle(m.allSatisfied || model.phase == .analyzing ? Color.green : Color.yellow)
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                HStack(spacing: 6) {
                    ConditionChip(title: "ピント", ok: m.isSharp)
                    ConditionChip(title: "角度", ok: m.isAngleOK)
                    if step.requiresNear {
                        ConditionChip(title: "近接", ok: m.isNear)
                    }
                    Spacer()
                }

                SharpnessGauge(value: m.sharpness, threshold: step.sharpnessThreshold)
            } else {
                HStack(spacing: 8) {
                    ProgressView().tint(.white)
                    Text("カメラを準備しています…")
                }
            }

            if model.showDebug {
                debugPanel
            }

            Button {
                model.manualCapture()
            } label: {
                ZStack {
                    Circle().stroke(Color.white, lineWidth: 4).frame(width: 68, height: 68)
                    Circle().fill(Color.white).frame(width: 54, height: 54)
                }
            }
            .disabled(model.phase != .scanning)
            .opacity(model.phase == .scanning ? 1 : 0.4)
            .accessibilityLabel("手動で撮影")
        }
        .padding(14)
        .background(Color.black.opacity(0.5), in: RoundedRectangle(cornerRadius: 20))
    }

    private var debugPanel: some View {
        let m = model.metrics
        let elevation = m.elevation.map { String(format: "%.1f°", $0) } ?? "--"
        let lensPosition = m.lensPosition.map { String(format: "%.2f", $0) } ?? "--"
        return VStack(alignment: .leading, spacing: 4) {
            Text(String(format: "Laplacian分散 %.1f / スコア %.2f / 保持 %.0f%%",
                        m.laplacianVariance, m.sharpness, m.holdProgress * 100))
            Text("仰角 \(elevation) / lensPosition \(lensPosition)")
            Text("レンズ \(model.lens.label)")
            HStack {
                Text("判定の厳しさ k=\(Int(model.sharpnessScale))")
                Slider(value: $model.sharpnessScale, in: 20 ... 600)
            }
        }
        .font(.caption2.monospaced())
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(8)
        .background(Color.black.opacity(0.4), in: RoundedRectangle(cornerRadius: 10))
    }
}

// MARK: - Camera preview

struct CameraPreview: UIViewRepresentable {
    let session: AVCaptureSession

    func makeUIView(context: Context) -> PreviewView {
        let view = PreviewView()
        view.backgroundColor = .black
        view.previewLayer.session = session
        view.previewLayer.videoGravity = .resizeAspectFill
        return view
    }

    func updateUIView(_ uiView: PreviewView, context: Context) {}
}

final class PreviewView: UIView {
    override class var layerClass: AnyClass { AVCaptureVideoPreviewLayer.self }

    var previewLayer: AVCaptureVideoPreviewLayer {
        // layerClass を上書きしているので必ず成功する
        layer as! AVCaptureVideoPreviewLayer
    }
}

// MARK: - Overlay components

struct ReticleView: View {
    let metrics: FrameMetrics
    let isAnalyzing: Bool

    private var color: Color {
        if metrics.allSatisfied { return .green }
        if metrics.isSharp || metrics.isAngleOK { return .yellow }
        return .white
    }

    var body: some View {
        ZStack {
            RoundedRectangle(cornerRadius: 28)
                .stroke(color.opacity(0.9),
                        style: StrokeStyle(lineWidth: 3, dash: metrics.allSatisfied ? [] : [12, 8]))
            // 自動撮影までの保持プログレス（Face ID 登録風）
            RoundedRectangle(cornerRadius: 28)
                .trim(from: 0, to: metrics.holdProgress)
                .stroke(Color.green, style: StrokeStyle(lineWidth: 7, lineCap: .round))
            if isAnalyzing {
                VStack(spacing: 8) {
                    ProgressView().tint(.white)
                    Text("解析中…").font(.subheadline.bold())
                }
                .padding(16)
                .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 14))
            }
        }
        .animation(.easeOut(duration: 0.15), value: metrics.holdProgress)
        .animation(.easeOut(duration: 0.2), value: metrics.allSatisfied)
    }
}

struct SharpnessGauge: View {
    let value: Double
    let threshold: Double

    /// 0 → 赤, 閾値 → 緑
    private var color: Color {
        let ratio = min(max(value / max(threshold, 0.01), 0), 1)
        return Color(hue: 0.33 * ratio, saturation: 0.85, brightness: 0.95)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                Label("ピント", systemImage: "camera.metering.center.weighted")
                Spacer()
                Text("\(Int((value * 100).rounded()))").monospacedDigit()
            }
            .font(.caption.bold())

            GeometryReader { geo in
                ZStack(alignment: .leading) {
                    Capsule().fill(Color.white.opacity(0.2))
                    Capsule()
                        .fill(color)
                        .frame(width: geo.size.width * min(max(value, 0), 1))
                    Rectangle()
                        .fill(Color.white)
                        .frame(width: 2, height: geo.size.height + 6)
                        .offset(x: geo.size.width * threshold - 1)
                }
            }
            .frame(height: 10)
            .animation(.linear(duration: 0.1), value: value)
        }
    }
}

struct AngleGauge: View {
    let elevation: Double?
    let target: ClosedRange<Double>?
    let isOK: Bool

    var body: some View {
        VStack(spacing: 6) {
            Image(systemName: "arrow.up").font(.caption2.bold())
            GeometryReader { geo in
                let h = geo.size.height
                ZStack(alignment: .top) {
                    Capsule().fill(Color.white.opacity(0.18))
                    if let target {
                        RoundedRectangle(cornerRadius: 6)
                            .fill(Color.green.opacity(0.45))
                            .frame(height: y(target.lowerBound, h) - y(target.upperBound, h))
                            .offset(y: y(target.upperBound, h))
                    }
                    Rectangle()   // 水平線（仰角 0°）
                        .fill(Color.white.opacity(0.7))
                        .frame(height: 1)
                        .offset(y: h / 2)
                    if let elevation {
                        Circle()
                            .fill(isOK ? Color.green : Color.orange)
                            .overlay(Circle().stroke(Color.white, lineWidth: 2))
                            .frame(width: 20, height: 20)
                            .offset(y: y(elevation, h) - 10)
                            .animation(.linear(duration: 0.1), value: elevation)
                    }
                }
                .frame(width: geo.size.width)
            }
            .frame(width: 20)
            Image(systemName: "arrow.down").font(.caption2.bold())
            Text(elevation.map { "\(Int($0.rounded()))°" } ?? "--")
                .font(.caption2.bold().monospacedDigit())
        }
        .padding(.vertical, 10)
        .frame(width: 46)
        .background(Color.black.opacity(0.35), in: Capsule())
    }

    /// +90°（真上）を上端、-90°（真下）を下端にマッピング
    private func y(_ degrees: Double, _ height: CGFloat) -> CGFloat {
        CGFloat((90 - min(max(degrees, -90), 90)) / 180) * height
    }
}

struct ConditionChip: View {
    let title: String
    let ok: Bool

    var body: some View {
        Label(title, systemImage: ok ? "checkmark.circle.fill" : "circle")
            .font(.caption.bold())
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .background(ok ? Color.green.opacity(0.85) : Color.white.opacity(0.2), in: Capsule())
    }
}

// MARK: - Result

struct ResultView: View {
    @ObservedObject var model: ScannerViewModel

    var body: some View {
        NavigationStack {
            List {
                Section("推定結果（モック）") {
                    ForEach(model.candidates) { candidate in
                        VStack(alignment: .leading, spacing: 6) {
                            HStack {
                                VStack(alignment: .leading) {
                                    Text(candidate.name).font(.headline)
                                    Text(candidate.scientificName)
                                        .font(.caption).italic()
                                        .foregroundStyle(.secondary)
                                }
                                Spacer()
                                Text(candidate.probability, format: .percent.precision(.fractionLength(1)))
                                    .monospacedDigit()
                            }
                            ProgressView(value: candidate.probability)
                        }
                    }
                }

                Section("キーフレーム（\(model.keyframes.count)枚）") {
                    ForEach(model.keyframes) { keyframe in
                        KeyframeRow(keyframe: keyframe)
                    }
                }
            }
            .navigationTitle("撮影完了")
            .safeAreaInset(edge: .bottom) {
                Button {
                    Task { await model.restart() }
                } label: {
                    Label("もう一度スキャン", systemImage: "arrow.clockwise")
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.large)
                .padding()
            }
        }
    }
}

struct KeyframeRow: View {
    let keyframe: CapturedKeyframe

    var body: some View {
        let p = keyframe.packet
        let pitch = p.pitchDegrees.map { String(format: "%.0f°", $0) } ?? "--"
        let size = ByteCountFormatter.string(fromByteCount: Int64(p.jpegData.count), countStyle: .file)
        let detail = "仰角 \(pitch) / ピント \(Int((p.sharpness * 100).rounded())) / \(size)"
        HStack(spacing: 12) {
            Group {
                if let thumbnail = keyframe.thumbnail {
                    Image(uiImage: thumbnail).resizable().scaledToFill()
                } else {
                    Color.gray.opacity(0.3)
                }
            }
            .frame(width: 60, height: 80)
            .clipShape(RoundedRectangle(cornerRadius: 8))

            VStack(alignment: .leading, spacing: 3) {
                Text("\(p.stepIndex + 1). \(p.step.title)")
                    .font(.subheadline.bold())
                    .lineLimit(2)
                Text(detail)
                    .font(.caption.monospacedDigit())
                HStack(spacing: 4) {
                    Text(p.lens.label)
                    Text("·")
                    Text(p.isManual ? "手動" : "自動")
                    Text("·")
                    Text(p.timestamp, format: .dateTime.hour().minute().second())
                }
                .font(.caption2)
                .foregroundStyle(.secondary)
            }
        }
    }
}

// MARK: - Permission

struct PermissionDeniedView: View {
    @Environment(\.openURL) private var openURL

    var body: some View {
        VStack(spacing: 16) {
            Image(systemName: "camera.fill").font(.largeTitle)
            Text("カメラへのアクセスが許可されていません")
                .font(.headline)
            Text("設定アプリでカメラの使用を許可してください。")
                .font(.subheadline)
                .foregroundStyle(.secondary)
            Button("設定を開く") {
                if let url = URL(string: UIApplication.openSettingsURLString) {
                    openURL(url)
                }
            }
            .buttonStyle(.borderedProminent)
        }
        .padding()
    }
}

#Preview {
    ResultView(model: ScannerViewModel())
}
