//
//  Models.swift
//  PlantScannerPoC
//
//  カメラ層 / UI層 / 推論エンジン層の間を流れる値型（すべて Sendable）。
//  CVPixelBuffer などの参照型・プール管理されたバッファはここには一切含めない。
//

import Foundation

// MARK: - レンズ

enum LensMode: String, Sendable, CaseIterable {
    case wide        // 標準広角 (1x)
    case ultraWide   // 超広角 (0.5x)。Pro 系ではマクロ撮影に使われるレンズ

    var label: String {
        switch self {
        case .wide: return "広角 1x"
        case .ultraWide: return "超広角 0.5x（マクロ）"
        }
    }

    var shortLabel: String {
        switch self {
        case .wide: return "1x"
        case .ultraWide: return "0.5x"
        }
    }
}

// MARK: - 撮影ステップ

enum CaptureStepKind: String, Sendable, Codable {
    case overview       // 全体
    case leafUnderside  // 葉の裏
    case macro          // 花・茎のマクロ
}

/// 1 回分の撮影指示と、その自動撮影条件。
struct CaptureStep: Sendable, Equatable, Identifiable {
    var id: CaptureStepKind { kind }

    let kind: CaptureStepKind
    let title: String
    let instruction: String
    let symbolName: String

    /// カメラ光軸の仰角の許容範囲（度）。
    /// -90 = 真下を向く（俯瞰）, 0 = 水平, +90 = 真上を向く（見上げ）。nil なら角度は問わない。
    let elevationRange: ClosedRange<Double>?
    /// 近接（マクロ距離）を要求するか。レンズ位置 (lensPosition) から推定する。
    let requiresNear: Bool
    /// このステップで使いたいレンズ（非対応機種では広角にフォールバック）
    let preferredLens: LensMode
    /// AF の探索範囲を近距離に制限するか（単眼機向けの近接フォーカス・フォールバック）
    let prefersNearFocus: Bool
    /// 平滑化済みシャープネススコア (0...1) の閾値
    let sharpnessThreshold: Double
    /// 条件を満たし続けるべき時間（秒）
    let holdDuration: TimeInterval
}

extension CaptureStep {
    static let overview = CaptureStep(
        kind: .overview,
        title: "植物の全体を映してください",
        instruction: "少し離れて、上から見下ろす角度（俯角 15〜75°）で全体を枠に収めます",
        symbolName: "leaf",
        elevationRange: -75 ... -15,
        requiresNear: false,
        preferredLens: .wide,
        prefersNearFocus: false,
        sharpnessThreshold: 0.55,
        holdDuration: 0.5
    )

    static let leafUnderside = CaptureStep(
        kind: .leafUnderside,
        title: "下からカメラを傾けて葉の裏を映してください",
        instruction: "葉の下にカメラを入れ、見上げる角度（仰角 15〜85°）にします",
        symbolName: "arrow.up.circle",
        elevationRange: 15 ... 85,
        requiresNear: false,
        preferredLens: .wide,
        prefersNearFocus: false,
        sharpnessThreshold: 0.45,   // 逆光で低コントラストになりやすいので少し甘め
        holdDuration: 0.5
    )

    static let macro = CaptureStep(
        kind: .macro,
        title: "花や茎に近づいてください（マクロ）",
        instruction: "数 cm まで近づき、花・茎・毛などの細部を枠いっぱいに映します",
        symbolName: "camera.macro",
        elevationRange: nil,
        requiresNear: true,
        preferredLens: .ultraWide,
        prefersNearFocus: true,
        sharpnessThreshold: 0.6,
        holdDuration: 0.5
    )

    static let defaultPlan: [CaptureStep] = [.overview, .leafUnderside, .macro]
}

// MARK: - フレーム解析結果（カメラ層 → UI、毎フレーム）

struct FrameMetrics: Sendable, Equatable {
    /// 平滑化済みシャープネススコア 0...1
    var sharpness: Double = 0
    /// ラプラシアン応答の分散（生値。閾値チューニング用）
    var laplacianVariance: Double = 0
    /// カメラ光軸の仰角（度）。センサー未取得時は nil
    var elevation: Double?
    /// AVCaptureDevice.lensPosition（0 = 最短, 1 = 無限遠）
    var lensPosition: Float?

    var isSharp = false
    var isAngleOK = false
    var isNear = false
    /// 条件成立の継続割合 0...1（1 で自動撮影）
    var holdProgress: Double = 0
    var isArmed = false

    var allSatisfied: Bool { isSharp && isAngleOK && isNear }

    static let empty = FrameMetrics()
}

// MARK: - キーフレーム（カメラ層 → エンジン）

struct KeyframePacket: Sendable, Identifiable {
    let id: UUID
    let step: CaptureStep
    let stepIndex: Int
    /// 同期処理内で JPEG 化済みのデータ（ピクセルバッファは保持しない）
    let jpegData: Data
    /// 撮影時のカメラ光軸の仰角（度）＝本 PoC における「ピッチ角」
    let pitchDegrees: Double?
    let sharpness: Double
    let laplacianVariance: Double
    let lens: LensMode
    let isManual: Bool
    let timestamp: Date
}

// MARK: - 推論結果 / 誘導コマンド（エンジン → UI・カメラ層）

struct SpeciesCandidate: Sendable, Equatable, Identifiable {
    let name: String
    let scientificName: String
    var probability: Double

    var id: String { scientificName }
}

struct IdentificationResult: Sendable, Equatable {
    let candidates: [SpeciesCandidate]   // 確率の降順
    let keyframeCount: Int

    var top: SpeciesCandidate? { candidates.first }
}

enum GuidanceCommand: Sendable, Equatable {
    /// 次に撮るべきステップ。confidence は現時点の最有力候補の事後確率
    case capture(step: CaptureStep, index: Int, total: Int, confidence: Double?)
    /// 同定終了
    case finished(IdentificationResult)
}
