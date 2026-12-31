import React, { useCallback } from 'react';
import { CheckCircle2, Loader2 } from 'lucide-react';
import {
  AdjustmentType,
  AdjustmentLayerData,
  CanvasTextureSettings,
  FilterType,
  LayerItem,
  LayerStyles,
  NewCanvasOptions,
} from '../types/editor';
import { AppSettings, ResizeCanvasOptions } from '../types/settings';
import { CollabPeer, CollabRole, ConnectionStatus, SessionHostInfo } from '../types/multiplayer';
import { ParsedCollabTarget } from '../services/multiplayerService';
import { CrashedSessionInfo } from '../services/recoveryService';
import { TonalCorrectionType } from '../utils/toolConfigs';
import { isAdjustmentFilter, type AdjustmentFilterType } from '../utils/filterDefinitions';
import { AnyFilterParams, AnyTonalParams } from '../hooks/useTonalAndFilterActions';
import { useDocumentStore, useUiStore, uiStoreActions } from '../stores';
import { useProjectStore } from '../stores/useProjectStore';
import { useUpdaterStore } from '../stores/useUpdaterStore';
import type { SettingsTab } from './SettingsModal';
import type { SimpleToneSettings } from './SimpleToneModal';
import { SaveDocumentResult } from '../utils/appCloseFlow';
import { useI18n } from '../i18n';

const ADJUSTMENT_TYPE_OF_FILTER = {
  'tone-curve': 'curves',
  'gradient-map': 'gradient-map',
  'color-balance': 'color-balance',
} as const satisfies Record<AdjustmentFilterType, string>;

const CrashRecoveryModal = React.lazy(() =>
  import('./CrashRecoveryModal').then((m) => ({ default: m.CrashRecoveryModal }))
);
const NewProjectModal = React.lazy(() =>
  import('./NewProjectModal').then((m) => ({ default: m.NewProjectModal }))
);
const ExportPagesModal = React.lazy(() =>
  import('./ExportPagesModal').then((m) => ({ default: m.ExportPagesModal }))
);
const PageNumbersModal = React.lazy(() =>
  import('./PageNumbersModal').then((m) => ({ default: m.PageNumbersModal }))
);
const NewCanvasModal = React.lazy(() =>
  import('./NewCanvasModal').then((m) => ({ default: m.NewCanvasModal }))
);
const CanvasTextureModal = React.lazy(() =>
  import('./CanvasTextureModal').then((m) => ({ default: m.CanvasTextureModal }))
);
const ClipStudioImportModal = React.lazy(() =>
  import('./ClipStudioImportModal').then((m) => ({ default: m.ClipStudioImportModal }))
);
const ResizeCanvasModal = React.lazy(() =>
  import('./ResizeCanvasModal').then((m) => ({ default: m.ResizeCanvasModal }))
);
const SettingsModal = React.lazy(() =>
  import('./SettingsModal').then((m) => ({ default: m.SettingsModal }))
);
const FontsModal = React.lazy(() =>
  import('./FontsModal').then((m) => ({ default: m.FontsModal }))
);
const AboutModal = React.lazy(() =>
  import('./AboutModal').then((m) => ({ default: m.AboutModal }))
);
const TonalCorrectionModal = React.lazy(() =>
  import('./TonalCorrectionModal').then((m) => ({ default: m.TonalCorrectionModal }))
);
const AdjustmentModal = React.lazy(() =>
  import('./AdjustmentModal').then((m) => ({ default: m.AdjustmentModal }))
);
const LayerStylesModal = React.lazy(() =>
  import('./LayerStylesModal').then((m) => ({ default: m.LayerStylesModal }))
);
const SimpleToneModal = React.lazy(() =>
  import('./SimpleToneModal').then((m) => ({ default: m.SimpleToneModal }))
);
const HostModal = React.lazy(() =>
  import('./HostModal').then((m) => ({ default: m.HostModal }))
);
const ClipboardInviteToast = React.lazy(() =>
  import('./ClipboardInviteToast').then((m) => ({ default: m.ClipboardInviteToast }))
);
const WebLandingModal = React.lazy(() =>
  import('./WebLandingModal').then((m) => ({ default: m.WebLandingModal }))
);
const TimelapseExportModal = React.lazy(() =>
  import('./TimelapseExportModal').then((m) => ({ default: m.TimelapseExportModal }))
);
const UpdateModal = React.lazy(() =>
  import('./UpdateModal').then((m) => ({ default: m.UpdateModal }))
);
const UpdateToast = React.lazy(() =>
  import('./UpdateToast').then((m) => ({ default: m.UpdateToast }))
);
const BrushStudioModal = React.lazy(() =>
  import('./BrushStudioModal').then((m) => ({ default: m.BrushStudioModal }))
);
const CloseConfirmModal = React.lazy(() =>
  import('./CloseConfirmModal').then((m) => ({ default: m.CloseConfirmModal }))
);
const ConfirmDialogModal = React.lazy(() =>
  import('./ConfirmDialogModal').then((m) => ({ default: m.ConfirmDialogModal }))
);
const FilterModal = React.lazy(() =>
  import('./FilterModal').then((m) => ({ default: m.FilterModal }))
);

export type InviteLinkPayload = ParsedCollabTarget;

export interface ModalHostProps {
  layers: LayerItem[];
  activeLayer: LayerItem | undefined;
  getEffectiveOpacity: (layer: LayerItem) => number;
  isLayerEffectivelyVisible: (layer: LayerItem) => boolean;
  handleCreateNewCanvas: (options: NewCanvasOptions) => void;
  handlePreviewCanvasTexture?: (next: CanvasTextureSettings | null) => void;
  handleApplyCanvasTexture?: (
    next: CanvasTextureSettings | null,
    initialTexture: CanvasTextureSettings | null
  ) => void;
  handleResizeCanvas: (options: ResizeCanvasOptions) => void;
  selectionBounds?: { x: number; y: number; width: number; height: number } | null;
  handleUpdateSettings: (newSettings: AppSettings) => void;
  handleRestoreCrashedSession: (session: CrashedSessionInfo) => Promise<void>;
  handleDiscardCrashedSession: (session: CrashedSessionInfo) => Promise<void>;
  handleDiscardAllCrashedSessions: (sessions: CrashedSessionInfo[]) => Promise<void>;
  handleTonalCancel: () => void;
  handleTonalApply: (type: TonalCorrectionType, params: AnyTonalParams) => void;
  handleTonalPreviewChange: (
    type: TonalCorrectionType,
    params: AnyTonalParams,
    enabled: boolean
  ) => void;
  handleApplyFilter: (type: FilterType, params?: AnyFilterParams) => void;
  handleFilterPreviewChange: (type: FilterType, params: AnyFilterParams, enabled: boolean) => void;
  handleFilterClose: () => void;
  handleApplyAdjustment: (
    type: AdjustmentType,
    data: AdjustmentLayerData
  ) => void;
  handleApplyLayerStyles: (styles: LayerStyles) => void;
  handlePreviewLayerStyles: (styles: LayerStyles | null) => void;
  handleConfirmTone: (settings: SimpleToneSettings) => void;
  // Multiplayer modal props
  isHostModalOpen: boolean;
  setIsHostModalOpen: (open: boolean) => void;
  isCollabHost: boolean;
  isCollabConnected: boolean;
  collabConnectionStatus?: ConnectionStatus;
  collabReconnectAttempt?: number;
  collabMyRole?: CollabRole;
  collabHostInfo: SessionHostInfo | null;
  collabPeers: CollabPeer[];
  collabBannedPeerIds?: string[];
  collabMyPeer: CollabPeer;
  updateMyName: (name: string) => void;
  handleStartHosting: (
    roomName: string,
    port: number,
    hostNickname?: string,
    isGlobal?: boolean,
    onStatus?: (status: string) => void
  ) => Promise<boolean | SessionHostInfo>;
  handleStartWebRtcHosting?: (
    roomName: string,
    hostNickname?: string,
    onStatus?: (status: string) => void
  ) => Promise<boolean | SessionHostInfo>;
  stopHosting: () => void;
  joinByInviteUrl: (
    rawUrl: string,
    nickname?: string,
    persistName?: boolean,
    secretOverride?: string
  ) => Promise<boolean>;
  leaveRoom: () => void;
  onSetPeerRole?: (peerId: string | number, role: 'editor' | 'viewer') => void;
  onKickPeer?: (peerId: string | number) => void;
  onBanPeer?: (peerId: string | number) => void;
  onUnbanPeer?: (peerId: string | number) => void;
  followingPeerId?: string | number | null;
  onToggleFollowPeer?: (peerId: string | number) => void;
  grabbingPeerId?: string | number | null;
  onGrabPeerBrush?: (peerId: string | number) => void;
  clipboardInvite: InviteLinkPayload | null;
  setClipboardInvite: (invite: InviteLinkPayload | null) => void;
  webLandingInvite: InviteLinkPayload | null;
  setWebLandingInvite: (invite: InviteLinkPayload | null) => void;
  joinRoom: (
    host: string,
    port: number,
    roomName: string,
    name?: string,
    token?: string,
    isSecureOverride?: boolean,
    persistName?: boolean,
    wsPath?: string
  ) => Promise<boolean>;
  onCaptureTimelapseNow?: () => void;
  handleSave?: () => void;
  handleSaveDocumentById: (docId: string) => Promise<SaveDocumentResult>;
  handleForceCloseDocument?: (docId: string) => void;
  showToast: (msg: string) => void;
}

export const ModalHost: React.FC<ModalHostProps> = React.memo(
  ({
    layers,
    activeLayer,
    getEffectiveOpacity: _getEffectiveOpacity,
    isLayerEffectivelyVisible: _isLayerEffectivelyVisible,
    handleCreateNewCanvas,
    handlePreviewCanvasTexture,
    handleApplyCanvasTexture,
    handleResizeCanvas,
    selectionBounds = null,
    handleUpdateSettings,
    handleRestoreCrashedSession,
    handleDiscardCrashedSession,
    handleDiscardAllCrashedSessions,
    handleTonalCancel,
    handleTonalApply,
    handleTonalPreviewChange,
    handleApplyFilter,
    handleFilterPreviewChange,
    handleFilterClose,
    handleApplyAdjustment,
    handleApplyLayerStyles,
    handlePreviewLayerStyles,
    handleConfirmTone,
    isHostModalOpen,
    setIsHostModalOpen,
    isCollabHost,
    isCollabConnected,
    collabConnectionStatus,
    collabReconnectAttempt,
    collabMyRole,
    collabHostInfo,
    collabPeers,
    collabBannedPeerIds,
    collabMyPeer,
    updateMyName,
    handleStartHosting,
    handleStartWebRtcHosting,
    stopHosting,
    joinByInviteUrl,
    leaveRoom,
    onSetPeerRole,
    onKickPeer,
    onBanPeer,
    onUnbanPeer,
    followingPeerId,
    onToggleFollowPeer,
    grabbingPeerId,
    onGrabPeerBrush,
    clipboardInvite,
    setClipboardInvite,
    webLandingInvite,
    setWebLandingInvite,
    joinRoom,
    onCaptureTimelapseNow,
    handleSave,
    handleSaveDocumentById,
    handleForceCloseDocument,
    showToast,
  }) => {
    const { t } = useI18n();
    const dimensions = useDocumentStore((s) => s.dimensions);
    const documents = useDocumentStore((s) => s.documents);
    const activeDocumentId = useDocumentStore((s) => s.activeDocumentId);

    const isRecoveryModalOpen = useUiStore((s) => s.isRecoveryModalOpen);
    const crashedSessions = useUiStore((s) => s.crashedSessions);
    const isNewCanvasModalOpen = useUiStore((s) => s.isNewCanvasModalOpen);
    const isNewProjectModalOpen = useUiStore((s) => s.isNewProjectModalOpen);
    const isExportPagesModalOpen = useUiStore((s) => s.isExportPagesModalOpen);
    const isPageNumbersModalOpen = useUiStore((s) => s.isPageNumbersModalOpen);
    const isProjectSettingsModalOpen = useUiStore((s) => s.isProjectSettingsModalOpen);
    const project = useProjectStore((s) => s.project);
    const isCanvasTextureModalOpen = useUiStore((s) => s.isCanvasTextureModalOpen);
    const isClipStudioImportOpen = useUiStore((s) => s.isClipStudioImportOpen);
    const isResizeCanvasModalOpen = useUiStore((s) => s.isResizeCanvasModalOpen);
    const isSettingsModalOpen = useUiStore((s) => s.isSettingsModalOpen);
    const settingsModalInitialTab = useUiStore((s) => s.settingsModalInitialTab);
    const settingsModalInitialSearch = useUiStore((s) => s.settingsModalInitialSearch);
    const isAboutModalOpen = useUiStore((s) => s.isAboutModalOpen);
    const isFontsModalOpen = useUiStore((s) => s.isFontsModalOpen);
    const appSettings = useUiStore((s) => s.appSettings);
    const tonalModalState = useUiStore((s) => s.tonalModalState);
    const filterModalState = useUiStore((s) => s.filterModalState);
    const adjustmentModalState = useUiStore((s) => s.adjustmentModalState);
    const handleAdjustmentFilterPreview = useCallback(
      (data: AdjustmentLayerData | null, enabled: boolean) => {
        if (data) handleFilterPreviewChange(filterModalState.type, data, enabled);
      },
      [handleFilterPreviewChange, filterModalState.type]
    );
    const layerStylesModalState = useUiStore((s) => s.layerStylesModalState);
    const isToneModalOpen = useUiStore((s) => s.isToneModalOpen);
    const isTimelapseExportModalOpen = useUiStore((s) => s.isTimelapseExportModalOpen);
    const isBrushStudioModalOpen = useUiStore((s) => s.isBrushStudioModalOpen);
    const isLoadingFile = useUiStore((s) => s.isLoadingFile);
    const loadingStatus = useUiStore((s) => s.loadingStatus);
    const toastMessage = useUiStore((s) => s.toastMessage);
    const hasAppClosePrompt = useUiStore((s) => Boolean(s.appClosePrompt?.isOpen));
    const isAppDialogOpen = useUiStore((s) => s.appDialog.isOpen);
    const isUpdateModalOpen = useUpdaterStore((s) => s.isModalOpen);
    const showUpdateToast = useUpdaterStore(
      (s) => s.status === 'available' && Boolean(s.availableVersion) && !s.isBannerDismissed && !s.isModalOpen
    );

    const colorMode = useDocumentStore((s) => s.colorMode);
    const canvasTexture = useDocumentStore((s) => s.canvasTexture);

    const activeDoc = documents.find((d) => d.id === activeDocumentId);

    return (
      <>
        {isRecoveryModalOpen && (
          <React.Suspense fallback={null}>
            <CrashRecoveryModal
              isOpen={isRecoveryModalOpen}
              sessions={crashedSessions}
              onRestore={handleRestoreCrashedSession}
              onDiscard={handleDiscardCrashedSession}
              onDiscardAll={handleDiscardAllCrashedSessions}
              onClose={() => uiStoreActions.setRecoveryModal(false)}
            />
          </React.Suspense>
        )}

        {isNewCanvasModalOpen && (
          <React.Suspense fallback={null}>
            <NewCanvasModal
              isOpen={isNewCanvasModalOpen}
              onClose={() => uiStoreActions.setNewCanvasModalOpen(false)}
              onCreate={handleCreateNewCanvas}
              initialWidth={activeDoc ? dimensions.width : (appSettings.defaultWidth || 1920)}
              initialHeight={activeDoc ? dimensions.height : (appSettings.defaultHeight || 1080)}
              initialDpi={activeDoc ? (dimensions.dpi || 300) : (appSettings.defaultDpi || 300)}
              initialColorMode={activeDoc ? colorMode : (appSettings.defaultColorMode || 'color')}
              initialName={t('Untitled')}
            />
          </React.Suspense>
        )}

        {isNewProjectModalOpen && (
          <React.Suspense fallback={null}>
            <NewProjectModal onClose={() => uiStoreActions.setNewProjectModalOpen(false)} />
          </React.Suspense>
        )}

        {isExportPagesModalOpen && (
          <React.Suspense fallback={null}>
            <ExportPagesModal onClose={() => uiStoreActions.setExportPagesModalOpen(false)} />
          </React.Suspense>
        )}

        {isPageNumbersModalOpen && (
          <React.Suspense fallback={null}>
            <PageNumbersModal onClose={() => uiStoreActions.setPageNumbersModalOpen(false)} />
          </React.Suspense>
        )}
        {isProjectSettingsModalOpen && project && (
          <React.Suspense fallback={null}>
            <NewProjectModal
              project={project}
              onClose={() => uiStoreActions.setProjectSettingsModalOpen(false)}
            />
          </React.Suspense>
        )}

        {isCanvasTextureModalOpen && (
          <React.Suspense fallback={null}>
            <CanvasTextureModal
              isOpen={isCanvasTextureModalOpen}
              currentTexture={canvasTexture}
              onPreview={(next) => handlePreviewCanvasTexture?.(next)}
              onApply={(next, initial) => handleApplyCanvasTexture?.(next, initial)}
              onClose={() => uiStoreActions.setCanvasTextureModalOpen(false)}
            />
          </React.Suspense>
        )}

        {isClipStudioImportOpen && (
          <React.Suspense fallback={null}>
            <ClipStudioImportModal onClose={() => uiStoreActions.setClipStudioImportOpen(false)} />
          </React.Suspense>
        )}

        {isResizeCanvasModalOpen && (
          <React.Suspense fallback={null}>
            <ResizeCanvasModal
              isOpen={isResizeCanvasModalOpen}
              onClose={() => uiStoreActions.setResizeCanvasModalOpen(false)}
              currentDimensions={dimensions}
              onResize={handleResizeCanvas}
              selectionBounds={selectionBounds}
            />
          </React.Suspense>
        )}

        {isSettingsModalOpen && (
          <React.Suspense fallback={null}>
            <SettingsModal
              isOpen={isSettingsModalOpen}
              onClose={() => uiStoreActions.setSettingsModalOpen(false)}
              onOpenAppearanceStudio={() => uiStoreActions.setAppearanceStudioOpen(true)}
              initialTab={settingsModalInitialTab as SettingsTab | null}
              initialSearch={settingsModalInitialSearch}
              settings={appSettings}
              onUpdateSettings={handleUpdateSettings}
              onShowToast={showToast}
            />
          </React.Suspense>
        )}

        {isFontsModalOpen && (
          <React.Suspense fallback={null}>
            <FontsModal onClose={() => uiStoreActions.setFontsModalOpen(false)} />
          </React.Suspense>
        )}

        {isAboutModalOpen && (
          <React.Suspense fallback={null}>
            <AboutModal
              isOpen={isAboutModalOpen}
              onClose={() => uiStoreActions.setAboutModalOpen(false)}
              showToast={showToast}
            />
          </React.Suspense>
        )}

        {isBrushStudioModalOpen && (
          <React.Suspense fallback={null}>
            <BrushStudioModal
              isOpen={isBrushStudioModalOpen}
              onClose={() => uiStoreActions.setBrushStudioModalOpen(false)}
              showToast={showToast}
            />
          </React.Suspense>
        )}

        {tonalModalState.isOpen && (
          <React.Suspense fallback={null}>
            <TonalCorrectionModal
              isOpen={tonalModalState.isOpen}
              type={tonalModalState.type}
              histograms={tonalModalState.histograms}
              selectionMask={tonalModalState.selectionMask}
              onClose={handleTonalCancel}
              onApply={handleTonalApply}
              onPreviewChange={handleTonalPreviewChange}
            />
          </React.Suspense>
        )}

        {filterModalState.isOpen && (
          <React.Suspense fallback={null}>
            {isAdjustmentFilter(filterModalState.type) ? (
              <AdjustmentModal
                key={filterModalState.type}
                isOpen
                mode="filter"
                initialType={ADJUSTMENT_TYPE_OF_FILTER[filterModalState.type]}
                onClose={handleFilterClose}
                onApply={(_type, data) => handleApplyFilter(filterModalState.type, data)}
                onPreviewChange={handleAdjustmentFilterPreview}
              />
            ) : (
              <FilterModal
                key={filterModalState.type}
                isOpen
                type={filterModalState.type}
                onClose={handleFilterClose}
                onApply={handleApplyFilter}
                onPreviewChange={handleFilterPreviewChange}
              />
            )}
          </React.Suspense>
        )}

        {adjustmentModalState.isOpen && (
          <React.Suspense fallback={null}>
            <AdjustmentModal
              isOpen={adjustmentModalState.isOpen}
              initialType={adjustmentModalState.initialType || 'curves'}
              initialData={
                adjustmentModalState.layerId
                  ? layers.find((l) => l.id === adjustmentModalState.layerId)?.adjustmentData
                  : undefined
              }
              editingLayerId={adjustmentModalState.layerId}
              onApply={handleApplyAdjustment}
              onClose={() => uiStoreActions.setAdjustmentModalState({ isOpen: false })}
            />
          </React.Suspense>
        )}

        {layerStylesModalState.isOpen && (
          <React.Suspense fallback={null}>
            <LayerStylesModal
              isOpen={layerStylesModalState.isOpen}
              layerName={
                layers.find((l) => l.id === layerStylesModalState.layerId)?.name || t('Layer')
              }
              initialStyles={layers.find((l) => l.id === layerStylesModalState.layerId)?.styles}
              onClose={() => uiStoreActions.setLayerStylesModalState({ isOpen: false })}
              onApply={handleApplyLayerStyles}
              onPreview={handlePreviewLayerStyles}
            />
          </React.Suspense>
        )}

        {isToneModalOpen && (
          <React.Suspense fallback={null}>
            <SimpleToneModal
              isOpen={isToneModalOpen}
              onClose={() => uiStoreActions.setToneModalOpen(false)}
              onConfirm={handleConfirmTone}
              initialFrequency={activeLayer?.toneFrequency || activeDoc?.defaultFrequency || 60}
              initialDensity={activeLayer?.toneDensity || 40}
              dpi={dimensions.dpi ?? 600}
              hasSelection={Boolean(selectionBounds)}
            />
          </React.Suspense>
        )}

        {isHostModalOpen && (
          <React.Suspense fallback={null}>
            <HostModal
              isOpen={isHostModalOpen}
              onClose={() => setIsHostModalOpen(false)}
              isHost={isCollabHost}
              isConnected={isCollabConnected}
              connectionStatus={collabConnectionStatus}
              reconnectAttempt={collabReconnectAttempt}
              myRole={collabMyRole}
              hostInfo={collabHostInfo}
              peers={collabPeers}
              bannedPeerIds={collabBannedPeerIds}
              myPeer={collabMyPeer}
              onUpdateMyName={updateMyName}
              onStartHosting={handleStartHosting}
              onStartWebRtcHosting={handleStartWebRtcHosting}
              onStopHosting={stopHosting}
              onJoinByInviteUrl={joinByInviteUrl}
              onLeaveRoom={leaveRoom}
              onSetPeerRole={onSetPeerRole}
              onKickPeer={onKickPeer}
              onBanPeer={onBanPeer}
              onUnbanPeer={onUnbanPeer}
              followingPeerId={followingPeerId}
              onToggleFollowPeer={onToggleFollowPeer}
              grabbingPeerId={grabbingPeerId}
              onGrabPeerBrush={onGrabPeerBrush}
              showToast={showToast}
            />
          </React.Suspense>
        )}

        {clipboardInvite && (
          <React.Suspense fallback={null}>
            <ClipboardInviteToast
              invite={clipboardInvite}
              onJoin={(h, p, r, t, isSecure) =>
                void joinRoom(
                  h,
                  p,
                  r,
                  collabMyPeer.name,
                  t,
                  isSecure,
                  false,
                  clipboardInvite && (!('kind' in clipboardInvite) || clipboardInvite.kind === 'ws')
                    ? clipboardInvite.wsPath
                    : undefined
                )
              }
              onJoinTarget={(target) => {
                void joinByInviteUrl(target.url, collabMyPeer.name, false);
              }}
              onDismiss={() => setClipboardInvite(null)}
            />
          </React.Suspense>
        )}

        {webLandingInvite && (
          <React.Suspense fallback={null}>
            <WebLandingModal
              invite={webLandingInvite}
              onJoinInBrowser={(name, h, p, r, t, isSecure, persistName) => {
                if (persistName) {
                  updateMyName(name);
                }
                void joinRoom(h, p, r, name, t, isSecure, Boolean(persistName));
              }}
              onJoinTargetInBrowser={(name, target, persistName) => {
                if (persistName) {
                  updateMyName(name);
                }
                void joinByInviteUrl(target.url, name, Boolean(persistName));
              }}
              onDismiss={() => setWebLandingInvite(null)}
            />
          </React.Suspense>
        )}

        {isTimelapseExportModalOpen && (
          <React.Suspense fallback={null}>
            <TimelapseExportModal
              isOpen={isTimelapseExportModalOpen}
              onClose={() => uiStoreActions.setTimelapseExportModalOpen(false)}
              documentId={activeDocumentId}
              documentName={activeDoc?.name || 'artwork'}
              onCaptureNow={onCaptureTimelapseNow}
              showToast={showToast}
            />
          </React.Suspense>
        )}

        {isUpdateModalOpen && (
          <React.Suspense fallback={null}>
            <UpdateModal
              hasActiveCollabSession={Boolean(isCollabHost || collabHostInfo)}
              onSaveFirst={handleSave}
            />
          </React.Suspense>
        )}

        {showUpdateToast && (
          <React.Suspense fallback={null}>
            <UpdateToast />
          </React.Suspense>
        )}

        {hasAppClosePrompt && (
          <React.Suspense fallback={null}>
            <CloseConfirmModal
              onSaveDocumentById={handleSaveDocumentById}
              onCloseDocumentById={handleForceCloseDocument}
            />
          </React.Suspense>
        )}

        {isAppDialogOpen && (
          <React.Suspense fallback={null}>
            <ConfirmDialogModal />
          </React.Suspense>
        )}

        {isLoadingFile && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-ui-overlay select-none">
            <div className="bg-ui-panel border border-ui-default rounded-ui-lg shadow-ui-popover px-5 py-3.5 flex items-center gap-3 text-xs text-ui-primary">
              <Loader2 className="w-4 h-4 text-ui-accent animate-spin" />
              <div className="flex flex-col">
                <span className="font-medium text-xs">
                  {loadingStatus || t('Opening Document...')}
                </span>
                <span className="text-ui-muted text-[10px]">
                  {loadingStatus && /sav|export|composit|encod|保存|書き出|合成|エンコード/i.test(loadingStatus)
                    ? t('Processing layers and tile data')
                    : t('Extracting layers and pixel data')}
                </span>
              </div>
            </div>
          </div>
        )}

        {toastMessage && (
          <div className="fixed bottom-5 right-5 z-50 bg-ui-floating border border-ui-default text-ui-primary px-3.5 py-2 rounded-ui-lg shadow-ui-floating flex items-center gap-2 text-xs">
            <CheckCircle2 className="w-3.5 h-3.5 text-ui-accent" />
            <span className="font-medium">{toastMessage}</span>
          </div>
        )}
      </>
    );
  }
);

ModalHost.displayName = 'ModalHost';
