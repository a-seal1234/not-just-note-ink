import { useSyncExternalStore } from 'react';
import {
  AppLanguage,
  ImeKeyboardEventLike,
  ResolvedLanguage,
  TranslationDictionary,
  TranslationParams,
} from './types';

export type { AppLanguage, ImeKeyboardEventLike, ResolvedLanguage, TranslationParams };

/**
 * Languages whose dictionaries are layered on top of the English source keys.
 * English needs no dictionary: the keys themselves are the English copy.
 */
type TranslatedLanguage = Exclude<ResolvedLanguage, 'en'>;

const DICTIONARY_IMPORTERS: Record<TranslatedLanguage, () => Promise<TranslationDictionary>> = {
  ja: () => import('./ja').then((mod) => mod.JA_DICTIONARY),
  es: () => import('./es').then((mod) => mod.ES_DICTIONARY),
};

const loadedDictionaries = new Map<TranslatedLanguage, TranslationDictionary>();
const loadPromises = new Map<TranslatedLanguage, Promise<TranslationDictionary>>();
let dictVersion = 0;

function publishDictionary(lang: TranslatedLanguage, dict: TranslationDictionary): void {
  loadedDictionaries.set(lang, dict);
  dictVersion++;
  if (currentState.resolved === lang) {
    notifyListeners();
  }
}

/**
 * Registers an already-loaded dictionary (used by tests and by callers that
 * bundle a dictionary eagerly instead of relying on the lazy import).
 */
export function registerDictionary(
  lang: TranslatedLanguage,
  dict: TranslationDictionary
): void {
  if (loadedDictionaries.get(lang) === dict) return;
  publishDictionary(lang, dict);
}

export function registerJaDictionary(dict: TranslationDictionary): void {
  registerDictionary('ja', dict);
}

export function registerEsDictionary(dict: TranslationDictionary): void {
  registerDictionary('es', dict);
}

export async function ensureLanguageLoaded(
  lang: ResolvedLanguage = currentState.resolved
): Promise<void> {
  if (lang === 'en' || loadedDictionaries.has(lang)) return;
  let promise = loadPromises.get(lang);
  if (!promise) {
    promise = DICTIONARY_IMPORTERS[lang]().then((dict) => {
      publishDictionary(lang, dict);
      return dict;
    });
    loadPromises.set(lang, promise);
  }
  await promise;
}

export const VALID_APP_LANGUAGES: ReadonlySet<AppLanguage> = new Set<AppLanguage>([
  'auto',
  'en',
  'ja',
  'es',
]);

export const DEFAULT_APP_LANGUAGE: AppLanguage = 'auto';

const SETTINGS_STORAGE_KEY = 'ink_studio_app_settings';

function isTestRuntime(): boolean {
  try {
    if (
      typeof import.meta !== 'undefined' &&
      (import.meta as unknown as { env?: { MODE?: string; VITEST?: boolean } }).env
    ) {
      const env = (import.meta as unknown as { env: { MODE?: string; VITEST?: boolean } }).env;
      if (env.MODE === 'test' || env.VITEST) return true;
    }
  } catch {
    // ignore
  }
  try {
    const g = globalThis as unknown as { process?: { env?: Record<string, string | undefined> } };
    if (g.process?.env?.VITEST || g.process?.env?.NODE_ENV === 'test') {
      return true;
    }
  } catch {
    // ignore
  }
  return false;
}

export function sanitizeAppLanguage(raw: unknown): AppLanguage {
  if (raw === 'auto' || raw === 'en' || raw === 'ja' || raw === 'es') {
    return raw;
  }
  if (typeof raw === 'string') {
    const lower = raw.trim().toLowerCase();
    if (lower === 'ja' || lower.startsWith('ja-') || lower === 'jp' || lower === 'japanese') {
      return 'ja';
    }
    if (
      lower === 'es' ||
      lower.startsWith('es-') ||
      lower.startsWith('es_') ||
      lower === 'spa' ||
      lower === 'spanish' ||
      lower === 'espanol' ||
      lower === 'español' ||
      lower === 'castellano'
    ) {
      return 'es';
    }
    if (lower === 'en' || lower.startsWith('en-') || lower === 'english') {
      return 'en';
    }
    if (lower === 'auto' || lower === 'system') {
      return 'auto';
    }
  }
  return DEFAULT_APP_LANGUAGE;
}

/**
 * Detects the user's system/browser UI language.
 * In Vitest test runs, defaults to `'en'` unless explicit `overrideLanguages` are provided
 * so existing tests remain deterministic regardless of the host OS locale.
 */
export function detectSystemLanguage(
  overrideLanguages?: readonly string[]
): ResolvedLanguage {
  if (!overrideLanguages && isTestRuntime()) {
    return 'en';
  }
  const candidates: string[] = [];
  if (overrideLanguages) {
    candidates.push(...overrideLanguages);
  } else if (typeof navigator !== 'undefined') {
    if (Array.isArray(navigator.languages)) {
      candidates.push(...navigator.languages);
    }
    if (typeof navigator.language === 'string') {
      candidates.push(navigator.language);
    }
  }
  for (const tag of candidates) {
    const normalized = String(tag || '').trim().toLowerCase();
    if (!normalized) continue;
    if (normalized === 'ja' || normalized.startsWith('ja-') || normalized.startsWith('ja_')) {
      return 'ja';
    }
    if (normalized === 'es' || normalized.startsWith('es-') || normalized.startsWith('es_')) {
      return 'es';
    }
    if (normalized === 'en' || normalized.startsWith('en-') || normalized.startsWith('en_')) {
      return 'en';
    }
  }
  return 'en';
}

export function resolveLanguage(
  preference: AppLanguage,
  overrideNavigatorLanguages?: readonly string[]
): ResolvedLanguage {
  if (preference === 'ja') return 'ja';
  if (preference === 'es') return 'es';
  if (preference === 'en') return 'en';
  return detectSystemLanguage(overrideNavigatorLanguages);
}

function readStoredLanguagePreference(): AppLanguage {
  try {
    if (typeof localStorage === 'undefined' || typeof localStorage.getItem !== 'function') {
      return DEFAULT_APP_LANGUAGE;
    }
    const raw = localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (!raw) return DEFAULT_APP_LANGUAGE;
    const parsed = JSON.parse(raw) as { language?: unknown };
    return sanitizeAppLanguage(parsed?.language);
  } catch {
    return DEFAULT_APP_LANGUAGE;
  }
}

export function applyLanguageToDocument(lang: ResolvedLanguage): void {
  if (typeof document === 'undefined' || !document.documentElement) return;
  try {
    document.documentElement.lang = lang;
    document.documentElement.dataset.lang = lang;
  } catch {
    // Ignore read-only document mocks in unit tests
  }
}

interface I18nState {
  preference: AppLanguage;
  resolved: ResolvedLanguage;
}

const initialPref = readStoredLanguagePreference();
let currentState: I18nState = {
  preference: initialPref,
  resolved: resolveLanguage(initialPref),
};

applyLanguageToDocument(currentState.resolved);

const listeners = new Set<() => void>();

function notifyListeners(): void {
  listeners.forEach((fn) => fn());
}

export function subscribeLanguage(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getLanguagePreference(): AppLanguage {
  return currentState.preference;
}

export function getResolvedLanguage(): ResolvedLanguage {
  return currentState.resolved;
}

export function setLanguagePreference(preference: AppLanguage): ResolvedLanguage {
  const sanitized = sanitizeAppLanguage(preference);
  const resolved = resolveLanguage(sanitized);
  const changed =
    currentState.preference !== sanitized || currentState.resolved !== resolved;
  currentState = { preference: sanitized, resolved };
  applyLanguageToDocument(resolved);
  if (resolved !== 'en' && !loadedDictionaries.has(resolved)) {
    void ensureLanguageLoaded(resolved);
  }
  if (changed) {
    notifyListeners();
  }
  return resolved;
}

export function interpolate(template: string, params?: TranslationParams): string {
  if (!params) return template;
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, key: string) => {
    if (!Object.prototype.hasOwnProperty.call(params, key)) return match;
    const val = params[key];
    return val === null || val === undefined ? '' : String(val);
  });
}

function lookup(lang: ResolvedLanguage, key: string, context?: string): string {
  if (lang === 'en') return key;
  const dict = loadedDictionaries.get(lang);
  if (!dict) return key;
  if (context) {
    const ctxKey = `${context}::${key}`;
    const ctxHit = dict[ctxKey];
    if (ctxHit !== undefined) return ctxHit;
  }
  const hit = dict[key];
  if (hit !== undefined) return hit;
  return key;
}

/**
 * Translate a UI string into the active language.
 * In English mode, returns the source key with `{var}` interpolation applied.
 * Otherwise, looks up the native translation in the matching dictionary.
 */
export function t(
  key: string,
  params?: TranslationParams,
  langOverride?: ResolvedLanguage
): string {
  const lang = langOverride ?? currentState.resolved;
  if (lang === 'en') {
    return interpolate(key, params);
  }
  return interpolate(lookup(lang, key), params);
}

/**
 * Context-disambiguated translation for graphics/UI homonyms (e.g.
 * `tc('blendMode', 'Normal')` -> `'通常'` / `'Normal'`).
 */
export function tc(
  context: string,
  key: string,
  params?: TranslationParams,
  langOverride?: ResolvedLanguage
): string {
  const lang = langOverride ?? currentState.resolved;
  if (lang === 'en') {
    return interpolate(key, params);
  }
  return adaptPlatformDisplayShortcuts(interpolate(lookup(lang, key, context), params));
}

function isMacDisplayPlatform(): boolean {
  if (typeof navigator === 'undefined') return false;
  const info = `${navigator.platform || ''} ${navigator.userAgent || ''}`.toLowerCase();
  return info.includes('mac') || info.includes('darwin');
}

function adaptPlatformDisplayShortcuts(text: string): string {
  if (!text || !text.includes('Ctrl') || !isMacDisplayPlatform()) return text;
  return text.replace(/\bCtrl\s*\/\s*Cmd\b/g, 'Cmd').replace(/\bCtrl\b/g, 'Cmd');
}

/**
 * Translates built-in dynamic data labels (such as built-in brush names, color sets,
 * swatch names, auto actions, or look presets) while leaving unknown user-created names untouched.
 */
export function td(value: string, context?: string, langOverride?: ResolvedLanguage): string {
  if (!value) return value;
  const lang = langOverride ?? currentState.resolved;
  if (lang === 'en') return adaptPlatformDisplayShortcuts(value);
  return adaptPlatformDisplayShortcuts(lookup(lang, value, context));
}

/**
 * Translates a finished English message that may carry values, such as a reason sent by another
 * peer or a notice stored with a brush. The first template that matches wins; a message that
 * matches none is looked up as a whole and otherwise shown as it is.
 */
export function tMessage(
  message: string,
  templates: readonly string[],
  langOverride?: ResolvedLanguage
): string {
  const lang = langOverride ?? currentState.resolved;
  if (!message || lang === 'en') return message;
  for (const template of templates) {
    const names: string[] = [];
    const pattern = template
      .split(/(\{[a-zA-Z0-9_]+\})/)
      .map((part, i) => {
        if (i % 2 === 0) return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        names.push(part.slice(1, -1));
        return '(.+?)';
      })
      .join('');
    const match = message.match(new RegExp(`^${pattern}$`, 's'));
    if (!match) continue;
    return t(template, Object.fromEntries(names.map((name, i) => [name, match[i + 1]])), lang);
  }
  return td(message, undefined, lang);
}

export function getLocaleTag(lang: ResolvedLanguage = currentState.resolved): string {
  if (lang === 'ja') return 'ja-JP';
  if (lang === 'es') return 'es-ES';
  return 'en-US';
}

export function formatLocaleDate(
  date: Date | number | string,
  options?: Intl.DateTimeFormatOptions,
  lang: ResolvedLanguage = currentState.resolved
): string {
  const parsed = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(parsed.getTime())) return typeof date === 'string' ? date : '';
  try {
    return parsed.toLocaleDateString(
      getLocaleTag(lang),
      options ?? { year: 'numeric', month: 'short', day: 'numeric' }
    );
  } catch {
    return parsed.toISOString().slice(0, 10);
  }
}

export function formatLocaleDateTime(
  date: Date | number | string,
  options?: Intl.DateTimeFormatOptions,
  lang: ResolvedLanguage = currentState.resolved
): string {
  const parsed = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(parsed.getTime())) return typeof date === 'string' ? date : '';
  try {
    return parsed.toLocaleString(getLocaleTag(lang), options);
  } catch {
    return parsed.toISOString();
  }
}

export function formatLocaleNumber(
  value: number,
  options?: Intl.NumberFormatOptions,
  lang: ResolvedLanguage = currentState.resolved
): string {
  if (!Number.isFinite(value)) return String(value);
  try {
    return value.toLocaleString(getLocaleTag(lang), options);
  } catch {
    return String(value);
  }
}

export function formatRelativeTime(
  timestamp?: number,
  lang: ResolvedLanguage = currentState.resolved
): string {
  if (!timestamp || !Number.isFinite(timestamp)) return '';
  const diffMs = Date.now() - timestamp;
  if (diffMs < 60_000) return t('Just now', undefined, lang);
  if (diffMs < 3_600_000) {
    return t('{n}m ago', { n: Math.floor(diffMs / 60_000) }, lang);
  }
  if (diffMs < 86_400_000) {
    return t('{n}h ago', { n: Math.floor(diffMs / 3_600_000) }, lang);
  }
  const days = Math.floor(diffMs / 86_400_000);
  if (days === 1) return t('Yesterday', undefined, lang);
  if (days < 7) return t('{n}d ago', { n: days }, lang);
  return formatLocaleDate(timestamp, { month: 'short', day: 'numeric' }, lang);
}

/**
 * Returns true if the keyboard event occurred during active IME composition
 * (e.g. Japanese Kana-Kanji conversion on Windows/macOS/Linux).
 * Prevents Enter/Escape/shortcut keys from misfiring while composing Japanese text.
 */
export function isImeComposing(e: ImeKeyboardEventLike | null | undefined): boolean {
  if (!e) return false;
  return Boolean(
    e.isComposing ||
      e.nativeEvent?.isComposing ||
      e.keyCode === 229 ||
      e.nativeEvent?.keyCode === 229 ||
      e.key === 'Process'
  );
}

/**
 * Reactive React hook returning the active resolved language (`'en' | 'ja' | 'es'`).
 */
export function useLanguage(): ResolvedLanguage {
  return useSyncExternalStore(
    subscribeLanguage,
    getResolvedLanguage,
    getResolvedLanguage
  );
}

/**
 * Reactive React hook returning the user's language setting (`'auto' | 'en' | 'ja' | 'es'`).
 */
export function useLanguagePreference(): AppLanguage {
  return useSyncExternalStore(
    subscribeLanguage,
    getLanguagePreference,
    getLanguagePreference
  );
}

export interface I18nHookValue {
  readonly lang: ResolvedLanguage;
  readonly languagePreference: AppLanguage;
  readonly isJapanese: boolean;
  readonly isSpanish: boolean;
  readonly t: (key: string, params?: TranslationParams, langOverride?: ResolvedLanguage) => string;
  readonly tc: (
    context: string,
    key: string,
    params?: TranslationParams,
    langOverride?: ResolvedLanguage
  ) => string;
  readonly td: (value: string, context?: string, langOverride?: ResolvedLanguage) => string;
  readonly formatDate: (date: Date | number | string, options?: Intl.DateTimeFormatOptions) => string;
  readonly formatDateTime: (
    date: Date | number | string,
    options?: Intl.DateTimeFormatOptions
  ) => string;
  readonly formatNumber: (value: number, options?: Intl.NumberFormatOptions) => string;
  readonly formatRelativeTime: (timestamp?: number) => string;
}

const i18nBundleCache = new Map<string, I18nHookValue>();

function getI18nBundleSnapshot(): I18nHookValue {
  const pref = currentState.preference;
  const lang = currentState.resolved;
  const cacheKey = `${pref}:${lang}:${lang === 'en' ? 0 : dictVersion}`;
  const cached = i18nBundleCache.get(cacheKey);
  if (cached) return cached;

  const bundle: I18nHookValue = Object.freeze({
    lang,
    languagePreference: pref,
    isJapanese: lang === 'ja',
    isSpanish: lang === 'es',
    t: (key: string, params?: TranslationParams, langOverride?: ResolvedLanguage) =>
      t(key, params, langOverride ?? lang),
    tc: (context: string, key: string, params?: TranslationParams, langOverride?: ResolvedLanguage) =>
      tc(context, key, params, langOverride ?? lang),
    td: (value: string, context?: string, langOverride?: ResolvedLanguage) =>
      td(value, context, langOverride ?? lang),
    formatDate: (date: Date | number | string, options?: Intl.DateTimeFormatOptions) =>
      formatLocaleDate(date, options, lang),
    formatDateTime: (date: Date | number | string, options?: Intl.DateTimeFormatOptions) =>
      formatLocaleDateTime(date, options, lang),
    formatNumber: (value: number, options?: Intl.NumberFormatOptions) =>
      formatLocaleNumber(value, options, lang),
    formatRelativeTime: (timestamp?: number) => formatRelativeTime(timestamp, lang),
  });
  i18nBundleCache.set(cacheKey, bundle);
  return bundle;
}

/**
 * Main reactive React hook for components. Subscribes to language changes via a single
 * `useSyncExternalStore` returning a referentially stable cached bundle (zero per-render
 * `useCallback` or object allocations).
 */
export function useI18n(): I18nHookValue {
  return useSyncExternalStore(
    subscribeLanguage,
    getI18nBundleSnapshot,
    getI18nBundleSnapshot
  );
}
