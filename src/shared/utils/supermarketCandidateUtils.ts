/**
 * Browser-safe utilities for normalizing supermarket names, matching catalog entries,
 * generating ASCII slugs for Arabic/Latin names, and building pending catalog items
 * before database publishing.
 */

export interface SupermarketCatalogCandidate {
  id: string;
  name_en?: string | null;
  name_ar?: string | null;
  slug?: string | null;
  code?: string | null;
  is_active?: boolean;
  pendingCatalogCreation?: boolean;
}

export interface SupermarketSynonymEntry {
  slug: string;
  name_en: string;
  name_ar: string;
}

/**
 * Normalizes text for comparison across English and Arabic:
 * - Lowercases and trims
 * - Normalizes Arabic letter variants (أ|إ|آ|ٱ -> ا, ة -> ه, ى -> ي)
 * - Strips Arabic tashkeel (diacritics) and tatweel (ـ)
 * - Normalizes multiple spaces and punctuation
 */
export function normalizeEntityText(raw: string): string {
  if (!raw) return '';
  let text = String(raw).trim().toLowerCase();

  // Remove Arabic diacritics / tashkeel (\u064B to \u065F, \u0670)
  text = text.replace(/[\u064B-\u065F\u0670]/g, '');
  // Remove tatweel (\u0640)
  text = text.replace(/\u0640/g, '');

  // Normalize Arabic letters
  text = text.replace(/[أإآٱ]/g, 'ا');
  text = text.replace(/ة/g, 'ه');
  text = text.replace(/ى/g, 'ي');

  // Normalize unicode punctuation and hyphens
  text = text.replace(/[\u2010-\u2015\u2212]/g, '-');
  // Replace punctuation with spaces except hyphens
  text = text.replace(/[,._/\\()[\]{}'"`:;!?]/g, ' ');
  // Collapse whitespace
  text = text.replace(/\s+/g, ' ').trim();

  return text;
}

// Supermarket noise words in English and Arabic (Unicode-aware boundary)
const SUPERMARKET_NOISE_REGEX =
  /(?<![\p{L}\p{N}])(?:hypermarket|supermarket|hyper|super|markets|market|superstores|stores|store|company|co|llc|ksa|saudi|branch|هايبرماركت|هايبر\s*ماركت|هايبر|سوبرماركت|سوبر\s*ماركت|ماركت|أسواق|اسواق|سوق|متاجر|متجر|شركة|شركه|مؤسسة|مؤسسه|فرع|تخفيضات|عروض|مركز)(?![\p{L}\p{N}])/giu;

/**
 * Strips generic store noise words so slight variations never duplicate entries.
 */
export function stripSupermarketNoiseWords(text: string): string {
  const norm = normalizeEntityText(text);
  const stripped = norm.replace(SUPERMARKET_NOISE_REGEX, ' ').replace(/\s+/g, ' ').trim();
  return stripped || norm;
}

/**
 * Bilingual synonym dictionary for common Saudi supermarkets.
 */
export const SUPERMARKET_SYNONYMS: Record<string, SupermarketSynonymEntry> = {
  // Panda
  panda: { slug: 'panda', name_en: 'Panda', name_ar: 'بنده' },
  بنده: { slug: 'panda', name_en: 'Panda', name_ar: 'بنده' },
  'hyper panda': { slug: 'panda', name_en: 'Panda', name_ar: 'بنده' },
  'هايبر بنده': { slug: 'panda', name_en: 'Panda', name_ar: 'بنده' },
  'اسواق بنده': { slug: 'panda', name_en: 'Panda', name_ar: 'بنده' },
  'أسواق بنده': { slug: 'panda', name_en: 'Panda', name_ar: 'بنده' },
  'panda supermarket': { slug: 'panda', name_en: 'Panda', name_ar: 'بنده' },
  // Danube
  danube: { slug: 'danube', name_en: 'Danube', name_ar: 'الدانوب' },
  الدانوب: { slug: 'danube', name_en: 'Danube', name_ar: 'الدانوب' },
  دانوب: { slug: 'danube', name_en: 'Danube', name_ar: 'الدانوب' },
  // Othaim
  othaim: { slug: 'othaim', name_en: 'Othaim Markets', name_ar: 'أسواق العثيم' },
  العثيم: { slug: 'othaim', name_en: 'Othaim Markets', name_ar: 'أسواق العثيم' },
  عثيم: { slug: 'othaim', name_en: 'Othaim Markets', name_ar: 'أسواق العثيم' },
  // Carrefour
  carrefour: { slug: 'carrefour', name_en: 'Carrefour', name_ar: 'كارفور' },
  كارفور: { slug: 'carrefour', name_en: 'Carrefour', name_ar: 'كارفور' },
  // LuLu
  lulu: { slug: 'lulu', name_en: 'LuLu Hypermarket', name_ar: 'لولو هايبر ماركت' },
  لولو: { slug: 'lulu', name_en: 'LuLu Hypermarket', name_ar: 'لولو هايبر ماركت' },
  // BinDawood
  'bin-dawood': { slug: 'bin-dawood', name_en: 'BinDawood', name_ar: 'بن داود' },
  bindawood: { slug: 'bin-dawood', name_en: 'BinDawood', name_ar: 'بن داود' },
  'بن داود': { slug: 'bin-dawood', name_en: 'BinDawood', name_ar: 'بن داود' },
  'بن داوود': { slug: 'bin-dawood', name_en: 'BinDawood', name_ar: 'بن داود' },
  // Tamimi
  tamimi: { slug: 'tamimi', name_en: 'Tamimi Markets', name_ar: 'أسواق التميمي' },
  التميمي: { slug: 'tamimi', name_en: 'Tamimi Markets', name_ar: 'أسواق التميمي' },
  تميمي: { slug: 'tamimi', name_en: 'Tamimi Markets', name_ar: 'أسواق التميمي' },
  // Alwafa
  alwafa: { slug: 'alwafa', name_en: 'Hyper Alwafa', name_ar: 'هايبر الوفاء' },
  'al-wafa': { slug: 'alwafa', name_en: 'Hyper Alwafa', name_ar: 'هايبر الوفاء' },
  'al wafa': { slug: 'alwafa', name_en: 'Hyper Alwafa', name_ar: 'هايبر الوفاء' },
  wafa: { slug: 'alwafa', name_en: 'Hyper Alwafa', name_ar: 'هايبر الوفاء' },
  الوفاء: { slug: 'alwafa', name_en: 'Hyper Alwafa', name_ar: 'هايبر الوفاء' },
  وفاء: { slug: 'alwafa', name_en: 'Hyper Alwafa', name_ar: 'هايبر الوفاء' },
  // Nesto
  nesto: { slug: 'nesto', name_en: 'Nesto Hypermarket', name_ar: 'نستو هايبرماركت' },
  نستو: { slug: 'nesto', name_en: 'Nesto Hypermarket', name_ar: 'نستو هايبرماركت' },
  // Manuel
  manuel: { slug: 'manuel', name_en: 'Manuel Market', name_ar: 'مانويل' },
  مانويل: { slug: 'manuel', name_en: 'Manuel Market', name_ar: 'مانويل' },
  // Raya
  raya: { slug: 'raya', name_en: 'Al Raya Markets', name_ar: 'أسواق الراية' },
  الراية: { slug: 'raya', name_en: 'Al Raya Markets', name_ar: 'أسواق الراية' },
  رايه: { slug: 'raya', name_en: 'Al Raya Markets', name_ar: 'أسواق الراية' },
  // Farm
  farm: { slug: 'farm', name_en: 'Farm Superstores', name_ar: 'أسواق المزرعة' },
  المزرعة: { slug: 'farm', name_en: 'Farm Superstores', name_ar: 'أسواق المزرعة' },
  مزرعه: { slug: 'farm', name_en: 'Farm Superstores', name_ar: 'أسواق المزرعة' },
  // Al Ahlam
  'al-ahlam': { slug: 'al-ahlam', name_en: 'Al Ahlam', name_ar: 'الأحلام' },
  'al ahlam': { slug: 'al-ahlam', name_en: 'Al Ahlam', name_ar: 'الأحلام' },
  ahlam: { slug: 'al-ahlam', name_en: 'Al Ahlam', name_ar: 'الأحلام' },
  الاحلام: { slug: 'al-ahlam', name_en: 'Al Ahlam', name_ar: 'الأحلام' },
  الأحلام: { slug: 'al-ahlam', name_en: 'Al Ahlam', name_ar: 'الأحلام' },
  // Noori
  noori: { slug: 'noori', name_en: 'Noori Supermarket', name_ar: 'أسواق نوري' },
  'noori supermarket': { slug: 'noori', name_en: 'Noori Supermarket', name_ar: 'أسواق نوري' },
  نوري: { slug: 'noori', name_en: 'Noori Supermarket', name_ar: 'أسواق نوري' },
  'اسواق نوري': { slug: 'noori', name_en: 'Noori Supermarket', name_ar: 'أسواق نوري' },
  'أسواق نوري': { slug: 'noori', name_en: 'Noori Supermarket', name_ar: 'أسواق نوري' },
  // Dukan
  dukan: { slug: 'dukan', name_en: 'Dukan', name_ar: 'الدكان' },
  الدكان: { slug: 'dukan', name_en: 'Dukan', name_ar: 'الدكان' },
  دكان: { slug: 'dukan', name_en: 'Dukan', name_ar: 'الدكان' },
  'موقع الدكان': { slug: 'dukan', name_en: 'Dukan', name_ar: 'الدكان' },
  'اسواق الدكان': { slug: 'dukan', name_en: 'Dukan', name_ar: 'الدكان' },
  'أسواق الدكان': { slug: 'dukan', name_en: 'Dukan', name_ar: 'الدكان' },
  'متجر الدكان': { slug: 'dukan', name_en: 'Dukan', name_ar: 'الدكان' },
  // Al Nokhba Markets
  'al-nokhba': { slug: 'al-nokhba', name_en: 'Al Nokhba Markets', name_ar: 'أسواق النخبة' },
  'al nokhba': { slug: 'al-nokhba', name_en: 'Al Nokhba Markets', name_ar: 'أسواق النخبة' },
  nokhba: { slug: 'al-nokhba', name_en: 'Al Nokhba Markets', name_ar: 'أسواق النخبة' },
  nukhba: { slug: 'al-nokhba', name_en: 'Al Nokhba Markets', name_ar: 'أسواق النخبة' },
  'nukhba markets': { slug: 'al-nokhba', name_en: 'Al Nokhba Markets', name_ar: 'أسواق النخبة' },
  'al nokhba markets': { slug: 'al-nokhba', name_en: 'Al Nokhba Markets', name_ar: 'أسواق النخبة' },
  النخبة: { slug: 'al-nokhba', name_en: 'Al Nokhba Markets', name_ar: 'أسواق النخبة' },
  نخبة: { slug: 'al-nokhba', name_en: 'Al Nokhba Markets', name_ar: 'أسواق النخبة' },
  'اسواق النخبة': { slug: 'al-nokhba', name_en: 'Al Nokhba Markets', name_ar: 'أسواق النخبة' },
  'أسواق النخبة': { slug: 'al-nokhba', name_en: 'Al Nokhba Markets', name_ar: 'أسواق النخبة' }
};

const ARABIC_CHAR_TRANSLIT_MAP: Record<string, string> = {
  '\u0627': 'a', // ا
  '\u0623': 'a', // أ
  '\u0625': 'i', // إ
  '\u0622': 'a', // آ
  '\u0671': 'a', // ٱ
  '\u0621': '',  // ء
  '\u0624': 'w', // ؤ
  '\u0626': 'y', // ئ
  '\u0628': 'b', // ب
  '\u062a': 't', // ت
  '\u062b': 'th', // ث
  '\u062c': 'j', // ج
  '\u062d': 'h', // ح
  '\u062e': 'kh', // خ
  '\u062f': 'd', // د
  '\u0630': 'dh', // ذ
  '\u0631': 'r', // ر
  '\u0632': 'z', // ز
  '\u0633': 's', // س
  '\u0634': 'sh', // ش
  '\u0635': 's', // ص
  '\u0636': 'd', // ض
  '\u0637': 't', // ط
  '\u0638': 'z', // ظ
  '\u0639': 'a', // ع
  '\u063a': 'gh', // غ
  '\u0641': 'f', // ف
  '\u0642': 'q', // ق
  '\u0643': 'k', // ك
  '\u0644': 'l', // ل
  '\u0645': 'm', // م
  '\u0646': 'n', // ن
  '\u0647': 'h', // ه
  '\u0629': 'a', // ة
  '\u0648': 'w', // و
  '\u064a': 'y', // ي
  '\u0649': 'a', // ى
  '\u0660': '0',
  '\u0661': '1',
  '\u0662': '2',
  '\u0663': '3',
  '\u0664': '4',
  '\u0665': '5',
  '\u0666': '6',
  '\u0667': '7',
  '\u0668': '8',
  '\u0669': '9',
  '\u06f0': '0',
  '\u06f1': '1',
  '\u06f2': '2',
  '\u06f3': '3',
  '\u06f4': '4',
  '\u06f5': '5',
  '\u06f6': '6',
  '\u06f7': '7',
  '\u06f8': '8',
  '\u06f9': '9'
};

function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function titleCase(str: string): string {
  return str
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
    .join(' ');
}

function cleanString(value: string | null | undefined): string {
  return typeof value === 'string' ? value.trim() : '';
}

export function lookupSupermarketSynonym(rawName?: string | null): SupermarketSynonymEntry | null {
  const input = cleanString(rawName);
  if (!input) return null;

  const normInput = normalizeEntityText(input);
  const strippedInput = stripSupermarketNoiseWords(input);

  return (
    SUPERMARKET_SYNONYMS[normInput] ||
    SUPERMARKET_SYNONYMS[strippedInput] ||
    SUPERMARKET_SYNONYMS[normInput.replace(/\s+/g, '-')] ||
    SUPERMARKET_SYNONYMS[strippedInput.replace(/\s+/g, '-')] ||
    null
  );
}

/**
 * Produces a deterministic URL/storage-safe ASCII slug `[a-z0-9-]+`
 * for English or Arabic supermarket names, with hash fallback if empty.
 */
export function toAsciiSlug(rawName: string, fallbackPrefix = 'sm'): string {
  const input = cleanString(rawName);
  if (!input) {
    return `${fallbackPrefix}-supermarket`;
  }

  const synonym = lookupSupermarketSynonym(input);
  if (synonym?.slug) {
    return synonym.slug;
  }

  const stripped = stripSupermarketNoiseWords(input) || normalizeEntityText(input) || input.toLowerCase();
  const rawChars = Array.from(stripped.trim().toLowerCase());
  const transliterated = rawChars
    .map((ch) => {
      if (/[a-z0-9]/.test(ch)) return ch;
      if (ch in ARABIC_CHAR_TRANSLIT_MAP) return ARABIC_CHAR_TRANSLIT_MAP[ch];
      if (/[\s-]/.test(ch)) return '-';
      return '-';
    })
    .join('');

  const asciiSlug = transliterated
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');

  if (asciiSlug.length >= 2) {
    return asciiSlug;
  }

  return `${fallbackPrefix}-${fnv1aHex(normalizeEntityText(input) || input)}`;
}

/**
 * Generates a browser-safe UUID v4 without importing Node `crypto`.
 */
export function generateUuidV4(): string {
  const webCrypto = typeof globalThis !== 'undefined' ? (globalThis as any).crypto : undefined;
  if (webCrypto && typeof webCrypto.randomUUID === 'function') {
    return webCrypto.randomUUID();
  }

  const bytes = new Uint8Array(16);
  if (webCrypto && typeof webCrypto.getRandomValues === 'function') {
    webCrypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }

  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;

  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Builds a phonetic Latin/Arabic consonant skeleton stripping definite articles ("al-", "el-", "ال"),
 * noise descriptors, and short vowels so transliteration variants ("Al Nokhba" vs "Nukhba",
 * "Othaim" vs "Uthaim") match consistently without conflating unrelated chains.
 */
export function normalizeRetailerPhoneticSkeleton(raw: string): string {
  const stripped = stripSupermarketNoiseWords(raw || '');
  if (!stripped) return '';
  let latin = stripped
    .replace(/^(?:al|el)[-\s]+/i, '')
    .replace(/\b(?:al|el)[-\s]+/gi, ' ')
    .replace(/(?:^|\s)ال/g, ' ');
  latin = Array.from(latin)
    .map((ch) => (ch in ARABIC_CHAR_TRANSLIT_MAP ? ARABIC_CHAR_TRANSLIT_MAP[ch] : ch))
    .join('')
    .toLowerCase();
  const canonical = latin
    .replace(/ph/g, 'f')
    .replace(/kh/g, 'K')
    .replace(/gh/g, 'G')
    .replace(/sh/g, 'S')
    .replace(/th/g, 'T')
    .replace(/dh|zh/g, 'D')
    .replace(/ou|oo|uu/g, 'u')
    .replace(/ee|ei|ie|ey/g, 'i')
    .replace(/c(?=[eiy])/g, 's')
    .replace(/c/g, 'k')
    .replace(/q/g, 'k')
    .replace(/[aeiouyw]+/g, '')
    .replace(/[^a-zKGTDS0-9]+/g, '')
    .replace(/(.)\1+/g, '$1');
  return canonical.toLowerCase();
}

function stripArabicDefiniteArticle(norm: string): string {
  return norm
    .replace(/(?:^|\s)ال/g, ' ')
    .replace(/\b(?:al|el)[-\s]+/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export interface NearMatchRetailerCandidate<T extends SupermarketCatalogCandidate = SupermarketCatalogCandidate> {
  entry: T;
  reason: string;
  confidence: 'exact' | 'near';
}

export interface NearMatchRetailerSearchResult<T extends SupermarketCatalogCandidate = SupermarketCatalogCandidate> {
  exactMatch?: T;
  nearMatches: NearMatchRetailerCandidate<T>[];
  isAmbiguous: boolean;
}

function computeSimpleLevenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  const dp: number[] = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= n; j++) {
      const tmp = dp[j];
      dp[j] = a[i - 1] === b[j - 1] ? prev : 1 + Math.min(prev, dp[j], dp[j - 1]);
      prev = tmp;
    }
  }
  return dp[n];
}

/**
 * Evaluates a candidate supermarket against an existing catalog list and returns both
 * deterministic canonical matches and ambiguous transliteration/phonetic near-matches.
 */
export function findNearMatchingCatalogSupermarkets<T extends SupermarketCatalogCandidate>(
  candidate: {
    detectedName?: string | null;
    resolvedRetailerId?: string | null;
    resolvedSlug?: string | null;
    resolvedNameEn?: string | null;
    resolvedNameAr?: string | null;
  },
  catalog: readonly T[]
): NearMatchRetailerSearchResult<T> {
  if (!Array.isArray(catalog) || catalog.length === 0) {
    return { nearMatches: [], isAmbiguous: false };
  }

  if (candidate.resolvedRetailerId) {
    const byId = catalog.find((s) => s.id === candidate.resolvedRetailerId);
    if (byId) {
      return { exactMatch: byId, nearMatches: [], isAmbiguous: false };
    }
  }

  const probeTexts = [
    cleanString(candidate.detectedName),
    cleanString(candidate.resolvedNameEn),
    cleanString(candidate.resolvedNameAr),
    cleanString(candidate.resolvedSlug)
  ].filter(Boolean);

  const candidateSlugs = new Set<string>();
  const normalizedTargets = new Set<string>();
  const strippedTargets = new Set<string>();
  const skeletonTargets = new Set<string>();
  const articleStrippedTargets = new Set<string>();

  if (cleanString(candidate.resolvedSlug)) {
    const slugLower = cleanString(candidate.resolvedSlug).toLowerCase();
    candidateSlugs.add(slugLower);
    candidateSlugs.add(slugLower.replace(/^(?:al|el)-/, ''));
  }

  for (const probe of probeTexts) {
    const syn = lookupSupermarketSynonym(probe);
    if (syn?.slug) candidateSlugs.add(syn.slug.toLowerCase());
    const ascii = toAsciiSlug(probe);
    if (ascii) {
      candidateSlugs.add(ascii.toLowerCase());
      candidateSlugs.add(ascii.toLowerCase().replace(/^(?:al|el)-/, ''));
    }
    const norm = normalizeEntityText(probe);
    const stripped = stripSupermarketNoiseWords(probe);
    const artStripped = stripArabicDefiniteArticle(stripped);
    const skel = normalizeRetailerPhoneticSkeleton(probe);
    if (norm) normalizedTargets.add(norm);
    if (stripped) strippedTargets.add(stripped);
    if (artStripped) articleStrippedTargets.add(artStripped);
    if (skel.length >= 3) skeletonTargets.add(skel);
  }

  const candArProbe = cleanString(candidate.resolvedNameAr) || (ARABIC_SCRIPT_REGEX.test(cleanString(candidate.detectedName)) ? cleanString(candidate.detectedName) : '');
  const candArStripped = candArProbe ? stripArabicDefiniteArticle(stripSupermarketNoiseWords(candArProbe)) : '';

  const exactCandidates: T[] = [];
  const nearMatches: NearMatchRetailerCandidate<T>[] = [];

  for (const entry of catalog) {
    const entrySlug = cleanString(entry.slug).toLowerCase();
    const entrySlugNoAl = entrySlug.replace(/^(?:al|el)-/, '');
    const entryNames = [cleanString(entry.name_en), cleanString(entry.name_ar)].filter(Boolean);
    const entryArNorm = cleanString(entry.name_ar)
      ? stripArabicDefiniteArticle(stripSupermarketNoiseWords(cleanString(entry.name_ar)))
      : '';

    const exactSlugOrName =
      (entrySlug && (candidateSlugs.has(entrySlug) || candidateSlugs.has(entrySlugNoAl))) ||
      entryNames.some((rawName) => {
        const normName = normalizeEntityText(rawName);
        const strippedName = stripSupermarketNoiseWords(rawName);
        const artName = stripArabicDefiniteArticle(strippedName);
        return (
          normalizedTargets.has(normName) ||
          strippedTargets.has(normName) ||
          normalizedTargets.has(strippedName) ||
          strippedTargets.has(strippedName) ||
          (artName.length >= 3 && articleStrippedTargets.has(artName))
        );
      });

    if (exactSlugOrName) {
      exactCandidates.push(entry);
      continue;
    }

    // Arabic exact match when both Arabic strings exist vs explicit conflict guard
    const arabicConflicts =
      Boolean(candArStripped) &&
      Boolean(entryArNorm) &&
      candArStripped !== entryArNorm;
    if (arabicConflicts) {
      continue;
    }

    // Phonetic / transliteration near-match check (e.g. "Nukhba" <-> "Al Nokhba", "Uthaim" <-> "Othaim")
    let matchedNearReason: string | null = null;
    for (const rawName of entryNames) {
      const entrySkel = normalizeRetailerPhoneticSkeleton(rawName);
      if (entrySkel.length >= 3 && skeletonTargets.has(entrySkel)) {
        matchedNearReason = `Transliteration/consonant match with "${entry.name_en || entry.name_ar}"`;
        break;
      }
      if (entrySkel.length >= 4) {
        for (const cSkel of skeletonTargets) {
          if (cSkel.length >= 4 && Math.abs(cSkel.length - entrySkel.length) <= 1 && computeSimpleLevenshtein(cSkel, entrySkel) <= 1) {
            matchedNearReason = `Near-spelling transliteration similarity with "${entry.name_en || entry.name_ar}"`;
            break;
          }
        }
        if (matchedNearReason) break;
      }
    }

    if (!matchedNearReason && entrySlugNoAl.length >= 4) {
      for (const cSlug of candidateSlugs) {
        if (cSlug.length >= 4 && Math.abs(cSlug.length - entrySlugNoAl.length) <= 2 && computeSimpleLevenshtein(cSlug, entrySlugNoAl) <= 1) {
          matchedNearReason = `Near-slug similarity (${entry.slug}) with "${entry.name_en || entry.name_ar}"`;
          break;
        }
      }
    }

    if (matchedNearReason) {
      nearMatches.push({ entry, reason: matchedNearReason, confidence: 'near' });
    }
  }

  if (exactCandidates.length === 1) {
    return {
      exactMatch: exactCandidates[0],
      nearMatches,
      isAmbiguous: false
    };
  }
  if (exactCandidates.length > 1) {
    return {
      exactMatch: exactCandidates[0],
      nearMatches: [
        ...exactCandidates.map((entry) => ({
          entry,
          reason: `Matches existing retailer "${entry.name_en || entry.name_ar}"`,
          confidence: 'exact' as const
        })),
        ...nearMatches
      ],
      isAmbiguous: true
    };
  }

  return {
    exactMatch: undefined,
    nearMatches,
    isAmbiguous: nearMatches.length > 0
  };
}

/**
 * Matches a candidate supermarket against an existing catalog list by ID,
 * synonym slug, ASCII slug, or normalized/noise-stripped English/Arabic names.
 */
export function findMatchingCatalogSupermarket<T extends SupermarketCatalogCandidate>(
  candidate: {
    detectedName?: string | null;
    resolvedRetailerId?: string | null;
    resolvedSlug?: string | null;
    resolvedNameEn?: string | null;
    resolvedNameAr?: string | null;
  },
  catalog: readonly T[]
): T | undefined {
  const res = findNearMatchingCatalogSupermarkets(candidate, catalog);
  if (res.exactMatch && !res.isAmbiguous) {
    return res.exactMatch;
  }
  return res.exactMatch;
}

export interface PendingSupermarketCatalogEntry extends SupermarketCatalogCandidate {
  id: string;
  slug: string;
  name_en: string;
  name_ar: string;
  is_active: boolean;
  pendingCatalogCreation: boolean;
}

export interface ParsedBilingualSupermarketInput {
  detectedName: string;
  resolvedNameEn?: string;
  resolvedNameAr?: string;
  hasExplicitBilingualPair: boolean;
}

export interface RetailerCandidatePromptSource {
  detectedName?: string | null;
  resolvedRetailerId?: string | null;
  resolvedSlug?: string | null;
  resolvedNameEn?: string | null;
  resolvedNameAr?: string | null;
  pendingCatalogCreation?: boolean;
  evidenceText?: string | null;
  status?: string | null;
}

export interface RawMetadataEvidenceItem {
  field?: string | null;
  method?: string | null;
}

const ARABIC_SCRIPT_REGEX = /[\u0600-\u06FF]/;

/**
 * Parses operator input that may be a single supermarket name (English or Arabic)
 * or a slash-separated bilingual pair such as "Dukan / الدكان" or "الدكان / Dukan".
 */
export function parseBilingualSupermarketInput(rawInput: string): ParsedBilingualSupermarketInput {
  const trimmed = cleanString(rawInput);
  if (!trimmed) {
    return { detectedName: '', hasExplicitBilingualPair: false };
  }

  const slashParts = trimmed
    .split(/\s*\/\s*/)
    .map(cleanString)
    .filter(Boolean);

  if (slashParts.length === 2) {
    const [left, right] = slashParts;
    const leftHasArabic = ARABIC_SCRIPT_REGEX.test(left);
    const rightHasArabic = ARABIC_SCRIPT_REGEX.test(right);

    if (!leftHasArabic && rightHasArabic) {
      return {
        detectedName: trimmed,
        resolvedNameEn: left,
        resolvedNameAr: right,
        hasExplicitBilingualPair: true
      };
    }

    if (leftHasArabic && !rightHasArabic) {
      return {
        detectedName: trimmed,
        resolvedNameEn: right,
        resolvedNameAr: left,
        hasExplicitBilingualPair: true
      };
    }
  }

  return {
    detectedName: trimmed,
    hasExplicitBilingualPair: false
  };
}

/**
 * Extracts API/discovered retailer fields while stripping out unrelated manual
 * catalog overrides (e.g. wrongly confirmed Farm Superstores over detected الدكان)
 * or purely manual dropdown selections when no API branding was discovered.
 */
export function extractApiDetectedRetailerCandidate(
  retailerCandidate?: RetailerCandidatePromptSource | null,
  rawEvidence?: readonly RawMetadataEvidenceItem[] | null
): {
  detectedName: string;
  resolvedSlug?: string;
  resolvedNameEn?: string;
  resolvedNameAr?: string;
} | null {
  if (!retailerCandidate) return null;

  const rawDetected = cleanString(retailerCandidate.detectedName);
  const rawSlug = cleanString(retailerCandidate.resolvedSlug);
  const rawEn = cleanString(retailerCandidate.resolvedNameEn);
  const rawAr = cleanString(retailerCandidate.resolvedNameAr);

  if (!rawDetected && !rawEn && !rawAr) {
    return null;
  }

  if (retailerCandidate.resolvedRetailerId) {
    const resolvedMatchesDetected = rawDetected
      ? Boolean(
          findMatchingCatalogSupermarket(
            { detectedName: rawDetected },
            [
              {
                id: retailerCandidate.resolvedRetailerId,
                slug: rawSlug,
                name_en: rawEn,
                name_ar: rawAr
              }
            ]
          )
        )
      : true;

    if (!resolvedMatchesDetected && rawDetected) {
      return { detectedName: rawDetected };
    }

    const hasNonManualRetailerEvidence = Array.isArray(rawEvidence)
      ? rawEvidence.some((e) => e?.field === 'retailer' && e?.method && e.method !== 'operator_manual')
      : false;

    const isPureManualSelection =
      retailerCandidate.evidenceText === 'Operator entered manually' &&
      !retailerCandidate.pendingCatalogCreation &&
      !hasNonManualRetailerEvidence &&
      (!rawDetected ||
        rawDetected.toLowerCase() === rawEn.toLowerCase() ||
        rawDetected === rawAr ||
        rawDetected === cleanString(retailerCandidate.resolvedRetailerId));

    if (isPureManualSelection) {
      return null;
    }
  }

  return {
    detectedName: rawDetected || rawEn || rawAr,
    ...(rawSlug ? { resolvedSlug: rawSlug } : {}),
    ...(rawEn ? { resolvedNameEn: rawEn } : {}),
    ...(rawAr ? { resolvedNameAr: rawAr } : {})
  };
}

/**
 * Formats the default pre-fill value for the "New supermarket..." prompt input
 * using the AR/EN retailer name returned by API discovery when available.
 */
export function getDefaultNewSupermarketPromptValue(
  retailerCandidate?: RetailerCandidatePromptSource | null,
  rawEvidence?: readonly RawMetadataEvidenceItem[] | null
): string {
  const apiCandidate = extractApiDetectedRetailerCandidate(retailerCandidate, rawEvidence);
  if (!apiCandidate) return '';

  const parsedDetected = parseBilingualSupermarketInput(apiCandidate.detectedName);
  const synonym =
    lookupSupermarketSynonym(apiCandidate.detectedName) ||
    lookupSupermarketSynonym(apiCandidate.resolvedNameEn) ||
    lookupSupermarketSynonym(apiCandidate.resolvedNameAr) ||
    lookupSupermarketSynonym(apiCandidate.resolvedSlug);

  const detectedIsArabic = ARABIC_SCRIPT_REGEX.test(apiCandidate.detectedName);
  const detectedIsLatinOnly =
    Boolean(apiCandidate.detectedName) && !detectedIsArabic && /[A-Za-z]/.test(apiCandidate.detectedName);

  const nameEn =
    cleanString(apiCandidate.resolvedNameEn) ||
    parsedDetected.resolvedNameEn ||
    synonym?.name_en ||
    (detectedIsLatinOnly ? apiCandidate.detectedName : '');

  const nameAr =
    cleanString(apiCandidate.resolvedNameAr) ||
    parsedDetected.resolvedNameAr ||
    synonym?.name_ar ||
    (detectedIsArabic ? apiCandidate.detectedName : '');

  if (nameEn && nameAr && nameEn.toLowerCase() !== nameAr.toLowerCase()) {
    return `${nameEn} / ${nameAr}`;
  }

  return nameEn || nameAr || apiCandidate.detectedName || '';
}

export interface BuildPendingSupermarketCatalogEntryParams {
  detectedName?: string | null;
  resolvedSlug?: string | null;
  resolvedNameEn?: string | null;
  resolvedNameAr?: string | null;
  preferExplicitNames?: boolean;
  /** When true, keeps name_ar blank if no explicit Arabic name was supplied instead of echoing English text or synonym translations. */
  preserveBlankArabic?: boolean;
  /** When true, bypasses exact-match reuse ONLY if the operator explicitly confirmed creating a separate retailer. */
  forceCreateDistinct?: boolean;
  existingCatalog?: readonly SupermarketCatalogCandidate[];
  existingId?: string | null;
}

const GENERIC_FILENAME_TOKENS = new Set([
  'leaflet',
  'leaflets',
  'flyer',
  'flyers',
  'brochure',
  'catalog',
  'catalogue',
  'offer',
  'offers',
  'promo',
  'promotion',
  'promotions',
  'deal',
  'deals',
  'scan',
  'scanned',
  'document',
  'doc',
  'docs',
  'file',
  'pdf',
  'image',
  'img',
  'page',
  'pages',
  'untitled',
  'test',
  'sample',
  'temp',
  'tmp',
  'draft',
  'export',
  'copy',
  'week',
  'weekly',
  'monthly',
  'daily',
  'edition',
  'special',
  'unknown',
  'final',
  'ocr',
  'highres',
  'lowres',
  'compressed',
  'sar',
  'usd',
  'ksa',
  'saudi',
  'arabia',
  'region'
]);

const TRAILING_GEOGRAPHIC_TOKENS = new Set([
  'jeddah',
  'riyadh',
  'dammam',
  'khobar',
  'alkhobar',
  'madinah',
  'medina',
  'abha',
  'tabuk',
  'taif',
  'qassim',
  'hail',
  'jazan',
  'jizan',
  'najran',
  'yanbu',
  'jubail',
  'hofuf',
  'ahsa',
  'alahsa',
  'buraidah',
  'unaizah',
  'khamis',
  'mushait',
  'neom',
  'rawdah',
  'western',
  'eastern',
  'central',
  'southern',
  'northern',
  'region',
  'ksa',
  'saudi',
  'arabia',
  'makkah',
  'mecca'
]);

const RETAILER_DESCRIPTOR_TOKENS = new Set([
  'hypermarket',
  'supermarket',
  'markets',
  'market',
  'superstores',
  'stores',
  'store',
  'hyper',
  'super'
]);

/**
 * Extracts a human-readable English retailer suggestion from a PDF filename
 * (e.g. `makkah-hypermarket-796804069-jeddah.pdf` -> `"Makkah Hypermarket"`),
 * stripping document IDs, trailing city/region suffixes, and extensions.
 * Returns `null` when the filename is uninformative or purely generic.
 */
export function suggestRetailerFromPdfFilename(fileName?: string | null): string | null {
  const raw = cleanString(fileName);
  if (!raw) return null;

  const baseWithExt = raw.split(/[/\\]/).pop() || '';
  const withoutExt = baseWithExt
    .replace(/\.pdf$/i, '')
    .replace(/\s*\(\d+\)\s*$/g, '')
    .replace(/(?:[-_\s]+copy)+$/i, '')
    .trim();
  if (!withoutExt) return null;

  const rawTokens = withoutExt.split(/[-_\s]+/).map(cleanString).filter(Boolean);
  if (rawTokens.length === 0) return null;

  // Strip document/issue IDs (e.g. 796804069 in makkah-hypermarket-796804069-jeddah) and everything after
  const docIdPattern = /^(?:no|num|w|wk|issue|doc|id)?\d+[a-z]*$/i;
  let candidateTokens = rawTokens;
  for (let i = 1; i < rawTokens.length; i++) {
    if (docIdPattern.test(rawTokens[i])) {
      candidateTokens = rawTokens.slice(0, i);
      break;
    }
  }

  // Strip trailing year/DPI/tag tokens
  while (
    candidateTokens.length > 0 &&
    /^(?:\d{2,4}|\d+dpi|v\d+|nov\d*|oct\d*|dec\d*|jan\d*|feb\d*|mar\d*|apr\d*|may\d*|jun\d*|jul\d*|aug\d*|sep\d*|final|ocr|copy|ar|en)$/i.test(
      candidateTokens[candidateTokens.length - 1]
    )
  ) {
    candidateTokens = candidateTokens.slice(0, -1);
  }

  // Strip trailing geographic city/region tokens when preceded by retailer tokens
  while (candidateTokens.length > 1) {
    const last = candidateTokens[candidateTokens.length - 1].toLowerCase();
    const prev = candidateTokens[candidateTokens.length - 2].toLowerCase();
    if (last === 'ar' && prev === 'rawdah') break;
    if (TRAILING_GEOGRAPHIC_TOKENS.has(last)) {
      candidateTokens = candidateTokens.slice(0, -1);
      continue;
    }
    break;
  }

  // If leading token is a generic document/date tag, bail out
  const meaningfulTokens = candidateTokens.filter((tok) => {
    const lower = tok.toLowerCase();
    return /[a-z]/i.test(tok) && tok.length >= 2 && !/^\d+$/.test(tok) && !GENERIC_FILENAME_TOKENS.has(lower);
  });

  if (meaningfulTokens.length === 0) {
    return null;
  }

  // Reject filenames that reduce only to a city name (e.g. `jeddah.pdf`, `makkah-offers.pdf` without retailer context) or bare descriptor (`hypermarket.pdf`)
  const nonGenericTokens = candidateTokens.filter((tok) => {
    const lower = tok.toLowerCase();
    return /[a-z]/i.test(tok) && !/^\d+$/.test(tok) && !GENERIC_FILENAME_TOKENS.has(lower);
  });

  if (nonGenericTokens.length === 0) return null;
  if (
    nonGenericTokens.length === 1 &&
    (TRAILING_GEOGRAPHIC_TOKENS.has(nonGenericTokens[0].toLowerCase()) ||
      RETAILER_DESCRIPTOR_TOKENS.has(nonGenericTokens[0].toLowerCase()))
  ) {
    return null;
  }

  return titleCase(nonGenericTokens.join(' '));
}

export interface AddNewSupermarketPrefillResult {
  nameEn: string;
  nameAr: string;
  source: 'operator_edited' | 'leaflet_detected' | 'filename_suggestion' | 'blank';
  suggestionNotice: string | null;
  existingCatalogMatch?: SupermarketCatalogCandidate | null;
}

export interface AddNewSupermarketPrefillSource {
  fileName?: string | null;
  metadata?: {
    supermarketId?: string | null;
    supermarketName?: string | null;
    supermarketNameAr?: string | null;
    retailerPendingCatalogCreation?: boolean;
    verified?: boolean;
    metadataStatus?: string;
    discoverySource?: string;
    evidenceByField?: Partial<
      Record<
        string,
        {
          method?: string;
          evidenceText?: string | null;
        }
      >
    >;
  } | null;
  activeDraft?: {
    supermarketId?: string | null;
    supermarketName?: string | null;
    supermarketNameAr?: string | null;
    isOperatorEditedRetailer?: boolean;
  } | null;
  existingCatalog?: readonly SupermarketCatalogCandidate[];
}

function splitLatinAndArabicText(raw: string | null | undefined): { en: string; ar: string } {
  const trimmed = cleanString(raw);
  if (!trimmed) return { en: '', ar: '' };
  const parsed = parseBilingualSupermarketInput(trimmed);
  if (parsed.hasExplicitBilingualPair) {
    return {
      en: cleanString(parsed.resolvedNameEn),
      ar: cleanString(parsed.resolvedNameAr)
    };
  }
  const hasAr = ARABIC_SCRIPT_REGEX.test(trimmed);
  const hasLat = /[A-Za-z]/.test(trimmed);
  if (hasAr && !hasLat) {
    return { en: '', ar: trimmed };
  }
  if (!hasAr && hasLat) {
    return { en: trimmed, ar: '' };
  }
  return { en: trimmed, ar: '' };
}

function extractReliableShortArabicEvidence(rawEvidenceText: string | null | undefined): string {
  const txt = cleanString(rawEvidenceText);
  if (!txt || !ARABIC_SCRIPT_REGEX.test(txt)) return '';
  if (txt === 'Operator entered manually') return '';
  const parsed = parseBilingualSupermarketInput(txt);
  const arCandidate = parsed.hasExplicitBilingualPair
    ? cleanString(parsed.resolvedNameAr)
    : !/[A-Za-z]/.test(txt)
      ? txt
      : '';
  if (!arCandidate || arCandidate.length > 60 || arCandidate.split(/\s+/).length > 6) {
    return '';
  }
  return arCandidate;
}

/**
 * Resolves initial English/Arabic prefill values for the "Add New Supermarket" dialog
 * strictly from the active leaflet's own state:
 * 1. Current operator-confirmed or explicitly edited custom retailer name for this leaflet.
 * 2. Reliably detected retailer name from this leaflet's metadata/evidence.
 * 3. Human-readable suggestion from this leaflet's PDF filename (English only).
 * 4. Blank fields (never unrelated catalog defaults or invented Arabic translations).
 */
export function resolveAddNewSupermarketPrefill(
  params: AddNewSupermarketPrefillSource
): AddNewSupermarketPrefillResult {
  const catalog = params.existingCatalog || [];
  const m = params.metadata;
  const draft = params.activeDraft;

  const draftId = cleanString(draft?.supermarketId);
  const draftMarket = draftId ? catalog.find((s) => s.id === draftId) : undefined;
  const isDraftPendingCustom = Boolean(draftMarket?.pendingCatalogCreation);

  // 1. Operator-confirmed or explicitly edited custom retailer on this active leaflet
  if (draft && (isDraftPendingCustom || (draft.isOperatorEditedRetailer && !draftMarket))) {
    const parts = splitLatinAndArabicText(draftMarket?.name_en || draft.supermarketName);
    const explicitDraftAr = cleanString(draft.supermarketNameAr);
    const draftMarketAr = cleanString(draftMarket?.name_ar);
    const ar =
      (explicitDraftAr || (ARABIC_SCRIPT_REGEX.test(draftMarketAr) ? draftMarketAr : '')) || parts.ar;
    if (parts.en || ar) {
      return {
        nameEn: parts.en,
        nameAr: ar,
        source: 'operator_edited',
        suggestionNotice: null
      };
    }
  }

  const savedId = cleanString(m?.supermarketId);
  const savedMarket = savedId ? catalog.find((s) => s.id === savedId) : undefined;
  const isSavedOperatorCustom = Boolean(
    m &&
      (m.verified ||
        m.metadataStatus === 'operator_verified' ||
        m.discoverySource === 'operator_verified' ||
        m.retailerPendingCatalogCreation) &&
      (cleanString(m.supermarketName) || cleanString(m.supermarketNameAr)) &&
      (!savedMarket || savedMarket.pendingCatalogCreation) &&
      (!draftMarket || draftMarket.pendingCatalogCreation)
  );

  if (isSavedOperatorCustom) {
    const parts = splitLatinAndArabicText(savedMarket?.name_en || m?.supermarketName);
    const savedAr = cleanString(savedMarket?.name_ar);
    const explicitSavedAr = m?.supermarketNameAr !== undefined ? cleanString(m.supermarketNameAr) : undefined;
    const evAr = extractReliableShortArabicEvidence(m?.evidenceByField?.retailer?.evidenceText);
    const ar =
      explicitSavedAr !== undefined
        ? explicitSavedAr || (ARABIC_SCRIPT_REGEX.test(savedAr) ? savedAr : '') || parts.ar
        : (ARABIC_SCRIPT_REGEX.test(savedAr) ? savedAr : '') || parts.ar || evAr;
    if (parts.en || ar) {
      return {
        nameEn: parts.en,
        nameAr: ar,
        source: 'operator_edited',
        suggestionNotice: null
      };
    }
  }

  const matchExistingConfirmedCatalog = (candidate: {
    detectedName?: string | null;
    resolvedNameEn?: string | null;
    resolvedNameAr?: string | null;
  }): SupermarketCatalogCandidate | null => {
    const matched = findMatchingCatalogSupermarket(candidate, catalog);
    return matched && !matched.pendingCatalogCreation ? matched : null;
  };

  // 2. Reliably detected retailer name from active leaflet metadata/evidence
  const retailerEv = m?.evidenceByField?.retailer;
  const hasNonManualEvidence = Boolean(retailerEv && retailerEv.method && retailerEv.method !== 'operator_manual');
  const detectedName = cleanString(m?.supermarketName);
  const isDetectedSource =
    Boolean(detectedName) &&
    (m?.discoverySource === 'package_discovery' ||
      m?.discoverySource === 'targeted_vision' ||
      hasNonManualEvidence);

  if (isDetectedSource) {
    const parts = splitLatinAndArabicText(detectedName);
    const evAr = extractReliableShortArabicEvidence(retailerEv?.evidenceText);
    const ar = cleanString(m?.supermarketNameAr) || parts.ar || evAr;
    const existingCatalogMatch = matchExistingConfirmedCatalog({
      detectedName,
      resolvedNameEn: parts.en,
      resolvedNameAr: ar
    });
    if (existingCatalogMatch) {
      const existingLabel = existingCatalogMatch.name_en || existingCatalogMatch.name_ar || detectedName;
      return {
        nameEn: '',
        nameAr: '',
        source: 'blank',
        suggestionNotice: `Detected retailer "${existingLabel}" already exists in the catalog. Select it from the Retailer dropdown instead of creating a duplicate, or enter a different new supermarket name.`,
        existingCatalogMatch
      };
    }
    if (parts.en || ar) {
      return {
        nameEn: parts.en,
        nameAr: ar,
        source: 'leaflet_detected',
        suggestionNotice: null
      };
    }
  } else if (hasNonManualEvidence) {
    const evText = cleanString(retailerEv?.evidenceText);
    const parts = splitLatinAndArabicText(evText);
    const evAr = extractReliableShortArabicEvidence(evText);
    const existingCatalogMatch = matchExistingConfirmedCatalog({
      detectedName: evText,
      resolvedNameEn: parts.en,
      resolvedNameAr: evAr
    });
    if (existingCatalogMatch) {
      const existingLabel = existingCatalogMatch.name_en || existingCatalogMatch.name_ar || parts.en || evAr;
      return {
        nameEn: '',
        nameAr: '',
        source: 'blank',
        suggestionNotice: `Detected retailer "${existingLabel}" already exists in the catalog. Select it from the Retailer dropdown instead of creating a duplicate, or enter a different new supermarket name.`,
        existingCatalogMatch
      };
    }
    if (parts.en || evAr) {
      return {
        nameEn: parts.en.length <= 60 ? parts.en : '',
        nameAr: evAr,
        source: 'leaflet_detected',
        suggestionNotice: null
      };
    }
  }

  // 3. Suggested retailer name from the active leaflet's PDF filename (English only)
  const filenameSuggestion = suggestRetailerFromPdfFilename(params.fileName);
  if (filenameSuggestion) {
    const existingCatalogMatch = matchExistingConfirmedCatalog({
      detectedName: filenameSuggestion,
      resolvedNameEn: filenameSuggestion
    });
    if (existingCatalogMatch) {
      const existingLabel = existingCatalogMatch.name_en || existingCatalogMatch.name_ar || filenameSuggestion;
      return {
        nameEn: '',
        nameAr: '',
        source: 'blank',
        suggestionNotice: `Filename suggests existing catalog retailer "${existingLabel}". Select it from the Retailer dropdown instead of creating a duplicate, or enter a different new supermarket name.`,
        existingCatalogMatch
      };
    }
    return {
      nameEn: filenameSuggestion,
      nameAr: '',
      source: 'filename_suggestion',
      suggestionNotice: `Suggested from PDF filename (${cleanString(params.fileName)}) — verify spelling before saving.`
    };
  }

  // 4. Blank fields when no reliable metadata or filename suggestion exists
  return {
    nameEn: '',
    nameAr: '',
    source: 'blank',
    suggestionNotice: null
  };
}

/**
 * Builds a deterministic pending catalog entry for an unmatched detected retailer
 * so the UI can immediately add and select it locally with zero DB writes until publish.
 */
export function buildPendingSupermarketCatalogEntry(params: BuildPendingSupermarketCatalogEntryParams): {
  entry: PendingSupermarketCatalogEntry;
  alreadyInCatalog: boolean;
  nearMatches?: NearMatchRetailerCandidate<SupermarketCatalogCandidate>[];
} {
  const existingCatalog = params.existingCatalog || [];
  const nearMatchResult = findNearMatchingCatalogSupermarkets(
    {
      detectedName: params.detectedName,
      resolvedSlug: params.resolvedSlug,
      resolvedNameEn: params.resolvedNameEn,
      resolvedNameAr: params.resolvedNameAr,
      resolvedRetailerId: params.existingId
    },
    existingCatalog
  );
  const matchedExisting = !params.forceCreateDistinct ? nearMatchResult.exactMatch : undefined;

  if (matchedExisting) {
    const fallbackSlug = cleanString(matchedExisting.slug) || toAsciiSlug(matchedExisting.name_en || matchedExisting.name_ar || params.detectedName || 'supermarket');
    const explicitEn = cleanString(params.resolvedNameEn);
    const explicitAr = cleanString(params.resolvedNameAr);
    const fallbackEn =
      cleanString(matchedExisting.name_en) ||
      (matchedExisting.pendingCatalogCreation ? explicitEn : '') ||
      titleCase(fallbackSlug.replace(/-/g, ' '));
    const existingAr = cleanString(matchedExisting.name_ar);
    const fallbackAr = matchedExisting.pendingCatalogCreation
      ? params.preserveBlankArabic
        ? explicitAr || existingAr || (ARABIC_SCRIPT_REGEX.test(cleanString(params.detectedName)) ? cleanString(params.detectedName) : '')
        : explicitAr || existingAr || cleanString(params.detectedName) || fallbackEn
      : existingAr || (params.preserveBlankArabic ? '' : cleanString(params.detectedName) || fallbackEn);
    return {
      entry: {
        ...matchedExisting,
        id: matchedExisting.id,
        slug: fallbackSlug,
        name_en: fallbackEn,
        name_ar: fallbackAr,
        is_active: matchedExisting.is_active !== false,
        pendingCatalogCreation: Boolean(matchedExisting.pendingCatalogCreation)
      },
      alreadyInCatalog: true
    };
  }

  const detected = cleanString(params.detectedName);
  const explicitEn = cleanString(params.resolvedNameEn);
  const explicitAr = cleanString(params.resolvedNameAr);
  const preferExplicit = Boolean(params.preferExplicitNames);

  const synonym =
    lookupSupermarketSynonym(detected) ||
    lookupSupermarketSynonym(explicitEn) ||
    lookupSupermarketSynonym(explicitAr) ||
    lookupSupermarketSynonym(params.resolvedSlug);

  const explicitAsciiSlug = cleanString(params.resolvedSlug).toLowerCase();
  const slug =
    (!preferExplicit ? synonym?.slug : '') ||
    (/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(explicitAsciiSlug) ? explicitAsciiSlug : '') ||
    toAsciiSlug(explicitEn || detected || explicitAr || 'supermarket');

  const isArabicDetected = ARABIC_SCRIPT_REGEX.test(detected);
  const fallbackEnFromSlug = titleCase(slug.replace(/-/g, ' '));
  const name_en = preferExplicit
    ? (explicitEn || synonym?.name_en || (!isArabicDetected && detected ? titleCase(detected) : fallbackEnFromSlug) || 'Custom Supermarket')
    : (synonym?.name_en || explicitEn || (!isArabicDetected && detected ? titleCase(detected) : fallbackEnFromSlug) || 'Custom Supermarket');

  const name_ar = params.preserveBlankArabic
    ? (explicitAr || (isArabicDetected && detected ? detected : ''))
    : preferExplicit
      ? (explicitAr || synonym?.name_ar || (isArabicDetected && detected ? detected : detected || name_en))
      : (synonym?.name_ar || explicitAr || (isArabicDetected && detected ? detected : detected || name_en));

  return {
    entry: {
      id: cleanString(params.existingId) || generateUuidV4(),
      slug,
      name_en,
      name_ar,
      is_active: true,
      pendingCatalogCreation: true
    },
    alreadyInCatalog: false,
    ...(nearMatchResult.nearMatches.length > 0 ? { nearMatches: nearMatchResult.nearMatches } : {})
  };
}

/**
 * Merges catalog lists while deduplicating by `id` and `slug`.
 * Authoritative entries (where `pendingCatalogCreation !== true`) replace pending ones
 * if they share an `id` or `slug`.
 */
export function mergeSupermarketCatalogLists<T extends SupermarketCatalogCandidate>(
  ...lists: Array<readonly T[] | null | undefined>
): T[] {
  const merged: T[] = [];
  const indexById = new Map<string, number>();
  const indexBySlug = new Map<string, number>();

  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!item || !cleanString(item.id)) continue;
      const idKey = cleanString(item.id).toLowerCase();
      const slugKey = cleanString(item.slug).toLowerCase();
      const existingIdxById = indexById.get(idKey);
      const existingIdxBySlug = slugKey ? indexBySlug.get(slugKey) : undefined;
      const existingIdx = existingIdxById !== undefined ? existingIdxById : existingIdxBySlug;

      if (existingIdx !== undefined) {
        const existing = merged[existingIdx];
        // Prefer non-pending authoritative catalog entry over a local pending one
        if (existing.pendingCatalogCreation && !item.pendingCatalogCreation) {
          merged[existingIdx] = item;
          indexById.set(idKey, existingIdx);
          if (slugKey) indexBySlug.set(slugKey, existingIdx);
        } else if (existing.pendingCatalogCreation && item.pendingCatalogCreation) {
          const existingAr = cleanString(existing.name_ar);
          const itemAr = cleanString(item.name_ar);
          if (!existingAr && itemAr) {
            merged[existingIdx] = item;
          }
        }
        continue;
      }

      const nextIndex = merged.length;
      merged.push(item);
      indexById.set(idKey, nextIndex);
      if (slugKey) indexBySlug.set(slugKey, nextIndex);
    }
  }

  return merged;
}
