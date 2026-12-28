import { scene3DBridge, toolStoreActions, uiStoreActions } from '../stores';

/** Opens the 3D stage if needed and runs `place` as soon as it can take models. */
export function whenStageReady(place: () => void): void {
  toolStoreActions.selectTool('3d');
  if (scene3DBridge.loadFile) {
    place();
    return;
  }
  (scene3DBridge.onReady ??= []).push(place);
  uiStoreActions.set3DLayerOpen(true);
}
