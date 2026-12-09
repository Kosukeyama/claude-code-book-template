//
//  IdentificationEngine.swift
//  PlantScannerPoC
//
//  キーフレームを受け取り、次の撮影指示 (GuidanceCommand) を AsyncStream で返す Actor。
//  推論の中身は InferenceBackend プロトコルに切り出してあり、
//  PoC では MockInferenceBackend（1 秒待機 + ダミーのベイズ更新）を使う。
//  本番では VLM 通信 / 検索表ベースのベイズ更新 / 期待情報利得による次ステップ選択を
//  実装した Backend に差し替える。
//

import Foundation

// MARK: - 差し替えポイント

protocol InferenceBackend: Sendable {
    /// 事前分布（候補種と確率）
    func initialCandidates() async -> [SpeciesCandidate]

    /// 1 枚のキーフレームで事後分布を更新し、次に撮るべきステップを決める。
    /// - Returns: nextStep が nil なら同定終了
    func update(prior: [SpeciesCandidate],
                with packet: KeyframePacket,
                history: [KeyframePacket],
                remainingSteps: [CaptureStep]) async throws -> InferenceOutput
}

struct InferenceOutput: Sendable {
    /// 確率の降順
    let posterior: [SpeciesCandidate]
    let nextStep: CaptureStep?
}

// MARK: - Engine

actor IdentificationEngine {

    /// UI / カメラ層が購読する誘導コマンド
    nonisolated let guidance: AsyncStream<GuidanceCommand>
    private let continuation: AsyncStream<GuidanceCommand>.Continuation

    private let backend: any InferenceBackend
    private let plan: [CaptureStep]

    private var remaining: [CaptureStep] = []
    private var history: [KeyframePacket] = []
    private var posterior: [SpeciesCandidate] = []
    private var isProcessing = false
    /// start() のたびに更新し、古いセッションの推論結果を破棄する
    private var generation = 0

    init(backend: any InferenceBackend = MockInferenceBackend(),
         plan: [CaptureStep] = CaptureStep.defaultPlan) {
        let pair = AsyncStream.makeStream(of: GuidanceCommand.self, bufferingPolicy: .unbounded)
        guidance = pair.stream
        continuation = pair.continuation
        self.backend = backend
        self.plan = plan
    }

    deinit {
        continuation.finish()
    }

    /// 新しいスキャンを開始し、最初の撮影指示を流す
    func start() async {
        generation += 1
        let current = generation
        history = []
        remaining = plan
        isProcessing = false

        let prior = await backend.initialCandidates()
        guard current == generation else { return }
        posterior = prior

        guard !remaining.isEmpty else {
            continuation.yield(.finished(IdentificationResult(candidates: posterior, keyframeCount: 0)))
            return
        }
        let first = remaining.removeFirst()
        continuation.yield(.capture(step: first, index: 0, total: plan.count, confidence: nil))
    }

    /// キーフレームを投入する。推論完了後に次の GuidanceCommand が guidance に流れる
    func submit(_ packet: KeyframePacket) async {
        guard !isProcessing else { return }   // Actor 再入（await 中の二重投入）対策
        isProcessing = true
        let current = generation
        history.append(packet)

        do {
            let output = try await backend.update(prior: posterior,
                                                  with: packet,
                                                  history: history,
                                                  remainingSteps: remaining)
            guard current == generation else { return }
            isProcessing = false
            posterior = output.posterior

            if let next = output.nextStep, let index = remaining.firstIndex(of: next) {
                remaining.remove(at: index)
                continuation.yield(.capture(step: next,
                                            index: history.count,
                                            total: plan.count,
                                            confidence: posterior.first?.probability))
            } else {
                continuation.yield(.finished(IdentificationResult(candidates: posterior,
                                                                  keyframeCount: history.count)))
            }
        } catch {
            guard current == generation else { return }
            isProcessing = false
            // 失敗したら同じステップを撮り直してもらう
            history.removeLast()
            continuation.yield(.capture(step: packet.step,
                                        index: history.count,
                                        total: plan.count,
                                        confidence: posterior.first?.probability))
        }
    }
}

// MARK: - Mock backend

/// 1 秒待機して、ステップごとの固定尤度でダミーのベイズ更新を行うモック。
/// 本番ではここを「VLM で形質を抽出 → 検索表の尤度でベイズ更新 → 期待情報利得最大のステップを選択」に置き換える。
struct MockInferenceBackend: InferenceBackend {
    var latency: Duration = .seconds(1)
    /// 最有力候補がこの確率を超えたら残りのステップを省略して終了
    var stopConfidence: Double = 0.97

    private static let species: [SpeciesCandidate] = [
        SpeciesCandidate(name: "ソメイヨシノ", scientificName: "Cerasus × yedoensis", probability: 0),
        SpeciesCandidate(name: "ヤマザクラ", scientificName: "Cerasus jamasakura", probability: 0),
        SpeciesCandidate(name: "ウメ", scientificName: "Prunus mume", probability: 0),
        SpeciesCandidate(name: "モモ", scientificName: "Prunus persica", probability: 0),
        SpeciesCandidate(name: "アンズ", scientificName: "Prunus armeniaca", probability: 0),
    ]

    /// P(観測 | 種) のダミー値（ステップ別）
    private static let likelihoods: [CaptureStepKind: [String: Double]] = [
        .overview: [
            "Cerasus × yedoensis": 0.30, "Cerasus jamasakura": 0.25, "Prunus mume": 0.20,
            "Prunus persica": 0.15, "Prunus armeniaca": 0.10,
        ],
        .leafUnderside: [
            "Cerasus × yedoensis": 0.40, "Cerasus jamasakura": 0.20, "Prunus mume": 0.15,
            "Prunus persica": 0.15, "Prunus armeniaca": 0.10,
        ],
        .macro: [
            "Cerasus × yedoensis": 0.50, "Cerasus jamasakura": 0.15, "Prunus mume": 0.10,
            "Prunus persica": 0.15, "Prunus armeniaca": 0.10,
        ],
    ]

    func initialCandidates() async -> [SpeciesCandidate] {
        let p = 1.0 / Double(Self.species.count)
        return Self.species.map { candidate in
            var c = candidate
            c.probability = p
            return c
        }
    }

    func update(prior: [SpeciesCandidate],
                with packet: KeyframePacket,
                history: [KeyframePacket],
                remainingSteps: [CaptureStep]) async throws -> InferenceOutput {
        // VLM 通信の代わりの待機
        try await Task.sleep(for: latency)

        let table = Self.likelihoods[packet.step.kind] ?? [:]
        // 画質が低いほど証拠を弱める（尤度を sharpness で焼き戻す）
        let weight = 0.5 + 0.5 * min(max(packet.sharpness, 0), 1)

        var updated = prior.map { candidate -> SpeciesCandidate in
            var c = candidate
            let likelihood = table[c.scientificName] ?? 0.2
            c.probability *= pow(likelihood, weight) * Double.random(in: 0.9 ... 1.1)
            return c
        }
        let total = updated.reduce(0) { $0 + $1.probability }
        if total > 0 {
            for i in updated.indices { updated[i].probability /= total }
        }
        updated.sort { $0.probability > $1.probability }

        // 本来は remainingSteps の各候補について期待情報利得 (現在のエントロピー - 期待事後エントロピー)
        // を計算して最大のものを選ぶ。モックでは予定順に返す。
        let confident = (updated.first?.probability ?? 0) >= stopConfidence
        let next = confident ? nil : remainingSteps.first
        return InferenceOutput(posterior: updated, nextStep: next)
    }
}
