import { TranslationDictionary } from '../types';
import { JA_COMMON } from './common';
import { JA_MENU } from './menu';
import { JA_WORKSPACE } from './workspace';
import { JA_BRUSHES } from './brushes';
import { JA_LAYERS } from './layers';
import { JA_COLOR } from './color';
import { JA_MANGA_AND_3D } from './mangaAnd3d';
import { JA_SETTINGS } from './settings';
import { JA_PROJECT } from './project';
import { JA_MESSAGES } from './messages';
import { JA_NJN } from './njn';

export const JA_DICTIONARY_DOMAINS: Readonly<Record<string, TranslationDictionary>> = {
  common: JA_COMMON,
  menu: JA_MENU,
  workspace: JA_WORKSPACE,
  brushes: JA_BRUSHES,
  layers: JA_LAYERS,
  color: JA_COLOR,
  mangaAnd3d: JA_MANGA_AND_3D,
  settings: JA_SETTINGS,
  project: JA_PROJECT,
  messages: JA_MESSAGES,
  njn: JA_NJN,
};

export const JA_DICTIONARY: TranslationDictionary = Object.assign(
  Object.create(null) as TranslationDictionary,
  JA_COMMON,
  JA_MENU,
  JA_WORKSPACE,
  JA_BRUSHES,
  JA_LAYERS,
  JA_COLOR,
  JA_MANGA_AND_3D,
  JA_SETTINGS,
  JA_PROJECT,
  JA_MESSAGES,
  JA_NJN
);

export {
  JA_COMMON,
  JA_MENU,
  JA_WORKSPACE,
  JA_BRUSHES,
  JA_LAYERS,
  JA_COLOR,
  JA_MANGA_AND_3D,
  JA_SETTINGS,
  JA_PROJECT,
  JA_MESSAGES,
  JA_NJN,
};
