/**
 * Translations for the start-up window. It opens before the app, so it carries its own few
 * strings instead of waiting for a full dictionary.
 */
type SplashLanguage = 'en' | 'ja' | 'es';

const SPLASH_STATUS: Readonly<Record<string, Readonly<Record<Exclude<SplashLanguage, 'en'>, string>>>> = {
  'Starting graphics engine...': {
    ja: 'グラフィックエンジンを起動しています...',
    es: 'Iniciando el motor gráfico...',
  },
  'Loading studio...': {
    ja: 'スタジオを読み込んでいます...',
    es: 'Cargando el estudio...',
  },
  'Restoring workspace...': {
    ja: 'ワークスペースを復元しています...',
    es: 'Restaurando el espacio de trabajo...',
  },
};

function toSplashLanguage(tag: unknown): SplashLanguage | null {
  const lower = String(tag ?? '').trim().toLowerCase();
  if (/^ja([-_]|$)/.test(lower)) return 'ja';
  if (/^es([-_]|$)/.test(lower)) return 'es';
  if (/^en([-_]|$)/.test(lower)) return 'en';
  return null;
}

/** The language chosen in Preferences, or the first supported system language. */
export function resolveSplashLanguage(
  storedSettings: string | null,
  systemLanguages: readonly string[]
): SplashLanguage {
  if (storedSettings) {
    try {
      const chosen = toSplashLanguage((JSON.parse(storedSettings) as { language?: unknown }).language);
      if (chosen) return chosen;
    } catch {
      // Damaged settings: fall through to the system language
    }
  }
  for (const tag of systemLanguages) {
    const lang = toSplashLanguage(tag);
    if (lang) return lang;
  }
  return 'en';
}

export function localizeSplashStatus(label: string, lang: SplashLanguage): string {
  return lang === 'en' ? label : (SPLASH_STATUS[label]?.[lang] ?? label);
}
