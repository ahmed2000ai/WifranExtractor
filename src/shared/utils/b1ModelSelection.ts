/**
 * WIFRAN-EXTRACTOR — User-Selectable B1 Model Architecture & Automatic Transition
 *
 * Provides:
 * 1. Three verified B1 extraction options:
 *    - Gemini 3.8 Flash — High (thinking: HIGH, flex, Developer API)
 *    - Gemini 4 Hydrogen — Medium (thinking: MEDIUM, flex, Developer API)
 *    - Gemini 4 Hydrogen — High (thinking: HIGH, flex, Developer API)
 * 2. Automatic default based on Asia/Riyadh timezone:
 *    - < 2027-01-01: Gemini 3.8 Flash — High
 *    - >= 2027-01-01: Gemini 4 Hydrogen — Medium
 * 3. User manual override preservation across UI and batch manifest.
 */

export type B1ModelOptionKey =
  | 'gemini-3.8-flash:MEDIUM'
  | 'gemini-3.8-flash:HIGH'
  | 'gemini-4-hydrogen:MEDIUM'
  | 'gemini-4-hydrogen:HIGH';

export interface B1ModelConfig {
  key: B1ModelOptionKey;
  model: 'gemini-3.8-flash' | 'gemini-4-hydrogen';
  thinkingLevel: 'MEDIUM' | 'HIGH';
  tier: 'flex';
  provider: 'gemini_developer' | 'vertex_ai';
  fallbackProvider?: 'gemini_developer';
  label: string;
  description: string;
  recommendedUntil?: string;
  recommendedFrom?: string;
}

export const B1_MODEL_OPTIONS: Record<B1ModelOptionKey, B1ModelConfig> = {
  'gemini-3.8-flash:MEDIUM': {
    key: 'gemini-3.8-flash:MEDIUM',
    model: 'gemini-3.8-flash',
    thinkingLevel: 'MEDIUM',
    tier: 'flex',
    provider: 'vertex_ai',
    fallbackProvider: 'gemini_developer',
    label: 'Gemini 3.8 Flash — Medium',
    description: 'Fast and economical with verified high extraction accuracy. Dual-provider: Vertex AI Flex Primary with Developer API Flex Fallback. Recommended default through 2026-12-31.',
    recommendedUntil: '2026-12-31'
  },
  'gemini-3.8-flash:HIGH': {
    key: 'gemini-3.8-flash:HIGH',
    model: 'gemini-3.8-flash',
    thinkingLevel: 'HIGH',
    tier: 'flex',
    provider: 'vertex_ai',
    fallbackProvider: 'gemini_developer',
    label: 'Gemini 3.8 Flash — High',
    description: 'Fast and economical with deep reasoning. Dual-provider: Vertex AI Flex Primary with Developer API Flex Fallback. Manual option for complex dense layouts.',
    recommendedUntil: '2026-12-31'
  },
  'gemini-4-hydrogen:MEDIUM': {
    key: 'gemini-4-hydrogen:MEDIUM',
    model: 'gemini-4-hydrogen',
    thinkingLevel: 'MEDIUM',
    tier: 'flex',
    provider: 'gemini_developer',
    label: 'Gemini 4 Hydrogen — Medium',
    description: 'State-of-the-art vision and layout fidelity. Recommended default from 2027-01-01 onwards.',
    recommendedFrom: '2027-01-01'
  },
  'gemini-4-hydrogen:HIGH': {
    key: 'gemini-4-hydrogen:HIGH',
    model: 'gemini-4-hydrogen',
    thinkingLevel: 'HIGH',
    tier: 'flex',
    provider: 'gemini_developer',
    label: 'Gemini 4 Hydrogen — High',
    description: 'Maximum reasoning depth for dense multipacks, micro-print, and complex promotional exceptions.'
  }
};

/**
 * Returns the current ISO date string (YYYY-MM-DD) in Asia/Riyadh timezone.
 */
export function getRiyadhDateString(now: Date = new Date()): string {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Riyadh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  });
  return formatter.format(now);
}

/**
 * Computes the automatic default B1 model key according to the Asia/Riyadh schedule:
 * - Before 2027-01-01: 'gemini-3.8-flash:MEDIUM'
 * - On or after 2027-01-01: 'gemini-4-hydrogen:MEDIUM'
 */
export function getAutomaticB1ModelKey(now: Date = new Date()): B1ModelOptionKey {
  const riyadhDate = getRiyadhDateString(now);
  if (riyadhDate < '2027-01-01') {
    return 'gemini-3.8-flash:MEDIUM';
  }
  return 'gemini-4-hydrogen:MEDIUM';
}

/**
 * Returns the automatic default B1ModelConfig for the given timestamp.
 */
export function getAutomaticB1ModelOption(now: Date = new Date()): B1ModelConfig {
  const key = getAutomaticB1ModelKey(now);
  return B1_MODEL_OPTIONS[key];
}

/**
 * Resolves a full B1ModelConfig from a key, partial config, or raw model string.
 * Falls back safely to the automatic schedule default if unresolved.
 */
export function resolveB1ModelConfig(
  input?: string | Partial<B1ModelConfig> | null,
  now: Date = new Date()
): B1ModelConfig {
  if (!input) {
    return getAutomaticB1ModelOption(now);
  }

  if (typeof input === 'string') {
    if (input in B1_MODEL_OPTIONS) {
      return B1_MODEL_OPTIONS[input as B1ModelOptionKey];
    }
    // Check if input is just model name
    if (input === 'gemini-3.8-flash') {
      return B1_MODEL_OPTIONS['gemini-3.8-flash:MEDIUM'];
    }
    if (input === 'gemini-4-hydrogen') {
      // Default thinking for Hydrogen when unspecified depends on date schedule or Medium
      const autoKey = getAutomaticB1ModelKey(now);
      return autoKey === 'gemini-4-hydrogen:HIGH'
        ? B1_MODEL_OPTIONS['gemini-4-hydrogen:HIGH']
        : B1_MODEL_OPTIONS['gemini-4-hydrogen:MEDIUM'];
    }
  }

  if (typeof input === 'object') {
    if (input.key && input.key in B1_MODEL_OPTIONS) {
      return B1_MODEL_OPTIONS[input.key as B1ModelOptionKey];
    }
    if (input.model === 'gemini-3.8-flash') {
      return input.thinkingLevel === 'HIGH'
        ? B1_MODEL_OPTIONS['gemini-3.8-flash:HIGH']
        : B1_MODEL_OPTIONS['gemini-3.8-flash:MEDIUM'];
    }
    if (input.model === 'gemini-4-hydrogen') {
      return input.thinkingLevel === 'HIGH'
        ? B1_MODEL_OPTIONS['gemini-4-hydrogen:HIGH']
        : B1_MODEL_OPTIONS['gemini-4-hydrogen:MEDIUM'];
    }
  }

  return getAutomaticB1ModelOption(now);
}
