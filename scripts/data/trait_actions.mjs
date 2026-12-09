// 観測アクション（形質）の定義。species_traits.json の actions の元データ。
//
// - part         : 観測部位。ユーザーが「この部位は見えない」を押すと、同じ part の未実施アクションはすべて除外される
// - capture_mode : overview（全体を俯瞰）| underside（下から見上げ）| macro（接写）| manual（撮影せず手動回答のみ）
// - target_pitch_deg : カメラ光軸の仰角の許容範囲 [min, max]（度）。null = 角度不問
//                      -90 = 真下（俯瞰）, 0 = 水平, +90 = 真上（見上げ）
// - cost         : 観測の手間（EIG から λ·cost を差し引く。単位はビット相当）
// - outcomes     : 観測結果の候補。worker/src/actions.js の outcomes と id・順序が一致している必要がある（テストで検証）
//
// ※ Worker（VLM プロンプト）側にも同じ actionId / outcome id の許可リストがある。変更時は両方を更新すること。

export const TRAIT_ACTIONS = [
  {
    id: 'flower_color',
    label: '花の色',
    part: 'flower',
    capture_mode: 'overview',
    target_pitch_deg: [-80, -10],
    cost: 0.1,
    instruction: '花がよく見えるように、上から花を枠に収めてください',
    question: '花の色はどれに近いですか？',
    outcomes: [
      { id: 'yellow', label: '黄色' },
      { id: 'white', label: '白色' },
      { id: 'blue_violet', label: '青〜青紫' },
      { id: 'purple_pink', label: '紫〜紅紫・ピンク・赤' },
      { id: 'green_inconspicuous', label: '緑色・褐色など目立たない' },
    ],
  },
  {
    id: 'flower_structure',
    label: '花のつくり',
    part: 'flower',
    capture_mode: 'macro',
    target_pitch_deg: null,
    cost: 0.2,
    instruction: '1つの花（花の集まり）に数 cm まで近づいて、形がわかるように映してください',
    question: '花のつくりはどれに近いですか？',
    outcomes: [
      { id: 'composite_head', label: 'たくさんの細い花びらが円く集まる（タンポポ・キク型）' },
      { id: 'radial_4_5', label: '同じ形の花びらが4〜5枚、放射状に並ぶ' },
      { id: 'bilateral', label: '左右対称（唇形・蝶形・ツユクサ型など）' },
      { id: 'dense_cluster', label: 'ごく小さな花が穂・球・傘状に密集する' },
      { id: 'reduced_or_bracts', label: '花びらがない／目立たない（白いのは苞など）' },
    ],
  },
  {
    id: 'involucre_reflexed',
    label: '総苞（花の付け根）の反り返り',
    part: 'flower',
    capture_mode: 'macro',
    target_pitch_deg: [-30, 45],
    cost: 0.3,
    instruction: '花の真横〜少し下から、花の付け根の緑色の部分（総苞）に近づいてください',
    question: '花のすぐ下の緑色の葉のような部分（総苞片）はどうなっていますか？',
    outcomes: [
      { id: 'reflexed', label: '外側が下向きに反り返っている' },
      { id: 'appressed', label: '反り返らず、花に沿ってぴったり付いている' },
      { id: 'not_applicable', label: 'タンポポ・キク型の花ではない／該当しない' },
    ],
  },
  {
    id: 'growth_habit',
    label: '草姿（生え方）',
    part: 'whole',
    capture_mode: 'overview',
    target_pitch_deg: [-75, -15],
    cost: 0.1,
    instruction: '少し離れて、植物全体の生え方がわかるように上から映してください',
    question: '植物全体の生え方はどれに近いですか？',
    outcomes: [
      { id: 'rosette', label: '地面に放射状に葉を広げる（ロゼット）' },
      { id: 'erect', label: '茎が立ち上がる' },
      { id: 'creeping', label: '地面を這って広がる' },
      { id: 'climbing', label: 'つる性（巻きひげなどで絡みつく）' },
    ],
  },
  {
    id: 'leaf_shape',
    label: '葉の形',
    part: 'leaf',
    capture_mode: 'overview',
    target_pitch_deg: [-85, -20],
    cost: 0.1,
    instruction: '葉を1〜2枚、真上から枠いっぱいに映してください',
    question: '葉の形はどれに近いですか？',
    outcomes: [
      { id: 'pinnately_lobed', label: '縁が羽のように深く切れ込む' },
      { id: 'palmate_or_trifoliate', label: '手のひら状に裂ける／小葉が3〜5枚' },
      { id: 'pinnately_compound', label: '小さな葉が軸の左右に並ぶ（羽状複葉）' },
      { id: 'simple_entire', label: '切れ込みのない1枚の葉（卵形・ハート形・丸いなど）' },
      { id: 'linear', label: '細長い線形〜披針形' },
    ],
  },
  {
    id: 'leaf_underside_hairs',
    label: '葉の裏の毛',
    part: 'leaf',
    capture_mode: 'underside',
    target_pitch_deg: [15, 85],
    cost: 0.3,
    instruction: '葉の下にカメラを入れて見上げ、葉の裏に近づいてください',
    question: '葉の裏はどうなっていますか？',
    outcomes: [
      { id: 'white_woolly', label: '白い綿毛が密生して白っぽい' },
      { id: 'sparse_hairs', label: '毛がまばらにある' },
      { id: 'glabrous', label: '毛がない（つるっとしている）' },
    ],
  },
  {
    id: 'stem_cross_section',
    label: '茎の断面',
    part: 'stem',
    capture_mode: 'macro',
    target_pitch_deg: null,
    cost: 0.3,
    instruction: '茎に数 cm まで近づき、茎の形（角ばっているか）がわかるように映してください',
    question: '茎の断面（形）はどれに近いですか？（指でつまんで転がすとわかります）',
    outcomes: [
      { id: 'round', label: '丸い' },
      { id: 'square', label: '四角い' },
      { id: 'angled', label: '角（稜）がある・三角っぽい' },
      { id: 'no_stem', label: '茎がない（葉と花茎が根元から直接出る）' },
    ],
  },
  {
    id: 'stem_hair_pattern',
    label: '茎の毛',
    part: 'stem',
    capture_mode: 'macro',
    target_pitch_deg: null,
    cost: 0.3,
    instruction: '茎に数 cm まで近づき、毛の生え方がわかるように映してください',
    question: '茎の毛はどうなっていますか？',
    outcomes: [
      { id: 'dense', label: '全体に毛が多い' },
      { id: 'sparse', label: '毛がまばら' },
      { id: 'single_line', label: '片側に1列だけ毛がある' },
      { id: 'glabrous', label: '毛がない' },
    ],
  },
  {
    id: 'leaf_clasping_stem',
    label: '葉の付け根（茎を抱くか）',
    part: 'leaf',
    capture_mode: 'macro',
    target_pitch_deg: [-40, 40],
    cost: 0.25,
    instruction: '茎に付いている葉の付け根に、横から近づいてください',
    question: '茎に付く葉の付け根はどうなっていますか？',
    outcomes: [
      { id: 'clasping', label: '葉の基部が茎を包む・抱く' },
      { id: 'not_clasping', label: '抱かない（柄がある・茎に付くだけ）' },
      { id: 'no_stem_leaves', label: '茎に葉がない（根元にしか葉がない）' },
    ],
  },
  {
    id: 'plant_odor',
    label: '匂い',
    part: 'odor',
    capture_mode: 'manual',      // VLM では判定できないため手動回答のみ
    target_pitch_deg: null,
    cost: 0.15,
    instruction: '葉を1枚だけ指で軽くこすって匂いを確かめてください（かぶれやすい方・手袋がない場合は「確認しない」を選んでください）',
    question: '葉をこすったときの匂いは？',
    outcomes: [
      { id: 'strong_distinct', label: '独特の強い匂い・香りがある' },
      { id: 'onion_like', label: 'ネギ・ニラのような匂い' },
      { id: 'none', label: '特に匂いはない' },
    ],
  },
];

/** 部位ごとの「見えない／確認しない」ボタンのラベル */
export const PART_SKIP_LABELS = {
  flower: '花が見えない・咲いていない',
  leaf: '葉が見えない',
  stem: '茎が見えない',
  whole: '全体が映せない',
  odor: '匂いは確認しない',
};
