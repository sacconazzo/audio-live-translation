// Target languages supported by gemini-4-live-translate (BCP-47).
// Source: https://aistudio.google.com/docs/live-api/live-translate
const CODES = [
  'af', 'ak', 'sq', 'am', 'ar', 'hy', 'az', 'eu', 'be', 'bn', 'my', 'bg', 'ca', 'cs', 'zh-Hans', 'zh-Hant', 'ko',
  'hr', 'da', 'he', 'et', 'fil', 'fi', 'fr', 'gl', 'ka', 'ja', 'jv', 'el', 'gu', 'ha', 'hi', 'id', 'en', 'is', 'it',
  'kn', 'kk', 'km', 'rw', 'lo', 'lv', 'lt', 'mk', 'ml', 'ms', 'mr', 'mn', 'ne', 'no', 'nl', 'fa', 'pl', 'pt-BR',
  'pt-PT', 'pa', 'ro', 'ru', 'sr', 'sd', 'si', 'sk', 'sl', 'es', 'su', 'sv', 'sw', 'ta', 'de', 'te', 'th', 'tr',
  'uk', 'hu', 'ur', 'uz', 'vi', 'zu',
];

const displayNames = new Intl.DisplayNames(['en'], { type: 'language' });

/** Language code -> English name, sorted by name. */
export const LANGUAGES = Object.fromEntries(
  CODES.map((code) => [code, displayNames.of(code)]).sort(([, a], [, b]) => a.localeCompare(b, 'en')),
);

export const FREQUENT = ['en', 'es', 'fr', 'de', 'it', 'pt-BR'];

export const languageName = (code) => LANGUAGES[code] ?? code;

// Browser tags without a supported code of their own.
const BASE_ALIASES = { nb: 'no', nn: 'no' };

/**
 * Picks the supported target language closest to a browser language tag: exact match, then
 * the base language (or base plus script, so zh-TW gives zh-Hant), then the first supported
 * code with that base (pt-AO gives pt-BR), else `fallback`.
 */
export function matchLanguage(tag, fallback = 'en') {
  let locale;
  try {
    locale = new Intl.Locale(tag).maximize();
  } catch {
    return fallback;
  }
  const base = BASE_ALIASES[locale.language] ?? locale.language;
  const exact = CODES.find((code) => code.toLowerCase() === String(tag).toLowerCase());
  return (
    exact ??
    CODES.find((code) => code === base) ??
    CODES.find((code) => code === `${base}-${locale.script}`) ??
    CODES.find((code) => code.split('-')[0] === base) ??
    fallback
  );
}
