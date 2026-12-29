import React, { useState } from 'react';
import { Eye, EyeOff, Maximize, Video } from 'lucide-react';
import { useI18n } from '../i18n';
import type { AnimationCamera } from '../types/editor';
import { useAnimationCameraStore } from '../stores/useAnimationCameraStore';
import {
  MAX_CAMERA_SIZE,
  MAX_CAMERA_ZOOM,
  MIN_CAMERA_SIZE,
  MIN_CAMERA_ZOOM,
  getCameraPose,
  getFitPose,
  resizeCameraPicture,
  setCameraKey,
} from '../utils/animationCamera';
import { removeKey } from '../utils/animationKeys';
import { AUDIO_ROW_HEIGHT } from './AnimationAudioTracks';
import {
  EasingSelect,
  KeyToggle,
  NumberField,
  trackButtonCls,
  trackSelectCls,
} from './AnimationKeyTrack';

const PICTURE_SIZES = [
  [1920, 1080],
  [1280, 720],
  [1080, 1920],
  [1080, 1080],
] as const;

const LookThroughButton: React.FC = () => {
  const { t } = useI18n();
  const isOn = useAnimationCameraStore((s) => s.isLookingThrough);
  const label = isOn ? t('Back to the canvas view') : t('Look through the camera');
  return (
    <button
      type="button"
      data-testid="animation-camera-look-through"
      aria-pressed={isOn}
      aria-label={label}
      title={label}
      onClick={() => useAnimationCameraStore.setState({ isLookingThrough: !isOn })}
      className={`${trackButtonCls(isOn)} shrink-0`}
    >
      {isOn ? <Eye className="w-3 h-3" /> : <EyeOff className="w-3 h-3" />}
    </button>
  );
};

/** Name of the camera row, to the left of the scrolling track */
export const CameraTrackHeader: React.FC<{ isSelected: boolean; onSelect: () => void }> = ({
  isSelected,
  onSelect,
}) => {
  const { t } = useI18n();
  return (
    <div
      style={{ height: AUDIO_ROW_HEIGHT }}
      className={`flex items-center gap-1 px-1 border-t border-ui-subtle shrink-0 ${
        isSelected ? 'bg-ui-accent-subtle text-ui-accent' : 'text-ui-secondary'
      }`}
    >
      <LookThroughButton />
      <button
        type="button"
        onClick={onSelect}
        className="flex-1 min-w-0 h-full text-left text-[10px] truncate cursor-pointer"
      >
        {t('Camera')}
      </button>
    </div>
  );
};

interface CameraControlsProps {
  camera: AnimationCamera;
  frame: number;
  canvas: { width: number; height: number };
  onChange: (camera: AnimationCamera) => void;
}

/** Settings of the camera on the current frame, shown in place of the cel settings */
export const CameraControls: React.FC<CameraControlsProps> = ({
  camera,
  frame,
  canvas,
  onChange,
}) => {
  const { t } = useI18n();
  const [isCustomSize, setIsCustomSize] = useState(false);
  const pose = getCameraPose(camera, frame);
  const change = (patch: Parameters<typeof setCameraKey>[2]) =>
    onChange(setCameraKey(camera, frame, patch, canvas));
  const resize = (width: number, height: number) =>
    onChange(resizeCameraPicture(camera, { width, height }, canvas));

  const sizes = [
    { width: canvas.width, height: canvas.height, label: t('Canvas') },
    ...PICTURE_SIZES.filter(([w, h]) => w !== canvas.width || h !== canvas.height).map(
      ([width, height]) => ({ width, height, label: '' })
    ),
  ];
  const sizeIndex = sizes.findIndex((s) => s.width === camera.width && s.height === camera.height);
  const showCustomSize = isCustomSize || sizeIndex < 0;

  return (
    <>
      <span className="flex items-center gap-1 text-ui-accent font-medium">
        <Video className="w-3 h-3 shrink-0" />
        {t('Camera')}
      </span>
      <KeyToggle
        testId="animation-camera-key-toggle"
        track={camera}
        frame={frame}
        addLabel={t('Add a camera key on this frame')}
        removeLabel={t('Remove Camera Key (Delete)')}
        lastKeyLabel={t('The camera needs at least one key')}
        onAdd={() => change({})}
        onRemove={() => onChange(removeKey(camera, frame))}
      />
      <NumberField
        label="X"
        testId="animation-camera-x"
        value={pose.x}
        min={0}
        max={canvas.width}
        onCommit={(x) => change({ x })}
      />
      <NumberField
        label="Y"
        testId="animation-camera-y"
        value={pose.y}
        min={0}
        max={canvas.height}
        onCommit={(y) => change({ y })}
      />
      <NumberField
        label={t('Zoom')}
        testId="animation-camera-zoom"
        value={pose.zoom * 100}
        unit="%"
        min={MIN_CAMERA_ZOOM * 100}
        max={MAX_CAMERA_ZOOM * 100}
        decimals={1}
        onCommit={(percent) => change({ zoom: percent / 100 })}
      />
      <NumberField
        label={t('Rotation')}
        testId="animation-camera-rotation"
        value={pose.rotation}
        unit="°"
        min={-3600}
        max={3600}
        decimals={1}
        onCommit={(rotation) => change({ rotation })}
      />
      <button
        type="button"
        data-testid="animation-camera-fit"
        aria-label={t('Show the whole canvas')}
        title={t('Show the whole canvas')}
        onClick={() => change(getFitPose(camera, canvas))}
        className={trackButtonCls(false)}
      >
        <Maximize className="w-3 h-3" />
      </button>
      <EasingSelect
        testId="animation-camera-easing"
        track={camera}
        frame={frame}
        onChange={onChange}
      />
      <select
        data-testid="animation-camera-size"
        aria-label={t('Picture size')}
        title={t('Picture size')}
        value={showCustomSize ? 'custom' : String(sizeIndex)}
        onChange={(e) => {
          const size = sizes[Number(e.target.value)];
          setIsCustomSize(!size);
          if (size) resize(size.width, size.height);
        }}
        className={trackSelectCls}
      >
        {sizes.map(({ width, height, label }, i) => (
          <option key={i} value={String(i)} className="bg-ui-elevated text-ui-primary">
            {`${label} ${width} × ${height}`.trim()}
          </option>
        ))}
        <option value="custom" className="bg-ui-elevated text-ui-primary">
          {t('Custom size')}
        </option>
      </select>
      {showCustomSize && (
        <>
          <NumberField
            label={t('Width')}
            testId="animation-camera-width"
            value={camera.width}
            min={MIN_CAMERA_SIZE}
            max={MAX_CAMERA_SIZE}
            onCommit={(width) => resize(width, camera.height)}
          />
          <NumberField
            label={t('Height')}
            testId="animation-camera-height"
            value={camera.height}
            min={MIN_CAMERA_SIZE}
            max={MAX_CAMERA_SIZE}
            onCommit={(height) => resize(camera.width, height)}
          />
        </>
      )}
    </>
  );
};
