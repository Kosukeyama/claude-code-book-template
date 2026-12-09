#!/usr/bin/env node
/**
 * 参照データセット構築スクリプト（Node.js 18+ 標準機能のみ・追加パッケージ不要）
 *
 *   node scripts/build_reference_dataset.mjs [options]
 *
 * 出力:
 *   web-poc/reference_dataset.json … 種ごとの分類階層・分類基準・類似種との見分け方・参照写真メタデータ
 *   web-poc/species_traits.json    … 観測アクション定義と、種×形質の条件付き確率 P(Y_a | S)
 *
 * データの流れ:
 *   scripts/data/species_seed.mjs（手作業キュレーション：分類基準・形質プロファイル）
 *   scripts/data/trait_actions.mjs（観測アクション定義）
 *     + GBIF Species API      … 科・属・usageKey（分類階層）
 *     + iNaturalist API       … Research Grade 観察のオープンライセンス写真（URL・ライセンス・クレジット）
 *     + Wikimedia Commons API … iNaturalist で不足した場合の補完（任意）
 *
 * ライセンス方針:
 *   - 写真単位で cc0 / cc-by / cc-by-sa のみ採用（all-rights-reserved・NC・ND は除外）
 *   - 画像バイナリはダウンロードしない。検証済み URL と出典メタデータだけを JSON に保存する
 *   - 観察地点（place_guess・座標）は保存しない
 *
 * オプション:
 *   --offline          ネットワークに接続しない（既存 JSON の写真・分類階層を引き継ぎ、形質データだけ再生成）
 *   --only=id1,id2     指定した種 ID だけ写真を再取得（他は既存データを引き継ぐ）
 *   --max-photos=3     1 種あたりの写真枚数（既定 3）
 *   --delay=1100       API リクエスト間隔 ms（既定 1100。iNaturalist の推奨は 1 req/s 以下）
 *   --no-commons       Wikimedia Commons による補完をしない
 *   --no-verify        画像 URL の HEAD 検証をしない
 *   --out-dir=web-poc  出力先
 */

import { readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { SPECIES_SEED } from './data/species_seed.mjs';
import { TRAIT_ACTIONS } from './data/trait_actions.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');

// ---------------------------------------------------------------------------
// 設定
// ---------------------------------------------------------------------------

/** オープンライセンス（商用・再配布可）のみ許可 */
const ALLOWED_LICENSES = Object.freeze({
  cc0: { name: 'CC0', url: 'https://creativecommons.org/publicdomain/zero/1.0/' },
  'cc-by': { name: 'CC BY', url: 'https://creativecommons.org/licenses/by/4.0/' },
  'cc-by-sa': { name: 'CC BY-SA', url: 'https://creativecommons.org/licenses/by-sa/4.0/' },
});

/** 画像ホストの許可リスト（web-poc/index.html の CSP img-src と一致させる。テストで検証） */
export const ALLOWED_IMAGE_HOSTS = Object.freeze([
  'inaturalist-open-data.s3.amazonaws.com',
  'static.inaturalist.org',
  'upload.wikimedia.org',
]);

/** 観測ノイズ ε：P(y|s) = (1-ε)·profile(y) + ε/K（誤観測・個体差に対する頑健性。0 確率を作らない） */
const OBSERVATION_NOISE = 0.08;

const INAT_API = 'https://api.inaturalist.org/v1';
const GBIF_API = 'https://api.gbif.org/v1';
const COMMONS_API = 'https://commons.wikimedia.org/w/api.php';
const JAPAN_PLACE_ID = 6737;   // iNaturalist の place_id（日本）
// 個人情報を含めない汎用 User-Agent
const USER_AGENT = 'plant-scanner-poc-dataset-builder/1.0 (open-source educational project)';

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const opts = {
    offline: false,
    only: null,
    maxPhotos: 3,
    delay: 1100,
    commons: true,
    verify: true,
    outDir: join(ROOT, 'web-poc'),
  };
  for (const arg of argv) {
    if (arg === '--offline') opts.offline = true;
    else if (arg === '--no-commons') opts.commons = false;
    else if (arg === '--no-verify') opts.verify = false;
    else if (arg.startsWith('--only=')) opts.only = new Set(arg.slice(7).split(',').filter(Boolean));
    else if (arg.startsWith('--max-photos=')) opts.maxPhotos = Math.max(1, Math.min(10, Number(arg.slice(13)) || 3));
    else if (arg.startsWith('--delay=')) opts.delay = Math.max(500, Number(arg.slice(8)) || 1100);
    else if (arg.startsWith('--out-dir=')) opts.outDir = resolve(ROOT, arg.slice(10));
    else if (arg === '--help' || arg === '-h') {
      console.log(readUsage());
      process.exit(0);
    } else {
      throw new Error(`不明なオプション: ${arg}`);
    }
  }
  return opts;
}

function readUsage() {
  return 'usage: node scripts/build_reference_dataset.mjs [--offline] [--only=id,...] [--max-photos=3] [--delay=1100] [--no-commons] [--no-verify] [--out-dir=web-poc]';
}

// ---------------------------------------------------------------------------
// HTTP（レート制限・リトライ付き）
// ---------------------------------------------------------------------------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let lastRequestAt = 0;

async function politeFetch(url, { delay, method = 'GET', accept = 'application/json' } = {}) {
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    const wait = lastRequestAt + delay - Date.now();
    if (wait > 0) await sleep(wait);
    lastRequestAt = Date.now();

    let res;
    try {
      res = await fetch(url, {
        method,
        headers: { 'User-Agent': USER_AGENT, Accept: accept },
        signal: AbortSignal.timeout(20000),
        redirect: 'follow',
      });
    } catch (err) {
      if (attempt === 4) throw err;
      await sleep(delay * 2 ** attempt);
      continue;
    }
    if (res.status === 429 || res.status >= 500) {
      if (attempt === 4) throw new Error(`HTTP ${res.status} ${url}`);
      const retryAfter = Number(res.headers.get('retry-after')) || 0;
      await sleep(Math.max(retryAfter * 1000, delay * 2 ** attempt));
      continue;
    }
    return res;
  }
  throw new Error(`unreachable ${url}`);
}

async function getJSON(url, delay) {
  const res = await politeFetch(url, { delay });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
  return res.json();
}

// ---------------------------------------------------------------------------
// 形質データ（species_traits.json）
// ---------------------------------------------------------------------------

/** profile（outcome id → 相対重み）を条件付き確率ベクトルへ変換 */
export function profileToLikelihood(profile, outcomes, noise = OBSERVATION_NOISE) {
  const K = outcomes.length;
  const raw = outcomes.map((o) => Math.max(0, Number(profile?.[o.id] ?? 0)));
  const total = raw.reduce((a, b) => a + b, 0);
  const base = total > 0 ? raw.map((v) => v / total) : raw.map(() => 1 / K);
  const vec = base.map((p) => (1 - noise) * p + noise / K);
  // 小数 4 桁に丸め、最大要素で丸め誤差を吸収して和を 1 にする
  const rounded = vec.map((v) => Math.round(v * 10000) / 10000);
  const diff = Math.round((1 - rounded.reduce((a, b) => a + b, 0)) * 10000) / 10000;
  const maxIndex = rounded.indexOf(Math.max(...rounded));
  rounded[maxIndex] = Math.round((rounded[maxIndex] + diff) * 10000) / 10000;
  return rounded;
}

function validateSeed() {
  const errors = [];
  const ids = new Set();
  const actionMap = new Map(TRAIT_ACTIONS.map((a) => [a.id, a]));
  if (TRAIT_ACTIONS.length !== 10) errors.push(`観測アクションは 10 個必要です（現在 ${TRAIT_ACTIONS.length}）`);
  for (const sp of SPECIES_SEED) {
    if (ids.has(sp.id)) errors.push(`種 ID が重複: ${sp.id}`);
    ids.add(sp.id);
    for (const action of TRAIT_ACTIONS) {
      const profile = sp.profile?.[action.id];
      if (!profile) { errors.push(`${sp.id}: profile.${action.id} がありません`); continue; }
      for (const key of Object.keys(profile)) {
        if (!action.outcomes.some((o) => o.id === key)) errors.push(`${sp.id}: ${action.id} に存在しない outcome "${key}"`);
      }
    }
    for (const key of Object.keys(sp.profile || {})) {
      if (!actionMap.has(key)) errors.push(`${sp.id}: 未定義のアクション "${key}"`);
    }
    if (!sp.flowering_months?.length || sp.flowering_months.some((m) => m < 1 || m > 12)) {
      errors.push(`${sp.id}: flowering_months が不正`);
    }
  }
  if (SPECIES_SEED.length !== 30) errors.push(`種は 30 種必要です（現在 ${SPECIES_SEED.length}）`);
  if (errors.length) throw new Error(`シードデータの検証に失敗:\n- ${errors.join('\n- ')}`);
}

function buildSpeciesTraits() {
  const likelihoods = {};
  for (const sp of SPECIES_SEED) {
    likelihoods[sp.id] = {};
    for (const action of TRAIT_ACTIONS) {
      likelihoods[sp.id][action.id] = profileToLikelihood(sp.profile[action.id], action.outcomes);
    }
  }
  return {
    schema_version: 1,
    description: '観測アクション（形質）の定義と、種ごとの条件付き確率 P(観測結果 | 種)。各ベクトルの和は 1。図鑑の典型形質に観測ノイズを加えた PoC 用の主観確率。',
    observation_noise: OBSERVATION_NOISE,
    actions: TRAIT_ACTIONS.map((a) => ({
      id: a.id,
      label: a.label,
      part: a.part,
      capture_mode: a.capture_mode,
      target_pitch_deg: a.target_pitch_deg,
      cost: a.cost,
      instruction: a.instruction,
      question: a.question,
      outcomes: a.outcomes,
    })),
    species_order: SPECIES_SEED.map((s) => s.id),
    likelihoods,
  };
}

// ---------------------------------------------------------------------------
// 分類階層（GBIF）
// ---------------------------------------------------------------------------

async function fetchTaxonomy(sp, opts) {
  for (const name of [sp.scientific_name, ...sp.inat_names]) {
    const url = `${GBIF_API}/species/match?kingdom=Plantae&name=${encodeURIComponent(name)}`;
    try {
      const d = await getJSON(url, opts.delay);
      if (d.matchType && d.matchType !== 'NONE' && d.family) {
        return {
          family: d.family,
          genus: d.genus ?? null,
          gbif_usage_key: d.acceptedUsageKey ?? d.usageKey ?? null,
          gbif_match_type: d.matchType,
        };
      }
    } catch (err) {
      console.warn(`  [GBIF] ${name}: ${err.message}`);
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// 参照写真（iNaturalist）
// ---------------------------------------------------------------------------

function isAllowedImageUrl(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && ALLOWED_IMAGE_HOSTS.includes(u.hostname);
  } catch {
    return false;
  }
}

async function resolveInatTaxon(sp, opts) {
  for (const name of sp.inat_names) {
    const url = `${INAT_API}/taxa?q=${encodeURIComponent(name)}&is_active=true&per_page=10`;
    const d = await getJSON(url, opts.delay);
    const exact = d.results?.find((t) => t.name?.toLowerCase() === name.toLowerCase());
    if (exact) return { id: exact.id, name: exact.name, rank: exact.rank };
  }
  return null;
}

function inatPhotoRecord(obs, photo, taxonName) {
  const license = ALLOWED_LICENSES[photo.license_code];
  const base = photo.url; // .../square.jpg
  if (!license || typeof base !== 'string' || !/\/square\.(jpe?g|png)$/i.test(base)) return null;
  const imageUrl = base.replace(/\/square\.(\w+)$/i, '/medium.$1');
  const thumbUrl = base.replace(/\/square\.(\w+)$/i, '/small.$1');
  if (!isAllowedImageUrl(imageUrl) || !isAllowedImageUrl(thumbUrl)) return null;
  const creator = (obs.user?.name || obs.user?.login || '').trim().slice(0, 100);
  return {
    source: 'iNaturalist',
    image_url: imageUrl,
    thumbnail_url: thumbUrl,
    license: license.name,
    license_code: photo.license_code,
    license_url: license.url,
    attribution: String(photo.attribution || `(c) ${creator}`).slice(0, 200),
    creator,
    source_url: `https://www.inaturalist.org/observations/${Number(obs.id)}`,
    observation_taxon: taxonName,
    quality_grade: obs.quality_grade,
    observed_on: obs.observed_on ?? null,
  };
}

async function fetchInatPhotos(sp, taxon, opts) {
  const photos = [];
  const seenUsers = new Set();
  const seenObs = new Set();
  const licenses = Object.keys(ALLOWED_LICENSES).join(',');
  const queries = [
    `taxon_id=${taxon.id}&place_id=${JAPAN_PLACE_ID}`, // まず日本国内の観察
    `taxon_id=${taxon.id}`,                            // 不足時は全世界
  ];
  for (const q of queries) {
    if (photos.length >= opts.maxPhotos) break;
    const url = `${INAT_API}/observations?${q}&quality_grade=research&photos=true`
      + `&photo_license=${licenses}&order_by=votes&per_page=30`;
    const d = await getJSON(url, opts.delay);
    for (const obs of d.results ?? []) {
      if (photos.length >= opts.maxPhotos) break;
      if (seenObs.has(obs.id) || obs.quality_grade !== 'research') continue;
      const userKey = obs.user?.id ?? obs.user?.login;
      if (seenUsers.has(userKey)) continue; // 撮影者を分散させる
      const photo = (obs.photos ?? []).find((p) => ALLOWED_LICENSES[p.license_code] && !p.hidden && !(p.flags?.length));
      if (!photo) continue;
      const record = inatPhotoRecord(obs, photo, obs.taxon?.name ?? taxon.name);
      if (!record) continue;
      seenObs.add(obs.id);
      seenUsers.add(userKey);
      photos.push(record);
    }
  }
  return photos;
}

// ---------------------------------------------------------------------------
// 参照写真（Wikimedia Commons：補完用）
// ---------------------------------------------------------------------------

/** HTML を含むクレジット文字列を素のテキストへ（JSON に HTML を入れない） */
function stripHtml(value) {
  return String(value ?? '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

/** トラッキング用クエリ（utm_* など）を除去 */
function stripQuery(url) {
  try {
    const u = new URL(url);
    u.search = '';
    u.hash = '';
    return u.href;
  } catch {
    return null;
  }
}

/** http の URL を https に揃える（UI は https のリンクしか表示しない） */
function toHttps(url) {
  if (!url) return null;
  return url.replace(/^http:\/\//i, 'https://');
}

function normalizeCommonsLicense(shortName) {
  const s = String(shortName || '').toLowerCase().replace(/\s+/g, ' ').trim();
  if (s === 'cc0' || s.startsWith('cc0 ') || s.startsWith('cc-zero')) return 'cc0';
  if (/^cc by-sa \d/.test(s) || /^cc-by-sa-\d/.test(s)) return 'cc-by-sa';
  if (/^cc by \d/.test(s) || /^cc-by-\d/.test(s)) return 'cc-by';
  return null; // パブリックドメイン表記・GFDL・NC/ND などは採用しない
}

async function fetchCommonsPhotos(sp, needed, opts) {
  const params = new URLSearchParams({
    action: 'query',
    format: 'json',
    generator: 'search',
    gsrsearch: `"${sp.scientific_name.replace(/ (var|subsp)\. .*/, '')}" filetype:bitmap`,
    gsrnamespace: '6',
    gsrlimit: '15',
    prop: 'imageinfo',
    iiprop: 'url|extmetadata|mime',
    iiurlwidth: '640',
  });
  const d = await getJSON(`${COMMONS_API}?${params}`, opts.delay);
  const pages = Object.values(d.query?.pages ?? {});
  const photos = [];
  for (const page of pages) {
    if (photos.length >= needed) break;
    const info = page.imageinfo?.[0];
    if (!info || !/^image\/(jpeg|png)$/.test(info.mime)) continue;
    const meta = info.extmetadata ?? {};
    const code = normalizeCommonsLicense(meta.LicenseShortName?.value);
    if (!code) continue;
    const thumb = stripQuery(info.thumburl);
    const full = thumb; // 640px 版を表示用に使う（原寸は巨大なことがある）
    if (!isAllowedImageUrl(thumb) || !isAllowedImageUrl(full)) continue;
    const creator = stripHtml(meta.Artist?.value).slice(0, 100) || '不明';
    const license = ALLOWED_LICENSES[code];
    photos.push({
      source: 'Wikimedia Commons',
      image_url: full,
      thumbnail_url: thumb,
      license: stripHtml(meta.LicenseShortName?.value) || license.name,
      license_code: code,
      license_url: toHttps(stripHtml(meta.LicenseUrl?.value)) || license.url,
      attribution: `${creator} / Wikimedia Commons (${stripHtml(meta.LicenseShortName?.value) || license.name})`.slice(0, 200),
      creator,
      source_url: info.descriptionurl,
      observation_taxon: sp.scientific_name,
      quality_grade: null,
      observed_on: null,
    });
  }
  return photos;
}

async function verifyImage(url, opts) {
  try {
    const res = await politeFetch(url, { delay: Math.min(opts.delay, 500), method: 'HEAD', accept: 'image/*' });
    return res.ok && /^image\//.test(res.headers.get('content-type') || '');
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

async function loadExisting(path) {
  if (!existsSync(path)) return new Map();
  try {
    const json = JSON.parse(await readFile(path, 'utf8'));
    return new Map((json.species ?? []).map((s) => [s.id, s]));
  } catch {
    return new Map();
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  validateSeed();

  const datasetPath = join(opts.outDir, 'reference_dataset.json');
  const traitsPath = join(opts.outDir, 'species_traits.json');
  const existing = await loadExisting(datasetPath);

  const species = [];
  for (const [index, sp] of SPECIES_SEED.entries()) {
    const prev = existing.get(sp.id);
    const refresh = !opts.offline && (!opts.only || opts.only.has(sp.id));
    process.stdout.write(`[${index + 1}/${SPECIES_SEED.length}] ${sp.japanese_name} (${sp.scientific_name}) `);

    let taxonomy = prev?.taxonomy ?? {
      family: null, family_ja: sp.family_ja, genus: sp.scientific_name.split(' ')[0], gbif_usage_key: null, inat_taxon_id: null,
    };
    let photos = prev?.reference_photos ?? [];

    if (refresh) {
      const gbif = await fetchTaxonomy(sp, opts);
      const taxon = await resolveInatTaxon(sp, opts).catch((err) => { console.warn(`\n  [iNat taxa] ${err.message}`); return null; });
      taxonomy = {
        family: gbif?.family ?? taxonomy.family,
        family_ja: sp.family_ja,
        genus: gbif?.genus ?? taxonomy.genus,
        gbif_usage_key: gbif?.gbif_usage_key ?? taxonomy.gbif_usage_key,
        inat_taxon_id: taxon?.id ?? taxonomy.inat_taxon_id,
      };

      let fresh = [];
      if (taxon) {
        fresh = await fetchInatPhotos(sp, taxon, opts).catch((err) => { console.warn(`\n  [iNat obs] ${err.message}`); return []; });
      }
      if (opts.commons && fresh.length < opts.maxPhotos) {
        const more = await fetchCommonsPhotos(sp, opts.maxPhotos - fresh.length, opts)
          .catch((err) => { console.warn(`\n  [Commons] ${err.message}`); return []; });
        fresh = fresh.concat(more);
      }
      if (opts.verify) {
        const verified = [];
        for (const p of fresh) {
          if (await verifyImage(p.thumbnail_url, opts)) verified.push(p);
          else console.warn(`\n  [verify] 除外: ${p.thumbnail_url}`);
        }
        fresh = verified;
      }
      // 取得に失敗した場合は既存の写真を残す
      if (fresh.length) photos = fresh;
    }

    console.log(`→ 写真 ${photos.length} 枚${refresh ? '' : '（既存を維持）'}`);
    species.push({
      id: sp.id,
      japanese_name: sp.japanese_name,
      scientific_name: sp.scientific_name,
      taxonomy,
      origin: sp.origin,
      diagnostic_traits: sp.diagnostic_traits,
      key_feature: sp.key_feature,
      similar_species_diff: sp.similar_species_diff,
      habitat: sp.habitat,
      flowering_months: sp.flowering_months,
      caution_toxic_lookalike: sp.caution_toxic_lookalike,
      reference_photos: photos,
    });
  }

  const dataset = {
    schema_version: 1,
    generated_at: new Date().toISOString(),
    generator: 'scripts/build_reference_dataset.mjs',
    description: '日本の身近な野草 30 種の参照データ。分類基準は図鑑記載の要約（学習・観察用）。写真はオープンライセンスの外部 URL のみで、画像本体は含まない。',
    license_policy: {
      allowed_photo_licenses: Object.keys(ALLOWED_LICENSES),
      excluded: ['all-rights-reserved', 'cc-by-nc*', 'cc-by-nd*', 'public domain 表記（ライセンス不明確のため）'],
      note: '各写真の attribution と license を写真と一緒に必ず表示すること。',
    },
    allowed_image_hosts: ALLOWED_IMAGE_HOSTS,
    sources: [
      { name: 'iNaturalist', url: 'https://www.inaturalist.org/', usage: 'Research Grade 観察のオープンライセンス写真' },
      { name: 'GBIF Backbone Taxonomy', url: 'https://www.gbif.org/', usage: '科・属（分類階層）' },
      { name: 'Wikimedia Commons', url: 'https://commons.wikimedia.org/', usage: '写真の補完' },
    ],
    disclaimer: '本データの判定・記述は学習・観察用の参考情報です。野生植物の食用・薬用の判断には絶対に使用しないでください。',
    species,
  };

  await writeFile(datasetPath, `${JSON.stringify(dataset, null, 2)}\n`);
  await writeFile(traitsPath, `${JSON.stringify(buildSpeciesTraits(), null, 2)}\n`);
  const photoCount = species.reduce((n, s) => n + s.reference_photos.length, 0);
  console.log(`\n書き出し完了: ${datasetPath}（写真 ${photoCount} 枚） / ${traitsPath}`);
}

// テストから profileToLikelihood 等を import できるよう、直接実行時のみ main を動かす
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err.message || err);
    process.exit(1);
  });
}
