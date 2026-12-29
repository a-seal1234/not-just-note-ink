import React, { useCallback, useEffect, useRef } from 'react';
import {
  Studio3DLight,
  Studio3DLightingState,
  Studio3DMaterialState,
  studioLightCartesianToSpherical,
  studioLightSphericalToCartesian,
} from '../../utils/studio3DTypes';
import { hexToRgb } from '../../utils/colorUtils';
import { useI18n } from '../../i18n';

export interface Studio3DLightSpherePadProps {
  lighting: Studio3DLightingState;
  material: Studio3DMaterialState;
  size?: number;
  onSelectLight: (lightId: string) => void;
  onMoveLight: (lightId: string, azimuth: number, elevation: number, commit: boolean) => void;
  onBeginDrag?: () => void;
  onEndDrag?: () => void;
  onFlipHemisphere?: (lightId: string) => void;
}

function clamp01(n: number): number {
  return n < 0 ? 0 : n > 1 ? 1 : n;
}

function smoothstep(e0: number, e1: number, x: number): number {
  const t = clamp01((x - e0) / (e1 - e0));
  return t * t * (3 - 2 * t);
}

function toLinear(c255: number): number {
  const u = clamp01(c255 / 255);
  return u <= 0.04045 ? u / 12.92 : Math.pow((u + 0.055) / 1.055, 2.4);
}

function toSrgb255(lin: number, contrast: number): number {
  // ACES-like gentle shoulder
  const mapped = (lin * (2.51 * lin + 0.03)) / (lin * (2.43 * lin + 0.59) + 0.14);
  const c = clamp01(mapped);
  let s = c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
  if (Math.abs(contrast - 1) > 0.01) {
    s =
      s < 0.5
        ? 0.5 * Math.pow(Math.max(0, 2 * s), contrast)
        : 1 - 0.5 * Math.pow(Math.max(0, 2 * (1 - s)), contrast);
  }
  return Math.max(0, Math.min(255, Math.round(clamp01(s) * 255)));
}

const SPHERE_RADIUS_RATIO = 0.41;
const HANDLE_ORBIT_FACTOR = 0.88;
const HANDLE_PROJECTION_RATIO = SPHERE_RADIUS_RATIO * HANDLE_ORBIT_FACTOR;
const DRAG_THRESHOLD_PX = 3;

export const Studio3DLightSpherePad: React.FC<Studio3DLightSpherePadProps> = React.memo(
  ({
    lighting,
    material,
    size = 124,
    onSelectLight,
    onMoveLight,
    onBeginDrag,
    onEndDrag,
    onFlipHemisphere,
  }) => {
    const { t, td } = useI18n();
    const padRef = useRef<HTMLDivElement | null>(null);
    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const bufferRef = useRef<HTMLCanvasElement | null>(null);
    const dragStateRef = useRef<{
      pointerId: number;
      lightId: string;
      rear: boolean;
      startX: number;
      startY: number;
      hasDragged: boolean;
    } | null>(null);
    const onEndDragRef = useRef(onEndDrag);
    onEndDragRef.current = onEndDrag;

    // Ensure an in-progress history batch closes cleanly if the pad unmounts mid-drag
    useEffect(() => {
      return () => {
        if (dragStateRef.current?.hasDragged) {
          dragStateRef.current = null;
          onEndDragRef.current?.();
        } else {
          dragStateRef.current = null;
        }
      };
    }, []);

    const selectedLight =
      lighting.lights.find((l) => l.id === lighting.selectedLightId) ?? lighting.lights[0] ?? null;
    const isSelectedRear = selectedLight ? Math.abs(selectedLight.azimuth) > 90 : false;

    const radius = size * SPHERE_RADIUS_RATIO;
    const cx = size * 0.5;
    const cy = size * 0.5;

    // Render multi-light shaded sphere preview
    useEffect(() => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      const res = Math.max(72, Math.round(size));
      if (canvas.width !== res || canvas.height !== res) {
        canvas.width = res;
        canvas.height = res;
      }

      if (!bufferRef.current) {
        bufferRef.current = document.createElement('canvas');
      }
      const buf = bufferRef.current;
      if (buf.width !== res || buf.height !== res) {
        buf.width = res;
        buf.height = res;
      }
      const bufCtx = buf.getContext('2d');
      if (!bufCtx) return;

      ctx.clearRect(0, 0, res, res);

      const rPx = res * SPHERE_RADIUS_RATIO;
      const cPx = res * 0.5;

      // Subtle cast drop shadow under sphere
      ctx.beginPath();
      ctx.ellipse(cPx, cPx + rPx * 0.94, rPx * 0.72, rPx * 0.16, 0, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(0, 0, 0, 0.36)';
      ctx.fill();

      const img = bufCtx.createImageData(res, res);
      const data = img.data;

      const baseRgb = hexToRgb(material.color);
      const baseR = toLinear(baseRgb.r);
      const baseG = toLinear(baseRgb.g);
      const baseB = toLinear(baseRgb.b);

      const sssRgb = hexToRgb(material.scatterColor);
      const sssR = toLinear(sssRgb.r);
      const sssG = toLinear(sssRgb.g);
      const sssB = toLinear(sssRgb.b);

      const shdRgb = hexToRgb(lighting.shadow.color);
      const shdR = toLinear(shdRgb.r);
      const shdG = toLinear(shdRgb.g);
      const shdB = toLinear(shdRgb.b);

      const skyRgb = hexToRgb(lighting.sky.skyColor);
      const skyR = toLinear(skyRgb.r);
      const skyG = toLinear(skyRgb.g);
      const skyB = toLinear(skyRgb.b);

      const gndRgb = hexToRgb(lighting.sky.groundColor);
      const gndR = toLinear(gndRgb.r);
      const gndG = toLinear(gndRgb.g);
      const gndB = toLinear(gndRgb.b);

      const bounceRgb = hexToRgb(lighting.bounce.color);
      const bncR = toLinear(bounceRgb.r);
      const bncG = toLinear(bounceRgb.g);
      const bncB = toLinear(bounceRgb.b);

      const rimRgb = hexToRgb(lighting.rim.color);
      const rimR = toLinear(rimRgb.r);
      const rimG = toLinear(rimRgb.g);
      const rimB = toLinear(rimRgb.b);

      const celShdRgb = hexToRgb(material.celShadowColor);
      const celShdR = toLinear(celShdRgb.r);
      const celShdG = toLinear(celShdRgb.g);
      const celShdB = toLinear(celShdRgb.b);

      const activeLights = lighting.lights
        .filter((l) => l.enabled && l.intensity > 0.001)
        .map((l) => {
          const [lx, ly, lz] = studioLightSphericalToCartesian(l.azimuth, l.elevation, 1);
          const rgb = hexToRgb(l.color);
          const normIntensity =
            l.type === 'directional'
              ? l.intensity * 0.42
              : (l.intensity / Math.max(1.4, Math.pow(Math.max(1, l.distance), l.decay) * 0.72)) *
                0.42;
          return {
            lx,
            ly,
            lz,
            r: toLinear(rgb.r) * normIntensity,
            g: toLinear(rgb.g) * normIntensity,
            b: toLinear(rgb.b) * normIntensity,
          };
        });

      const rough = Math.max(0.06, Math.min(1, material.roughness));
      const specExp = 4 + Math.pow(1 - rough, 2.2) * 92;
      const specMul = material.celEnabled ? 0 : material.specular * (0.25 + (1 - rough) * 0.65);
      const exposure = lighting.grading.exposure;
      const contrast = lighting.grading.contrast;
      const sat = lighting.grading.bwMode ? 0 : lighting.grading.saturation;
      const amb = lighting.grading.ambientIntensity * 0.25;
      const skyOn = lighting.sky.enabled ? lighting.sky.intensity * 0.28 : 0;
      const bounceStr = lighting.bounce.intensity * 0.34;
      const rimStr = lighting.rim.intensity * 0.55;
      const rimPow = lighting.rim.power;
      const sssStr = material.celEnabled ? 0 : material.subsurface * 0.72;
      const shdDepth = lighting.shadow.depth * 0.52;

      for (let py = 0; py < res; py++) {
        const ny = (cPx - py) / rPx;
        for (let px = 0; px < res; px++) {
          const nx = (px - cPx) / rPx;
          const d2 = nx * nx + ny * ny;
          if (d2 > 1.0) continue;

          const nz = Math.sqrt(Math.max(0, 1 - d2));

          // Direct diffuse + specular from all enabled lights
          let dirR = 0;
          let dirG = 0;
          let dirB = 0;
          let specR = 0;
          let specG = 0;
          let specB = 0;

          for (let i = 0; i < activeLights.length; i++) {
            const L = activeLights[i];
            const ndl = Math.max(0, nx * L.lx + ny * L.ly + nz * L.lz);
            if (ndl > 0) {
              dirR += L.r * ndl;
              dirG += L.g * ndl;
              dirB += L.b * ndl;

              if (specMul > 0.001) {
                const hx = L.lx;
                const hy = L.ly;
                const hz = L.lz + 1;
                const hInv = 1 / (Math.hypot(hx, hy, hz) || 1);
                const ndh = Math.max(0, (nx * hx + ny * hy + nz * hz) * hInv);
                const s = Math.pow(ndh, specExp) * specMul;
                specR += L.r * s;
                specG += L.g * s;
                specB += L.b * s;
              }
            }
          }

          const dirLum = dirR * 0.2126 + dirG * 0.7152 + dirB * 0.0722;
          let outR = 0;
          let outG = 0;
          let outB = 0;

          if (material.celEnabled) {
            const steps = Math.max(2, Math.round(material.celSteps));
            const bands = steps - 1;
            const n = clamp01(dirLum * 1.15);
            let q = 0;
            for (let b = 1; b <= bands; b++) {
              const thr = (b - 0.5) / steps;
              q += smoothstep(thr - material.celSoftness, thr + material.celSoftness, n);
            }
            q /= bands;
            outR = celShdR * (1 - q) + baseR * q;
            outG = celShdG * (1 - q) + baseG * q;
            outB = celShdB * (1 - q) + baseB * q;
          } else {
            // Sky hemisphere + ambient
            const upT = clamp01(ny * 0.5 + 0.5);
            const hemiR = (gndR * (1 - upT) + skyR * upT) * skyOn;
            const hemiG = (gndG * (1 - upT) + skyG * upT) * skyOn;
            const hemiB = (gndB * (1 - upT) + skyB * upT) * skyOn;

            outR = baseR * (dirR + hemiR + amb) + specR;
            outG = baseG * (dirG + hemiG + amb) + specG;
            outB = baseB * (dirB + hemiB + amb) + specB;

            // Terminator subsurface scatter
            if (sssStr > 0.001) {
              const sssBand = smoothstep(0.0, 0.22, dirLum) * (1 - smoothstep(0.22, 0.86, dirLum));
              outR += baseR * sssR * sssStr * sssBand;
              outG += baseG * sssG * sssStr * sssBand;
              outB += baseB * sssB * sssStr * sssBand;
            }

            // Painterly shadow hue tint
            if (shdDepth > 0.001) {
              const shdMask = 1 - smoothstep(0.02, 0.45, dirLum);
              outR = outR * (1 - shdMask * shdDepth * 0.3) + shdR * baseR * shdMask * shdDepth * 0.45;
              outG = outG * (1 - shdMask * shdDepth * 0.3) + shdG * baseG * shdMask * shdDepth * 0.45;
              outB = outB * (1 - shdMask * shdDepth * 0.3) + shdB * baseB * shdMask * shdDepth * 0.45;
            }

            // Upward bounce
            if (bounceStr > 0.001) {
              const downMask = Math.pow(clamp01(-ny * 0.5 + 0.5), 1.8) * (1 - smoothstep(0.15, 0.9, dirLum) * 0.6);
              outR += baseR * bncR * downMask * bounceStr;
              outG += baseG * bncG * downMask * bounceStr;
              outB += baseB * bncB * downMask * bounceStr;
            }

            // Fresnel rim
            if (rimStr > 0.001) {
              const fres = Math.pow(1 - nz, rimPow);
              outR += rimR * fres * rimStr;
              outG += rimG * fres * rimStr;
              outB += rimB * fres * rimStr;
            }
          }

          let rOut = toSrgb255(outR * exposure, contrast);
          let gOut = toSrgb255(outG * exposure, contrast);
          let bOut = toSrgb255(outB * exposure, contrast);

          if (Math.abs(sat - 1) > 0.01) {
            const luma = rOut * 0.2126 + gOut * 0.7152 + bOut * 0.0722;
            rOut = Math.max(0, Math.min(255, Math.round(luma + (rOut - luma) * sat)));
            gOut = Math.max(0, Math.min(255, Math.round(luma + (gOut - luma) * sat)));
            bOut = Math.max(0, Math.min(255, Math.round(luma + (bOut - luma) * sat)));
          }

          const edgeAlpha = d2 > 0.945 ? clamp01((1 - d2) / 0.055) : 1;
          const idx = (py * res + px) * 4;
          data[idx] = rOut;
          data[idx + 1] = gOut;
          data[idx + 2] = bOut;
          data[idx + 3] = Math.round(edgeAlpha * 255);
        }
      }

      bufCtx.putImageData(img, 0, 0);
      ctx.drawImage(buf, 0, 0);

      // Clean subtle sphere rim guide
      ctx.beginPath();
      ctx.arc(cPx, cPx, rPx, 0, Math.PI * 2);
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.14)';
      ctx.lineWidth = 1;
      ctx.stroke();
    }, [lighting, material, size]);

    const getLightHandleScreenPos = useCallback(
      (light: Studio3DLight): { x: number; y: number; isRear: boolean } => {
        const [lx, ly, lz] = studioLightSphericalToCartesian(light.azimuth, light.elevation, 1);
        return {
          x: cx + lx * radius * HANDLE_ORBIT_FACTOR,
          y: cy - ly * radius * HANDLE_ORBIT_FACTOR,
          isRear: lz < 0,
        };
      },
      [cx, cy, radius]
    );

    const emitAngleFromPointer = useCallback(
      (clientX: number, clientY: number, lightId: string, rearHemisphere: boolean, commit: boolean) => {
        const el = padRef.current ?? canvasRef.current;
        if (!el) return;
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return;

        const normX = ((clientX - rect.left) / rect.width - 0.5) / HANDLE_PROJECTION_RATIO;
        const normY = -(((clientY - rect.top) / rect.height - 0.5) / HANDLE_PROJECTION_RATIO);
        const len = Math.hypot(normX, normY);
        const clampedX = len > 0.99 ? (normX / len) * 0.99 : normX;
        const clampedY = len > 0.99 ? (normY / len) * 0.99 : normY;
        const zMag = Math.sqrt(Math.max(0.002, 1 - clampedX * clampedX - clampedY * clampedY));
        const z = rearHemisphere ? -zMag : zMag;

        const { azimuth, elevation } = studioLightCartesianToSpherical(clampedX, clampedY, z);
        onMoveLight(lightId, azimuth, elevation, commit);
      },
      [onMoveLight]
    );

    const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0 || lighting.lights.length === 0) return;
      e.preventDefault();
      e.stopPropagation();

      const rect = e.currentTarget.getBoundingClientRect();
      const px = rect.width > 0 ? ((e.clientX - rect.left) / rect.width) * size : e.clientX - rect.left;
      const py = rect.height > 0 ? ((e.clientY - rect.top) / rect.height) * size : e.clientY - rect.top;

      // Hit-test existing light handles first so clicking a dot selects without jumping it.
      // Use a tight radius scaled to the orb size and favor the currently selected light on overlap.
      let hitLight: Studio3DLight | null = null;
      let bestDist = Math.max(8, size * 0.095);
      for (const light of lighting.lights) {
        const pos = getLightHandleScreenPos(light);
        const d = Math.hypot(px - pos.x, py - pos.y);
        const isSel = light.id === selectedLight?.id;
        const effectiveDist = isSel ? d * 0.85 : d;
        if (effectiveDist < bestDist) {
          bestDist = effectiveDist;
          hitLight = light;
        }
      }

      const targetLight = hitLight ?? selectedLight ?? lighting.lights[0];
      if (!targetLight) return;

      if (targetLight.id !== lighting.selectedLightId) {
        onSelectLight(targetLight.id);
      }

      const rear = e.altKey ? !(Math.abs(targetLight.azimuth) > 90) : Math.abs(targetLight.azimuth) > 90;
      e.currentTarget.setPointerCapture?.(e.pointerId);

      if (hitLight !== null) {
        // Defer history batch & aiming until the user actually drags past the threshold
        dragStateRef.current = {
          pointerId: e.pointerId,
          lightId: targetLight.id,
          rear,
          startX: e.clientX,
          startY: e.clientY,
          hasDragged: false,
        };
      } else {
        // Clicking empty orb space immediately aims the active light
        dragStateRef.current = {
          pointerId: e.pointerId,
          lightId: targetLight.id,
          rear,
          startX: e.clientX,
          startY: e.clientY,
          hasDragged: true,
        };
        onBeginDrag?.();
        emitAngleFromPointer(e.clientX, e.clientY, targetLight.id, rear, false);
      }
    };

    const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
      const drag = dragStateRef.current;
      if (!drag || e.pointerId !== drag.pointerId) return;
      if (!drag.hasDragged) {
        if (Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY) <= DRAG_THRESHOLD_PX) {
          return;
        }
        drag.hasDragged = true;
        onBeginDrag?.();
      }
      emitAngleFromPointer(e.clientX, e.clientY, drag.lightId, drag.rear, false);
    };

    const finishPointerDrag = (e: React.PointerEvent<HTMLDivElement>, isCancel: boolean) => {
      const drag = dragStateRef.current;
      if (!drag || e.pointerId !== drag.pointerId) return;
      dragStateRef.current = null;
      if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
      if (drag.hasDragged) {
        if (!isCancel) {
          emitAngleFromPointer(e.clientX, e.clientY, drag.lightId, drag.rear, false);
        }
        onEndDrag?.();
      }
    };

    const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
      finishPointerDrag(e, false);
    };

    const handlePointerCancel = (e: React.PointerEvent<HTMLDivElement>) => {
      finishPointerDrag(e, true);
    };

    return (
      <div className="flex items-center gap-2.5 p-2 rounded-ui-sm bg-ui-input border border-ui-subtle">
        <div
          ref={padRef}
          data-testid="studio3d-light-sphere-pad"
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerCancel}
          onLostPointerCapture={handlePointerCancel}
          style={{ width: size, height: size }}
          title={t('Drag on Light Sphere to orbit selected light (Alt+drag flips front/back)')}
          className="relative shrink-0 cursor-grab active:cursor-grabbing select-none touch-none"
        >
          <canvas
            ref={canvasRef}
            style={{ width: size, height: size }}
            className="block rounded-full"
          />

          {/* SVG overlay for active light vector ray & all light handles */}
          <svg
            width={size}
            height={size}
            viewBox={`0 0 ${size} ${size}`}
            className="absolute inset-0 pointer-events-none overflow-visible"
            aria-hidden="true"
          >
            {selectedLight &&
              (() => {
                const pos = getLightHandleScreenPos(selectedLight);
                return (
                  <line
                    x1={cx}
                    y1={cy}
                    x2={pos.x}
                    y2={pos.y}
                    stroke={selectedLight.color}
                    strokeOpacity={selectedLight.enabled ? 0.72 : 0.28}
                    strokeWidth={1.35}
                    strokeDasharray={pos.isRear ? '2 2.5' : '3 2'}
                  />
                );
              })()}

            {lighting.lights.map((light) => {
              const pos = getLightHandleScreenPos(light);
              const isSelected = light.id === selectedLight?.id;
              const r = isSelected ? 6 : 4;
              return (
                <g key={light.id} opacity={light.enabled ? 1 : 0.35}>
                  {isSelected && (
                    <circle
                      cx={pos.x}
                      cy={pos.y}
                      r={r + 2.5}
                      fill="none"
                      stroke="rgba(255,255,255,0.85)"
                      strokeWidth={1.2}
                      strokeDasharray={pos.isRear ? '2 2' : undefined}
                    />
                  )}
                  <circle
                    cx={pos.x}
                    cy={pos.y}
                    r={r}
                    fill={pos.isRear ? 'rgba(18, 20, 24, 0.82)' : light.color}
                    stroke={pos.isRear ? light.color : '#101214'}
                    strokeWidth={pos.isRear ? 2 : 1.4}
                  />
                </g>
              );
            })}
          </svg>
        </div>

        {/* Side Telemetry & Front/Back Hemisphere Flipper */}
        <div className="flex-1 min-w-0 flex flex-col gap-1.5 text-[10px]">
          <div className="flex items-center justify-between gap-1">
            <span className="font-medium text-ui-primary truncate">
              {selectedLight ? td(selectedLight.name, 'studio3dLight') : t('No Light')}
            </span>
            {selectedLight && (
              <span
                data-testid="studio3d-light-sphere-type-badge"
                className="px-1 py-0.5 rounded-ui-xs bg-ui-control border border-ui-subtle text-[9px] uppercase text-ui-muted shrink-0"
              >
                {selectedLight.type === 'spot'
                  ? t('Spot')
                  : selectedLight.type === 'point'
                    ? t('Point')
                    : t('Dir')}
              </span>
            )}
          </div>

          {selectedLight && (
            <>
              <div className="grid grid-cols-2 gap-1 font-ui-mono tabular-nums text-[9.5px] text-ui-secondary">
                <div className="px-1.5 py-0.5 rounded-ui-xs bg-ui-panel border border-ui-subtle">
                  <span className="text-ui-muted">AZ </span>
                  <span>{Math.round(selectedLight.azimuth)}°</span>
                </div>
                <div className="px-1.5 py-0.5 rounded-ui-xs bg-ui-panel border border-ui-subtle">
                  <span className="text-ui-muted">EL </span>
                  <span>{Math.round(selectedLight.elevation)}°</span>
                </div>
              </div>

              {onFlipHemisphere && (
                <button
                  type="button"
                  data-testid="studio3d-light-hemisphere-flip"
                  onClick={() => onFlipHemisphere(selectedLight.id)}
                  title={t('Switch light between front key and back rim hemisphere')}
                  className={`h-5 px-2 rounded-ui-xs border text-[9.5px] font-medium transition-colors cursor-pointer ${
                    isSelectedRear
                      ? 'bg-ui-accent-subtle border-ui-accent-border text-ui-accent'
                      : 'bg-ui-control hover:bg-ui-control-hover border-ui-subtle text-ui-secondary hover:text-ui-primary'
                  }`}
                >
                  {isSelectedRear ? t('Rear / Rim Side') : t('Front / Key Side')}
                </button>
              )}

              <p className="text-[9px] text-ui-muted leading-tight">
                {t('Drag orb to sculpt light · Click dots to switch lights')}
              </p>
            </>
          )}
        </div>
      </div>
    );
  }
);
Studio3DLightSpherePad.displayName = 'Studio3DLightSpherePad';
