// @ts-expect-error node built-in available in vitest runtime without @types/node
import fs from 'node:fs';
// @ts-expect-error node built-in available in vitest runtime without @types/node
import path from 'node:path';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { registerJaDictionary, setLanguagePreference, tMessage } from '../index';
import { JA_DICTIONARY } from '../ja';
import { ES_DICTIONARY } from '../es';
import { displayLayerName } from '../../hooks/layerManager/layerTreeOps';
import { canDeleteLayer, canEditLayer, localizeCollabMessage } from '../../utils/collabPermissions';
import { localizeColorSetError } from '../../utils/colorSetImport';
import { localizeSplashStatus, resolveSplashLanguage } from '../../utils/splashStatus';

const SRC_DIR = path.resolve('src');

function listSourceFiles(dir: string): string[] {
  const entries: Array<{ name: string; isDirectory(): boolean }> = fs.readdirSync(dir, {
    withFileTypes: true,
  });
  return entries.flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      return entry.name === '__tests__' || entry.name === 'i18n' ? [] : listSourceFiles(full);
    }
    return /\.tsx?$/.test(entry.name) ? [full] : [];
  });
}

/** String literals an argument can evaluate to, looking through ternaries and fallbacks. */
function literalValues(node: ts.Expression | undefined): string[] {
  if (!node) return [];
  if (ts.isStringLiteralLike(node)) return [node.text];
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)) {
    return literalValues(node.expression);
  }
  if (ts.isConditionalExpression(node)) {
    return [...literalValues(node.whenTrue), ...literalValues(node.whenFalse)];
  }
  if (ts.isBinaryExpression(node)) {
    return [...literalValues(node.left), ...literalValues(node.right)];
  }
  return [];
}

function collectTranslationKeys(): Map<string, string> {
  const keys = new Map<string, string>();
  for (const file of listSourceFiles(SRC_DIR)) {
    const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
        const fn = node.expression.text;
        const where = () =>
          `${path.relative(SRC_DIR, file)}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`;
        if (fn === 't' || fn === 'translate' || fn === 'td') {
          for (const key of literalValues(node.arguments[0])) keys.set(key, where());
        } else if (fn === 'tc') {
          const [context] = literalValues(node.arguments[0]);
          for (const key of literalValues(node.arguments[1])) keys.set(`${context}::${key}`, where());
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return keys;
}

describe('translation coverage', () => {
  const keys = collectTranslationKeys();
  // A contextual key may fall back to the plain one, exactly as tc() does
  const isTranslated = (dict: Record<string, string>, key: string) =>
    dict[key] !== undefined || dict[key.replace(/^\w+::/, '')] !== undefined;
  const missingFrom = (dict: Record<string, string>) =>
    [...keys]
      .filter(([key]) => /\p{L}/u.test(key) && !isTranslated(dict, key))
      .map(([key, where]) => `${where} — ${key}`);

  it('finds the translation calls it is meant to check', () => {
    expect(keys.size).toBeGreaterThan(2000);
  });

  it('has a Japanese translation for every string passed to t(), td() and tc()', () => {
    expect(missingFrom(JA_DICTIONARY)).toEqual([]);
  });

  it('has a Spanish translation for every string passed to t(), td() and tc()', () => {
    expect(missingFrom(ES_DICTIONARY)).toEqual([]);
  });
});

describe('text that reaches the UI as finished English', () => {
  beforeEach(() => {
    registerJaDictionary(JA_DICTIONARY);
    setLanguagePreference('ja');
  });
  afterEach(() => {
    setLanguagePreference('en');
  });

  it('translates a message with values and keeps the values as written', () => {
    expect(tMessage('Room is full (maximum 8 guests)', ['Room is full (maximum {count} guests)'])).toBe(
      'ルームが満員です（ゲストは最大8人）'
    );
    expect(tMessage('Something new from a later version', ['Room is full'])).toBe(
      'Something new from a later version'
    );
  });

  it('translates collaboration denials with and without a known name', () => {
    const layer = { id: 'l1', name: 'Save', parentId: null, reservedByPeerId: 'p2' };
    const named = canEditLayer({ ...layer, reservedByPeerName: 'Mika' }, 'p1', 'editor');
    expect(localizeCollabMessage(named.reason!)).toBe('このレイヤーはMikaによってロックされています');
    const unnamed = canEditLayer(layer, 'p1', 'editor');
    expect(localizeCollabMessage(unnamed.reason!)).toBe(
      'このレイヤーはオーナーによってロックされています'
    );
    // The layer is called "Save": a name must not be translated as if it were a UI word
    const denied = canDeleteLayer('l1', [layer], 'p1', 'editor');
    expect(localizeCollabMessage(denied.reason!)).toBe(
      '「Save」は他のユーザーがロックしているため削除できません'
    );
  });

  it('translates color set errors that carry a value', () => {
    expect(localizeColorSetError('Unsupported PNG bit depth: 3')).toBe(
      '対応していないPNGのビット深度です: 3'
    );
    expect(localizeColorSetError('PNG file is truncated.')).toBe('PNGファイルが途中で切れています。');
  });

  it('translates only the two layer names the engine creates', () => {
    expect(displayLayerName('Layer 1')).toBe('レイヤー 1');
    expect(displayLayerName('Background')).toBe('背景');
    expect(displayLayerName('Brush')).toBe('Brush');
    expect(displayLayerName('Layer 12')).toBe('Layer 12');
  });

  it('picks the start-up window language from settings, then from the system', () => {
    expect(resolveSplashLanguage('{"language":"ja"}', ['en-US'])).toBe('ja');
    expect(resolveSplashLanguage('{"language":"auto"}', ['ja-JP', 'en'])).toBe('ja');
    expect(resolveSplashLanguage('not json', ['fr-FR', 'es-MX'])).toBe('es');
    expect(resolveSplashLanguage(null, ['fr-FR'])).toBe('en');
    expect(localizeSplashStatus('Loading studio...', 'ja')).toBe('スタジオを読み込んでいます...');
    expect(localizeSplashStatus('A later status', 'ja')).toBe('A later status');
  });
});
