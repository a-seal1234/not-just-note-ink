import React, { useCallback, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, ImagePlus, Move, Pencil, Trash2 } from 'lucide-react';
import {
  isDedicatedToneLayer,
  resolveToneDensityType,
  type LayerItem,
  type ToneDotShape,
  type ToneLayerSettings,
} from '../../types/editor';
import { ScrubSlider, ToggleSwitch } from '../ui';
import { useI18n } from '../../i18n';
import {
  DEFAULT_ROUGHEN_TEXTURE_ID,
  DEFAULT_TONE_POSTERIZE,
  DEFAULT_TONE_TEXTURE_ID,
  TONE_BUILTIN_TEXTURES,
  TONE_DEFAULTS,
  TONE_FREQUENCY_PRESETS,
  TONE_SHAPE_CATALOG,
  builtinToneTextureMeta,
  toneShapeUsesLattice,
} from '../../utils/toneCatalog';
import {
  TONE_TEXTURE_FILE_ACCEPT,
  deleteToneTexture,
  importToneTextureFile,
  isImportableToneImage,
  renameToneTexture,
  useToneTextureLibrary,
} from '../../services/toneTextureLibrary';
import type { NativeToneSwatchRequest } from '../../utils/nativeEngineBridge';
import { TonePosterizeControl } from './TonePosterizeControl';
import { ToneSwatch } from './ToneSwatch';
import { useDocumentStore } from '../../stores';

const SHAPE_TILE = 38;
const TEX_TILE = 44;

function shapeTileRequest(shape: ToneDotShape): NativeToneSwatchRequest {
  return {
    dotShape: shape,
    frequency: 60,
    angle: 0,
    // ~18 px cells so each motif reads clearly in a 38 px tile.
    dpi: 1080,
    width: SHAPE_TILE,
    height: SHAPE_TILE,
    density: 0.36,
    noiseSize: 1.5,
    noiseFactor: 30,
    textureId: DEFAULT_TONE_TEXTURE_ID,
    textureScale: 100,
  };
}

function textureTileRequest(textureId: string): NativeToneSwatchRequest {
  return {
    dotShape: 'texture',
    frequency: 60,
    angle: 0,
    width: TEX_TILE,
    height: TEX_TILE,
    density: 0.45,
    textureId,
    textureScale: 100,
  };
}

/** Engine swatch request mirroring a layer's tone settings (for gradient / flat previews). */
export function toneSettingsToSwatchRequest(
  s: ToneLayerSettings,
  base: { width: number; height: number; dpi: number; density?: number; gradient?: boolean }
): NativeToneSwatchRequest {
  const densityType = s.toneDensityType ?? 'image';
  return {
    dotShape: s.toneDotShape ?? 'circle',
    densityType,
    posterize: densityType === 'image' ? s.tonePosterize : undefined,
    frequency: s.toneFrequency ?? 60,
    angle: s.toneAngle ?? 45,
    noiseSize: s.toneNoiseSize,
    noiseFactor: s.toneNoiseFactor,
    offsetX: s.toneOffsetX,
    offsetY: s.toneOffsetY,
    textureId: s.toneTextureId,
    textureScale: s.toneTextureScale,
    textureMix: s.toneTextureMix,
    textureInvert: s.toneTextureInvert,
    width: base.width,
    height: base.height,
    dpi: base.dpi,
    density: base.density,
    gradient: base.gradient,
  };
}

// ---------------------------------------------------------------------------
// Shape picker
// ---------------------------------------------------------------------------

interface ToneShapePickerProps {
  value: ToneDotShape;
  onChange: (shape: ToneDotShape) => void;
}

export const ToneShapePicker: React.FC<ToneShapePickerProps> = ({ value, onChange }) => {
  const { tc } = useI18n();
  const [open, setOpen] = useState(false);
  const current = TONE_SHAPE_CATALOG.find((s) => s.id === value) ?? TONE_SHAPE_CATALOG[0];
  return (
    <div className="space-y-1" data-testid="tone-shape-picker">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className="w-full h-7 pl-0.5 pr-1.5 flex items-center gap-2 rounded-ui-xs bg-ui-input border border-ui-subtle hover:border-ui-default text-[10px] text-ui-primary cursor-pointer"
      >
        <ToneSwatch
          request={shapeTileRequest(current.id)}
          className="w-6 h-6 rounded-[2px] border border-ui-subtle shrink-0"
        />
        <span className="flex-1 text-left truncate">{tc('toneShape', current.label)}</span>
        {open ? (
          <ChevronDown className="w-3 h-3 text-ui-muted" />
        ) : (
          <ChevronRight className="w-3 h-3 text-ui-muted" />
        )}
      </button>
      {open && (
        <div
          role="listbox"
          aria-label={tc('toneShape', 'Dot shape')}
          className="grid gap-1 p-1 rounded-ui-xs bg-ui-header border border-ui-subtle"
          style={{ gridTemplateColumns: `repeat(auto-fill, minmax(${SHAPE_TILE}px, 1fr))` }}
        >
          {TONE_SHAPE_CATALOG.map((s) => {
            const selected = s.id === value;
            const label = tc('toneShape', s.label);
            return (
              <button
                key={s.id}
                type="button"
                role="option"
                aria-selected={selected}
                title={label}
                aria-label={label}
                data-testid={`tone-shape-${s.id}`}
                onClick={() => {
                  onChange(s.id);
                  setOpen(false);
                }}
                className={`aspect-square rounded-[3px] overflow-hidden border cursor-pointer transition-colors ${
                  selected
                    ? 'border-ui-accent ring-1 ring-ui-accent'
                    : 'border-ui-subtle hover:border-ui-default'
                }`}
              >
                <ToneSwatch request={shapeTileRequest(s.id)} className="w-full h-full block" />
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
};

// ---------------------------------------------------------------------------
// Texture picker (built-ins + user library + import)
// ---------------------------------------------------------------------------

interface ToneTexturePickerProps {
  value: string | undefined;
  onChange: (textureId: string) => void;
  onError?: (message: string) => void;
}

export const ToneTexturePicker: React.FC<ToneTexturePickerProps> = ({ value, onChange, onError }) => {
  const { t, tc } = useI18n();
  const library = useToneTextureLibrary();
  const fileRef = useRef<HTMLInputElement>(null);
  const [seamless, setSeamless] = useState(true);
  const [flatten, setFlatten] = useState(true);
  const [busy, setBusy] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [renaming, setRenaming] = useState(false);

  const selectedUser = useMemo(() => library.find((e) => e.id === value), [library, value]);
  const selectedBuiltin = builtinToneTextureMeta(value);
  const missingUser = Boolean(value?.startsWith('user:') && !selectedUser);

  const importFiles = useCallback(
    async (files: File[]) => {
      const images = files.filter(isImportableToneImage);
      if (images.length === 0) {
        onError?.(t('Drop an image file (PNG, JPEG, WebP…).'));
        return;
      }
      setBusy(true);
      try {
        let last: string | null = null;
        for (const f of images) {
          const entry = await importToneTextureFile(f, { seamless, flatten });
          last = entry.id;
        }
        if (last) onChange(last);
      } catch (err) {
        onError?.(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    },
    [onChange, onError, seamless, flatten, t]
  );

  const tileClass = (selected: boolean) =>
    `relative aspect-square rounded-[3px] overflow-hidden border cursor-pointer transition-colors ${
      selected ? 'border-ui-accent ring-1 ring-ui-accent' : 'border-ui-subtle hover:border-ui-default'
    }`;

  const selectedName = selectedUser
    ? selectedUser.name
    : selectedBuiltin
      ? tc('toneTexture', selectedBuiltin.label)
      : missingUser
        ? t('Embedded texture')
        : '—';

  return (
    <div
      className={`space-y-1 rounded-ui-xs ${dragOver ? 'outline outline-1 outline-ui-accent' : ''}`}
      data-testid="tone-texture-picker"
      onDragOver={(e) => {
        if (Array.from(e.dataTransfer.types).includes('Files')) {
          e.preventDefault();
          e.stopPropagation();
          e.dataTransfer.dropEffect = 'copy';
          setDragOver(true);
        }
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(e) => {
        if (e.dataTransfer.files.length === 0) return;
        e.preventDefault();
        e.stopPropagation();
        setDragOver(false);
        void importFiles(Array.from(e.dataTransfer.files));
      }}
    >
      <div className="flex items-center justify-between text-[10px]">
        <span className="text-ui-muted">{t('Texture')}</span>
        <span className="text-ui-secondary truncate max-w-[60%]" title={selectedName}>
          {selectedName}
        </span>
      </div>
      <div
        className="grid gap-1 p-1 rounded-ui-xs bg-ui-header border border-ui-subtle max-h-[168px] overflow-y-auto"
        style={{ gridTemplateColumns: `repeat(auto-fill, minmax(${TEX_TILE - 8}px, 1fr))` }}
      >
        <button
          type="button"
          disabled={busy}
          onClick={() => fileRef.current?.click()}
          title={t('Import texture image… (or drop files here)')}
          aria-label={t('Import texture image')}
          data-testid="tone-texture-import"
          className="aspect-square rounded-[3px] border border-dashed border-ui-default hover:border-ui-accent text-ui-muted hover:text-ui-accent flex items-center justify-center cursor-pointer disabled:opacity-50"
        >
          <ImagePlus className="w-4 h-4" />
        </button>
        {library.map((e) => (
          <button
            key={e.id}
            type="button"
            title={`${e.name} · ${e.width}×${e.height}`}
            aria-label={e.name}
            onClick={() => onChange(e.id)}
            className={tileClass(e.id === value)}
          >
            {e.thumbnail ? (
              <img src={e.thumbnail} alt="" className="w-full h-full object-cover block" draggable={false} />
            ) : (
              <ToneSwatch request={textureTileRequest(e.id)} className="w-full h-full block" />
            )}
          </button>
        ))}
        {TONE_BUILTIN_TEXTURES.map((b) => (
          <button
            key={b.id}
            type="button"
            title={tc('toneTexture', b.label)}
            aria-label={tc('toneTexture', b.label)}
            data-testid={`tone-texture-${b.id}`}
            onClick={() => onChange(b.id)}
            className={tileClass(b.id === value)}
          >
            <ToneSwatch request={textureTileRequest(b.id)} className="w-full h-full block" />
          </button>
        ))}
      </div>
      <input
        ref={fileRef}
        type="file"
        accept={TONE_TEXTURE_FILE_ACCEPT}
        multiple
        className="hidden"
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          e.target.value = '';
          if (files.length) void importFiles(files);
        }}
      />
      <div className="grid grid-cols-2 gap-x-2">
        <ToggleSwitch
          size="xs"
          label={t('Seamless import')}
          title={t('Blend the edges of imported images so they tile without visible seams')}
          checked={seamless}
          onChange={setSeamless}
        />
        <ToggleSwitch
          size="xs"
          label={t('Flatten lighting')}
          title={t('Remove uneven lighting and large blotches from imported scans/photos, keeping only the grain')}
          checked={flatten}
          onChange={setFlatten}
        />
      </div>
      <div className="flex items-center gap-1">
        {selectedUser && (
          <>
            <span className="flex-1 text-[9.5px] text-ui-muted truncate">
              {selectedUser.width}×{selectedUser.height}
            </span>
            <button
              type="button"
              title={t('Rename')}
              aria-label={t('Rename')}
              onClick={() => setRenaming((r) => !r)}
              className="w-5 h-5 flex items-center justify-center rounded-ui-xs text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover cursor-pointer"
            >
              <Pencil className="w-3 h-3" />
            </button>
            <button
              type="button"
              title={t('Remove from library')}
              aria-label={t('Remove from library')}
              onClick={() => void deleteToneTexture(selectedUser.id)}
              className="w-5 h-5 flex items-center justify-center rounded-ui-xs text-ui-muted hover:text-ui-danger hover:bg-ui-control-hover cursor-pointer"
            >
              <Trash2 className="w-3 h-3" />
            </button>
          </>
        )}
      </div>
      {selectedUser && renaming && (
        <input
          autoFocus
          defaultValue={selectedUser.name}
          maxLength={64}
          aria-label={t('Texture name')}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === 'Enter') {
              void renameToneTexture(selectedUser.id, e.currentTarget.value);
              setRenaming(false);
            } else if (e.key === 'Escape') {
              setRenaming(false);
            }
          }}
          onBlur={(e) => {
            void renameToneTexture(selectedUser.id, e.currentTarget.value);
            setRenaming(false);
          }}
          className="w-full h-5 px-1.5 text-[10px] bg-ui-input border border-ui-default rounded-ui-xs text-ui-primary"
        />
      )}
      {busy && <div className="text-[9.5px] text-ui-muted">{t('Importing texture…')}</div>}
    </div>
  );
};

// ---------------------------------------------------------------------------
// Full settings panel
// ---------------------------------------------------------------------------

export interface ToneSettingsPanelProps {
  value: ToneLayerSettings & Pick<LayerItem, 'isToneLayer'>;
  onChange: (patch: ToneLayerSettings) => void;
  /** Document DPI for the live preview strip (defaults to the active document's). */
  dpi?: number;
  /** For the new-tone dialog: it has its own frequency, angle and density. */
  isNewTone?: boolean;
  /** Show the gradient preview strip. */
  showPreview?: boolean;
  /** Starts or stops dragging the dots over the canvas. */
  onMovePattern?: () => void;
  isMovingPattern?: boolean;
  onError?: (message: string) => void;
}

const SELECT_CLASS =
  'h-6 px-1 text-[10px] bg-ui-input border border-ui-subtle rounded-ui-xs text-ui-primary cursor-pointer';

export const ToneSettingsPanel: React.FC<ToneSettingsPanelProps> = ({
  value,
  onChange,
  dpi: dpiProp,
  isNewTone = false,
  showPreview = true,
  onMovePattern,
  isMovingPattern = false,
  onError,
}) => {
  const { t } = useI18n();
  const docDpi = useDocumentStore((s) => s.dimensions?.dpi);
  const dpi = dpiProp ?? docDpi ?? 600;
  const [showAdvanced, setShowAdvanced] = useState(false);
  // Imported tones can be outside the usual range. The wider range stays while the slider moves.
  const [frequencyRange, setFrequencyRange] = useState({ min: 5, max: 85 });
  const frequency = value.toneFrequency ?? 60;
  if (frequency < frequencyRange.min || frequency > frequencyRange.max) {
    setFrequencyRange({
      min: Math.min(frequencyRange.min, Math.floor(frequency)),
      max: Math.max(frequencyRange.max, Math.ceil(frequency)),
    });
  }
  const shape = value.toneDotShape ?? 'circle';
  const isTexture = shape === 'texture';
  const isNoise = shape === 'noise';
  const lattice = toneShapeUsesLattice(shape);
  const mix = value.toneTextureMix ?? TONE_DEFAULTS.textureMix;
  const showTextureControls = isTexture || mix > 0;

  const densityType = resolveToneDensityType(value);
  // CSP names: the color puts white between the dots, the brightness leaves it empty
  const source = isDedicatedToneLayer(value) ? 'specified' : value.toneWhite ? 'color' : 'brightness';
  const posterize = value.tonePosterize ?? [];
  // The offsets of a dragged pattern can be outside the usual range too
  const offsetLimit = Math.max(
    256,
    Math.abs(value.toneOffsetX ?? 0),
    Math.abs(value.toneOffsetY ?? 0)
  );

  const previewRequest = useMemo(
    () =>
      toneSettingsToSwatchRequest(
        { ...value, toneDensityType: densityType },
        { width: 232, height: 30, dpi, gradient: true }
      ),
    [value, densityType, dpi]
  );

  return (
    <div className="space-y-2" data-testid="tone-settings-panel">
      {showPreview && (
        <ToneSwatch
          request={previewRequest}
          className="w-full h-[30px] rounded-[3px] border border-ui-subtle block"
          title={t('Preview (0–100% density, 1:1 pixels)')}
        />
      )}

      {!isNewTone && (
        <>
          {lattice && (
            <div className="flex items-center gap-1">
              <ScrubSlider
                className="flex-1"
                label={t('Frequency')}
                size="xs"
                min={frequencyRange.min}
                max={frequencyRange.max}
                step={0.5}
                defaultValue={60}
                unit=" LPI"
                value={frequency}
                onChange={(v) => onChange({ toneFrequency: v })}
              />
              <select
                aria-label={t('Frequency presets')}
                title={t('Frequency presets')}
                value={TONE_FREQUENCY_PRESETS.includes(frequency) ? frequency : ''}
                onChange={(e) => onChange({ toneFrequency: Number(e.target.value) })}
                className={`${SELECT_CLASS} w-14 shrink-0`}
              >
                <option value="" hidden />
                {TONE_FREQUENCY_PRESETS.map((lines) => (
                  <option key={lines} value={lines} className="bg-ui-elevated text-ui-primary">
                    {lines}
                  </option>
                ))}
              </select>
            </div>
          )}

          <label className="flex items-center gap-2 text-[10px] text-ui-muted">
            {t('Density')}
            <select
              value={source}
              data-testid="tone-density-source"
              onChange={(e) =>
                onChange(
                  e.target.value === 'specified'
                    ? { toneDensityType: 'specified', toneDensity: value.toneDensity ?? 40 }
                    : { toneDensityType: 'image', toneWhite: e.target.value === 'color' }
                )
              }
              className={`${SELECT_CLASS} flex-1 min-w-0`}
            >
              <option value="color" className="bg-ui-elevated text-ui-primary">
                {t('Use color of image')}
              </option>
              <option value="brightness" className="bg-ui-elevated text-ui-primary">
                {t('Use brightness of image')}
              </option>
              <option value="specified" className="bg-ui-elevated text-ui-primary">
                {t('Use specified density')}
              </option>
            </select>
          </label>
          {source === 'specified' && (
            <ScrubSlider
              label={t('Density')}
              size="xs"
              min={1}
              max={100}
              step={1}
              defaultValue={40}
              unit="%"
              value={value.toneDensity ?? 40}
              onChange={(v) => onChange({ toneDensity: Math.round(v) })}
            />
          )}

          <ToggleSwitch
            size="xs"
            label={t('Reflect layer opacity')}
            title={t('On: layer opacity lowers tone density. Off: opacity fades the 1-bit tone instead.')}
            checked={value.toneReflectOpacity !== false}
            onChange={(c) => onChange({ toneReflectOpacity: c })}
          />
          {source !== 'specified' && (
            <ToggleSwitch
              size="xs"
              label={t('Posterization')}
              title={t('Draw the shades of the layer with a few densities')}
              checked={posterize.length > 0}
              onChange={(c) => onChange({ tonePosterize: c ? DEFAULT_TONE_POSTERIZE : [] })}
            />
          )}
          {source !== 'specified' && posterize.length > 0 && (
            <TonePosterizeControl
              steps={posterize}
              onChange={(steps) => onChange({ tonePosterize: steps })}
            />
          )}
        </>
      )}

      <ToneShapePicker
        value={shape}
        onChange={(s) => {
          const patch: ToneLayerSettings = { toneDotShape: s };
          if (s === 'texture' && !value.toneTextureId) patch.toneTextureId = DEFAULT_TONE_TEXTURE_ID;
          onChange(patch);
        }}
      />

      {!isNewTone && lattice && (
        <ScrubSlider
          label={t('Angle')}
          size="xs"
          min={0}
          max={359}
          step={1}
          defaultValue={45}
          unit="°"
          value={value.toneAngle ?? 45}
          onChange={(v) => onChange({ toneAngle: Math.round(v) })}
        />
      )}

      {isNoise && (
        <>
          <ScrubSlider
            label={t('Noise size')}
            size="xs"
            min={0.5}
            max={32}
            step={0.5}
            logarithmic
            defaultValue={TONE_DEFAULTS.noiseSize}
            unit=" px"
            value={value.toneNoiseSize ?? TONE_DEFAULTS.noiseSize}
            onChange={(v) => onChange({ toneNoiseSize: v })}
          />
          <ScrubSlider
            label={t('Noise factor')}
            size="xs"
            min={0}
            max={100}
            step={1}
            defaultValue={TONE_DEFAULTS.noiseFactor}
            value={value.toneNoiseFactor ?? TONE_DEFAULTS.noiseFactor}
            onChange={(v) => onChange({ toneNoiseFactor: Math.round(v) })}
          />
        </>
      )}

      {!isTexture && !isNoise && (
        <ScrubSlider
          label={t('Texture roughness')}
          title={t('Roughen dot edges with a texture (paper, grain…)')}
          size="xs"
          min={0}
          max={100}
          step={1}
          defaultValue={0}
          unit="%"
          value={mix}
          onChange={(v) => {
            const patch: ToneLayerSettings = { toneTextureMix: Math.round(v) };
            if (v > 0 && !value.toneTextureId) patch.toneTextureId = DEFAULT_ROUGHEN_TEXTURE_ID;
            onChange(patch);
          }}
        />
      )}

      {showTextureControls && (
        <>
          <ToneTexturePicker
            value={value.toneTextureId ?? (isTexture ? DEFAULT_TONE_TEXTURE_ID : undefined)}
            onChange={(id) => onChange({ toneTextureId: id })}
            onError={onError}
          />
          <ScrubSlider
            label={t('Texture scale')}
            size="xs"
            min={10}
            max={800}
            step={1}
            logarithmic
            defaultValue={TONE_DEFAULTS.textureScale}
            unit="%"
            value={value.toneTextureScale ?? TONE_DEFAULTS.textureScale}
            onChange={(v) => onChange({ toneTextureScale: Math.round(v) })}
          />
          <ToggleSwitch
            size="xs"
            label={t('Invert texture')}
            checked={Boolean(value.toneTextureInvert)}
            onChange={(c) => onChange({ toneTextureInvert: c })}
          />
        </>
      )}

      <button
        type="button"
        onClick={() => setShowAdvanced((s) => !s)}
        aria-expanded={showAdvanced}
        className="flex items-center gap-1 text-[10px] text-ui-muted hover:text-ui-primary cursor-pointer"
      >
        {showAdvanced ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
        {t('Dot position')}
      </button>
      {showAdvanced && (
        <div className="space-y-2 pl-1">
          <ScrubSlider
            label={t('Offset X')}
            size="xs"
            min={-offsetLimit}
            max={offsetLimit}
            step={1}
            defaultValue={0}
            unit=" px"
            value={value.toneOffsetX ?? 0}
            onChange={(v) => onChange({ toneOffsetX: Math.round(v) })}
          />
          <ScrubSlider
            label={t('Offset Y')}
            size="xs"
            min={-offsetLimit}
            max={offsetLimit}
            step={1}
            defaultValue={0}
            unit=" px"
            value={value.toneOffsetY ?? 0}
            onChange={(v) => onChange({ toneOffsetY: Math.round(v) })}
          />
        </div>
      )}
      {onMovePattern && (
        <button
          type="button"
          aria-pressed={isMovingPattern}
          title={t('Drag the dots over the canvas. The area of the tone stays in place')}
          onClick={onMovePattern}
          className={`w-full h-6 px-2 flex items-center justify-center gap-1.5 rounded-ui-xs text-[10px] border cursor-pointer transition-colors ${
            isMovingPattern
              ? 'bg-ui-accent-subtle text-ui-accent border-ui-accent'
              : 'bg-ui-control hover:bg-ui-control-hover text-ui-primary border-ui-subtle'
          }`}
        >
          <Move className="w-3 h-3" />
          {t('Move tone pattern')}
        </button>
      )}
    </div>
  );
};
