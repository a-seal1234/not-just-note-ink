import { TranslationDictionary } from '../types';
import { ES_COMMON } from './common';
import { ES_MENU } from './menu';
import { ES_WORKSPACE } from './workspace';
import { ES_BRUSHES } from './brushes';
import { ES_LAYERS } from './layers';
import { ES_COLOR } from './color';
import { ES_MANGA_AND_3D } from './mangaAnd3d';
import { ES_SETTINGS } from './settings';
import { ES_PROJECT } from './project';
import { ES_MESSAGES } from './messages';
import { ES_NJN } from './njn';

export const ES_DICTIONARY_DOMAINS: Readonly<Record<string, TranslationDictionary>> = {
  common: ES_COMMON,
  menu: ES_MENU,
  workspace: ES_WORKSPACE,
  brushes: ES_BRUSHES,
  layers: ES_LAYERS,
  color: ES_COLOR,
  mangaAnd3d: ES_MANGA_AND_3D,
  settings: ES_SETTINGS,
  project: ES_PROJECT,
  messages: ES_MESSAGES,
  njn: ES_NJN,
};

export const ES_DICTIONARY: TranslationDictionary = Object.assign(
  Object.create(null) as TranslationDictionary,
  ES_COMMON,
  ES_MENU,
  ES_WORKSPACE,
  ES_BRUSHES,
  ES_LAYERS,
  ES_COLOR,
  ES_MANGA_AND_3D,
  ES_SETTINGS,
  ES_PROJECT,
  ES_MESSAGES,
  ES_NJN
);

export {
  ES_COMMON,
  ES_MENU,
  ES_WORKSPACE,
  ES_BRUSHES,
  ES_LAYERS,
  ES_COLOR,
  ES_MANGA_AND_3D,
  ES_SETTINGS,
  ES_PROJECT,
  ES_MESSAGES,
  ES_NJN,
};
