import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from 'react';
import * as THREE from 'three';
import { TransformControls } from 'three/examples/jsm/controls/TransformControls.js';
import {
  Box,
  Expand,
  Globe,
  Magnet,
  Minimize2,
  MousePointer2,
  Move,
  Pipette,
  RotateCw,
  Scale,
  Upload,
} from 'lucide-react';
import { createSafeWebGLRenderer } from '../../services/bake3DService';
import {
  createNormalDepthOverrideMaterial,
  createStudio3DPostMaterial,
  createStudio3DSurfaceMaterial,
  createStudio3DSurfaceUniforms,
  createStudioEnvironmentMap,
  Studio3DPostUniforms,
  Studio3DSurfaceUniforms,
  syncStudio3DSurfaceMaterial,
} from '../../utils/studio3DShaders';
import {
  detect3DModelFormat,
  importCustom3DModelFile,
  instantiateStudio3DModel,
  loadStudio3DTemplate,
  releaseStudio3DModelInstance,
} from '../../utils/studio3DModelStorage';
import {
  Studio3DLight,
  Studio3DLightType,
  Studio3DQuality,
  Studio3DSceneItem,
  studioLightCartesianToSpherical,
  studioLightSphericalToCartesian,
} from '../../utils/studio3DTypes';
import { studio3DStoreActions, useStudio3DStore } from '../../stores/useStudio3DStore';
import { toolStoreActions } from '../../stores/useToolStore';
import { CanvasColorMode } from '../../types/editor';
import { useI18n } from '../../i18n';
import { getEffectivePhysicalDpr } from '../../utils/interfaceScale';

export interface Studio3DSnapshotOptions {
  width?: number;
  height?: number;
  transparentBackground?: boolean;
  hideGrid?: boolean;
}

export interface Studio3DViewportHandle {
  captureSnapshot: (options?: Studio3DSnapshotOptions) => HTMLCanvasElement | null;
  frameScene: (itemId?: string) => void;
}

export interface Studio3DViewportProps {
  colorMode: CanvasColorMode;
  isTheater?: boolean;
  onToggleTheater?: () => void;
  onNotify?: (msg: string) => void;
  className?: string;
}

interface MountedModelEntry {
  sourceKey: string;
  group: THREE.Group;
  material: THREE.MeshPhysicalMaterial;
  uniforms: Studio3DSurfaceUniforms;
  usingOriginalMaterials: boolean;
}

interface MountedLightEntry {
  type: Studio3DLightType;
  light: THREE.DirectionalLight | THREE.SpotLight | THREE.PointLight;
  shadowMapSize: number;
}

interface ProjectedLightHandle {
  id: string;
  name: string;
  color: string;
  enabled: boolean;
  selected: boolean;
  x: number;
  y: number;
  originX: number;
  originY: number;
  isBehind: boolean;
}

function getShadowMapSize(quality: Studio3DQuality): number {
  if (quality === 'low') return 512;
  if (quality === 'medium') return 1024;
  return 2048;
}

function getTargetDpr(quality: Studio3DQuality): number {
  const native = getEffectivePhysicalDpr();
  if (quality === 'low') return 1;
  if (quality === 'medium') return Math.min(native, 1.5);
  return Math.min(native, 2.0);
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

export const Studio3DViewport = forwardRef<Studio3DViewportHandle, Studio3DViewportProps>(
  ({ colorMode, isTheater = false, onToggleTheater, onNotify, className = '' }, ref) => {
    const { t, td } = useI18n();
    const hostRef = useRef<HTMLDivElement | null>(null);
    const canvasHostRef = useRef<HTMLDivElement | null>(null);
    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const [sceneReadyVersion, setSceneReadyVersion] = useState(0);

    const [webglError, setWebglError] = useState<string | null>(null);
    const [loadingProgress, setLoadingProgress] = useState<{ label: string; progress: number } | null>(
      null
    );
    const [loadError, setLoadError] = useState<string | null>(null);
    const [isDragOverFile, setIsDragOverFile] = useState(false);
    const [projectedHandles, setProjectedHandles] = useState<ProjectedLightHandle[]>([]);
    const [eyedropperPreview, setEyedropperPreview] = useState<{
      x: number;
      y: number;
      hex: string;
    } | null>(null);

    // Subscribe to reactive slices
    const items = useStudio3DStore((s) => s.items);
    const selectedItemId = useStudio3DStore((s) => s.selectedItemId);
    const gizmoMode = useStudio3DStore((s) => s.gizmoMode);
    const gizmoSpace = useStudio3DStore((s) => s.gizmoSpace);
    const snapEnabled = useStudio3DStore((s) => s.snapEnabled);
    const lighting = useStudio3DStore((s) => s.lighting);
    const material = useStudio3DStore((s) => s.material);
    const cameraState = useStudio3DStore((s) => s.camera);
    const cameraVersion = useStudio3DStore((s) => s.cameraVersion);
    const showGrid = useStudio3DStore((s) => s.showGrid);
    const quality = useStudio3DStore((s) => s.quality);
    const eyedropperActive = useStudio3DStore((s) => s.eyedropperActive);

    // Three.js scene refs
    const rendererRef = useRef<THREE.WebGLRenderer | null>(null);
    const sceneRef = useRef<THREE.Scene | null>(null);
    const gizmoSceneRef = useRef<THREE.Scene | null>(null);
    const perspCamRef = useRef<THREE.PerspectiveCamera | null>(null);
    const orthoCamRef = useRef<THREE.OrthographicCamera | null>(null);
    const activeCamRef = useRef<THREE.Camera | null>(null);
    const targetVecRef = useRef<THREE.Vector3>(new THREE.Vector3(0, 0.02, 0));
    const modelsRootRef = useRef<THREE.Group | null>(null);
    const lightsRootRef = useRef<THREE.Group | null>(null);
    const hemiLightRef = useRef<THREE.HemisphereLight | null>(null);
    const ambientLightRef = useRef<THREE.AmbientLight | null>(null);
    const gridHelperRef = useRef<THREE.GridHelper | null>(null);
    const shadowPlaneRef = useRef<THREE.Mesh | null>(null);
    const transformControlsRef = useRef<TransformControls | null>(null);
    const transformHelperRef = useRef<THREE.Object3D | null>(null);
    const envMapRTRef = useRef<THREE.WebGLRenderTarget | null>(null);

    // Post-processing refs
    const colorRTRef = useRef<THREE.WebGLRenderTarget | null>(null);
    const normalDepthRTRef = useRef<THREE.WebGLRenderTarget | null>(null);
    const normalDepthMatRef = useRef<THREE.ShaderMaterial | null>(null);
    const postSceneRef = useRef<THREE.Scene | null>(null);
    const postCamRef = useRef<THREE.OrthographicCamera | null>(null);
    const postMatRef = useRef<THREE.ShaderMaterial | null>(null);
    const postUniformsRef = useRef<Studio3DPostUniforms | null>(null);

    // Mounted scene models & dynamic lights
    const mountedModelsRef = useRef<Map<string, MountedModelEntry>>(new Map());
    const mountedLightsRef = useRef<Map<string, MountedLightEntry>>(new Map());
    const loadSeqRef = useRef(0);
    const raycasterRef = useRef(new THREE.Raycaster());
    const viewportSizeRef = useRef<{ w: number; h: number }>({ w: 320, h: 320 });

    // On-demand render scheduler
    const dirtyRef = useRef(true);
    const rafIdRef = useRef<number | null>(null);
    const isGizmoDraggingRef = useRef(false);

    // Camera orbit / pan pointer state
    const gizmoSuppressedRef = useRef(false);
    const pointerActionRef = useRef<{
      mode: 'orbit' | 'pan' | 'eyedropper';
      startX: number;
      startY: number;
      lastX: number;
      lastY: number;
      moved: boolean;
    } | null>(null);

    const lightHandleDragRef = useRef<{
      pointerId: number;
      lightId: string;
      rear: boolean;
      startX: number;
      startY: number;
      hasDragged: boolean;
    } | null>(null);

    // Clear stale eyedropper loupe preview whenever eyedropper mode turns off
    useEffect(() => {
      if (!eyedropperActive) {
        setEyedropperPreview(null);
      }
    }, [eyedropperActive]);

    const colorModeRef = useRef(colorMode);
    colorModeRef.current = colorMode;

    const getActiveCamera = useCallback((): THREE.Camera | null => {
      const proj = useStudio3DStore.getState().camera.projection;
      return proj === 'orthographic' ? orthoCamRef.current : perspCamRef.current;
    }, []);

    const syncOrthoFrustum = useCallback(() => {
      const persp = perspCamRef.current;
      const ortho = orthoCamRef.current;
      if (!persp || !ortho) return;
      const { w, h } = viewportSizeRef.current;
      const aspect = Math.max(0.1, w / Math.max(1, h));
      const dist = Math.max(0.25, persp.position.distanceTo(targetVecRef.current));
      const halfH =
        (dist * Math.tan(THREE.MathUtils.degToRad(persp.fov * 0.5))) /
        Math.max(0.2, useStudio3DStore.getState().camera.orthoZoom);
      const halfW = halfH * aspect;
      ortho.left = -halfW;
      ortho.right = halfW;
      ortho.top = halfH;
      ortho.bottom = -halfH;
      ortho.position.copy(persp.position);
      ortho.quaternion.copy(persp.quaternion);
      ortho.updateProjectionMatrix();
      ortho.updateMatrixWorld();
    }, []);

    const updateProjectedHandles = useCallback(() => {
      const cam = getActiveCamera();
      const { w, h } = viewportSizeRef.current;
      const state = useStudio3DStore.getState();
      if (!cam || w < 10 || h < 10 || !state.lighting.interactiveLights) {
        setProjectedHandles((prev) => (prev.length === 0 ? prev : []));
        return;
      }

      cam.updateMatrixWorld();
      const target = targetVecRef.current;
      const originNdc = target.clone().project(cam);
      const originX = (originNdc.x * 0.5 + 0.5) * w;
      const originY = (-originNdc.y * 0.5 + 0.5) * h;

      const camForward = new THREE.Vector3();
      cam.getWorldDirection(camForward);

      const handles: ProjectedLightHandle[] = state.lighting.lights.map((l) => {
        const handleRadius = 1.42;
        const [lx, ly, lz] = studioLightSphericalToCartesian(l.azimuth, l.elevation, handleRadius);
        const worldPos = new THREE.Vector3(target.x + lx, target.y + ly, target.z + lz);
        const ndc = worldPos.clone().project(cam);

        // Clamp screen handle nicely inside viewport margin so even extreme/behind lights stay grab-able
        const pad = 16;
        let sx = (ndc.x * 0.5 + 0.5) * w;
        let sy = (-ndc.y * 0.5 + 0.5) * h;
        const toLight = worldPos.clone().sub(target).normalize();
        const isBehind = toLight.dot(camForward) > 0.25;

        if (ndc.z > 1) {
          sx = w - sx;
          sy = h - sy;
        }
        sx = Math.max(pad, Math.min(w - pad, sx));
        sy = Math.max(pad, Math.min(h - pad, sy));

        return {
          id: l.id,
          name: l.name,
          color: l.color,
          enabled: l.enabled,
          selected: l.id === state.lighting.selectedLightId,
          x: sx,
          y: sy,
          originX,
          originY,
          isBehind,
        };
      });

      setProjectedHandles((prev) => {
        if (
          prev.length === handles.length &&
          prev.every((p, idx) => {
            const h = handles[idx];
            return (
              p.id === h.id &&
              p.name === h.name &&
              p.color === h.color &&
              p.enabled === h.enabled &&
              p.selected === h.selected &&
              p.isBehind === h.isBehind &&
              Math.abs(p.x - h.x) < 0.25 &&
              Math.abs(p.y - h.y) < 0.25 &&
              Math.abs(p.originX - h.originX) < 0.25 &&
              Math.abs(p.originY - h.originY) < 0.25
            );
          })
        ) {
          return prev;
        }
        return handles;
      });
    }, [getActiveCamera]);

    const renderFrameNow = useCallback(
      (options?: {
        hideGizmo?: boolean;
        hideGrid?: boolean;
        forceTransparentBg?: boolean;
      }) => {
        const renderer = rendererRef.current;
        const scene = sceneRef.current;
        const gizmoScene = gizmoSceneRef.current;
        const colorRT = colorRTRef.current;
        const normalDepthRT = normalDepthRTRef.current;
        const normalDepthMat = normalDepthMatRef.current;
        const postScene = postSceneRef.current;
        const postCam = postCamRef.current;
        const postUniforms = postUniformsRef.current;
        const cam = getActiveCamera();
        if (!renderer || !scene || !colorRT || !postScene || !postCam || !postUniforms || !cam) {
          return;
        }

        const state = useStudio3DStore.getState();
        syncOrthoFrustum();
        activeCamRef.current = cam;

        // Sync post-process uniforms
        postUniforms.tDiffuse.value = colorRT.texture;
        postUniforms.uExposure.value = state.lighting.grading.exposure;
        postUniforms.uContrast.value = state.lighting.grading.contrast;
        postUniforms.uSaturation.value = state.lighting.grading.saturation;
        postUniforms.uBwMode.value = state.lighting.grading.bwMode ? 1.0 : 0.0;
        postUniforms.uOutlineEnabled.value = state.material.outlineEnabled ? 1.0 : 0.0;
        postUniforms.uOutlineColor.value.set(state.material.outlineColor);
        postUniforms.uOutlineWidth.value = state.material.outlineWidth;
        postUniforms.uOutlineSensitivity.value = state.material.outlineSensitivity;
        postUniforms.uCelEnabled.value = state.material.celEnabled ? 1.0 : 0.0;

        const effectiveBgMode = options?.forceTransparentBg
          ? 3
          : state.lighting.sky.showSkyBehindModel || state.lighting.grading.backgroundMode === 'sky'
            ? 2
            : state.lighting.grading.backgroundMode === 'transparent'
              ? 3
              : state.lighting.grading.backgroundMode === 'solid'
                ? 1
                : 0;
        postUniforms.uBgMode.value = effectiveBgMode;
        postUniforms.uBgColor.value.set(state.lighting.grading.backgroundColor);
        postUniforms.uSkyColor.value.set(state.lighting.sky.skyColor);
        postUniforms.uGroundColor.value.set(state.lighting.sky.groundColor);

        const prevGridVis = gridHelperRef.current?.visible ?? false;
        if (options?.hideGrid && gridHelperRef.current) {
          gridHelperRef.current.visible = false;
        }

        // PASS 1: Lit main 3D scene -> offscreen colorRT (with transparent clear)
        renderer.setRenderTarget(colorRT);
        renderer.setClearColor(0x000000, 0);
        renderer.clear(true, true, true);
        renderer.render(scene, cam);

        // PASS 2: Normal + Linear Depth (strictly lazy — allocate ONLY while GPU Ink Outline is active)
        if (state.material.outlineEnabled && normalDepthMat) {
          let ndRT = normalDepthRT;
          if (!ndRT || ndRT.width !== colorRT.width || ndRT.height !== colorRT.height) {
            if (ndRT) {
              ndRT.setSize(colorRT.width, colorRT.height);
            } else {
              ndRT = new THREE.WebGLRenderTarget(colorRT.width, colorRT.height, {
                minFilter: THREE.NearestFilter,
                magFilter: THREE.NearestFilter,
                format: THREE.RGBAFormat,
                type: THREE.UnsignedByteType,
              });
              normalDepthRTRef.current = ndRT;
            }
          }
          const grid = gridHelperRef.current;
          const shadowPlane = shadowPlaneRef.current;
          const savedGrid = grid?.visible ?? false;
          const savedShadow = shadowPlane?.visible ?? false;
          if (grid) grid.visible = false;
          if (shadowPlane) shadowPlane.visible = false;

          const nearVal = (cam as THREE.PerspectiveCamera).near ?? 0.1;
          const farVal = Math.min(24, (cam as THREE.PerspectiveCamera).far ?? 24);
          normalDepthMat.uniforms.uCameraNear.value = nearVal;
          normalDepthMat.uniforms.uCameraFar.value = farVal;
          normalDepthMat.uniforms.uIsOrtho.value =
            state.camera.projection === 'orthographic' ? 1.0 : 0.0;

          const prevOverride = scene.overrideMaterial;
          scene.overrideMaterial = normalDepthMat;
          renderer.setRenderTarget(ndRT);
          renderer.setClearColor(0x000000, 0);
          renderer.clear(true, true, true);
          renderer.render(scene, cam);
          scene.overrideMaterial = prevOverride;

          if (grid) grid.visible = savedGrid;
          if (shadowPlane) shadowPlane.visible = savedShadow;
          postUniforms.tNormalDepth.value = ndRT.texture;
        } else if (normalDepthRT) {
          postUniforms.tNormalDepth.value = colorRT.texture;
          normalDepthRT.dispose();
          normalDepthRTRef.current = null;
        }

        if (options?.hideGrid && gridHelperRef.current) {
          gridHelperRef.current.visible = prevGridVis;
        }

        // PASS 3: Fullscreen Post-Process Composite -> screen
        renderer.setRenderTarget(null);
        renderer.setClearColor(0x000000, 0);
        renderer.clear(true, true, true);
        renderer.render(postScene, postCam);

        // PASS 4: Overlay TransformControls Gizmo cleanly on top (ungraded, true colors)
        if (!options?.hideGizmo && gizmoScene && transformHelperRef.current?.visible) {
          renderer.clearDepth();
          renderer.render(gizmoScene, cam);
        }
      },
      [getActiveCamera, syncOrthoFrustum]
    );

    const requestRender = useCallback(() => {
      if (!rendererRef.current || typeof requestAnimationFrame === 'undefined') return;
      dirtyRef.current = true;
      if (rafIdRef.current !== null) return;
      rafIdRef.current = requestAnimationFrame(() => {
        rafIdRef.current = null;
        if (!dirtyRef.current) return;
        dirtyRef.current = false;
        renderFrameNow();
        updateProjectedHandles();
      });
    }, [renderFrameNow, updateProjectedHandles]);

    // Rebuild render targets & renderer size on resize or quality change
    const resizeRenderer = useCallback(
      (width: number, height: number, targetQuality: Studio3DQuality, dprOverride?: number) => {
        const renderer = rendererRef.current;
        const persp = perspCamRef.current;
        const postUniforms = postUniformsRef.current;
        if (!renderer || !persp || !postUniforms) return;

        const safeW = Math.max(32, Math.floor(width));
        const safeH = Math.max(32, Math.floor(height));
        viewportSizeRef.current = { w: safeW, h: safeH };

        const dpr = dprOverride ?? getTargetDpr(targetQuality);
        renderer.setPixelRatio(dpr);
        renderer.setSize(safeW, safeH, false);

        const rtW = Math.max(32, Math.floor(safeW * dpr));
        const rtH = Math.max(32, Math.floor(safeH * dpr));
        const isWebGL2 = renderer.capabilities.isWebGL2;
        const samples = isWebGL2 && targetQuality !== 'low' ? 4 : 0;

        // Dispose previous targets cleanly before recreating if samples changed
        if (colorRTRef.current) {
          if (colorRTRef.current.samples !== samples) {
            colorRTRef.current.dispose();
            colorRTRef.current = null;
          } else {
            colorRTRef.current.setSize(rtW, rtH);
          }
        }
        if (!colorRTRef.current) {
          colorRTRef.current = new THREE.WebGLRenderTarget(rtW, rtH, {
            minFilter: THREE.LinearFilter,
            magFilter: THREE.LinearFilter,
            format: THREE.RGBAFormat,
            type: isWebGL2 ? THREE.HalfFloatType : THREE.UnsignedByteType,
            samples,
          });
        }

        const outlineActive = useStudio3DStore.getState().material.outlineEnabled;
        if (outlineActive) {
          if (normalDepthRTRef.current) {
            normalDepthRTRef.current.setSize(rtW, rtH);
          } else {
            normalDepthRTRef.current = new THREE.WebGLRenderTarget(rtW, rtH, {
              minFilter: THREE.NearestFilter,
              magFilter: THREE.NearestFilter,
              format: THREE.RGBAFormat,
              type: THREE.UnsignedByteType,
            });
          }
          postUniforms.tNormalDepth.value = normalDepthRTRef.current.texture;
        } else {
          if (normalDepthRTRef.current) {
            normalDepthRTRef.current.dispose();
            normalDepthRTRef.current = null;
          }
          postUniforms.tNormalDepth.value = colorRTRef.current.texture;
        }

        postUniforms.tDiffuse.value = colorRTRef.current.texture;
        postUniforms.uResolution.value.set(rtW, rtH);
        persp.aspect = safeW / safeH;
        persp.updateProjectionMatrix();
        syncOrthoFrustum();
        requestRender();
      },
      [requestRender, syncOrthoFrustum]
    );

    // Sample pixel directly from WebGL backbuffer at CSS coordinates (clientX, clientY)
    const samplePixelAtClient = useCallback(
      (clientX: number, clientY: number): { x: number; y: number; hex: string } | null => {
        const renderer = rendererRef.current;
        const canvas = canvasRef.current;
        if (!renderer || !canvas) return null;
        const rect = canvas.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return null;

        const localX = Math.max(0, Math.min(rect.width - 1, clientX - rect.left));
        const localY = Math.max(0, Math.min(rect.height - 1, clientY - rect.top));

        // Ensure fresh backbuffer without gizmo overlay before reading pixels
        renderFrameNow({ hideGizmo: true });

        const gl = renderer.getContext();
        const drawingW = gl.drawingBufferWidth;
        const drawingH = gl.drawingBufferHeight;
        const px = Math.max(0, Math.min(drawingW - 1, Math.floor((localX / rect.width) * drawingW)));
        const py = Math.max(
          0,
          Math.min(drawingH - 1, drawingH - 1 - Math.floor((localY / rect.height) * drawingH))
        );

        const buf = new Uint8Array(4);
        gl.readPixels(px, py, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, buf);
        const hex = `#${buf[0].toString(16).padStart(2, '0')}${buf[1]
          .toString(16)
          .padStart(2, '0')}${buf[2].toString(16).padStart(2, '0')}`;

        // Restore gizmo frame if needed
        renderFrameNow();
        return { x: localX, y: localY, hex };
      },
      [renderFrameNow]
    );

    // Imperative snapshot & framing API
    useImperativeHandle(
      ref,
      () => ({
        captureSnapshot(options?: Studio3DSnapshotOptions): HTMLCanvasElement | null {
          const renderer = rendererRef.current;
          const canvas = canvasRef.current;
          if (!renderer || !canvas) return null;

          const prevW = viewportSizeRef.current.w;
          const prevH = viewportSizeRef.current.h;
          const curQuality = useStudio3DStore.getState().quality;

          const targetW = options?.width ? Math.max(64, Math.min(2048, Math.round(options.width))) : prevW;
          const targetH = options?.height ? Math.max(64, Math.min(2048, Math.round(options.height))) : prevH;
          const needTempResize = targetW !== prevW || targetH !== prevH;

          try {
            if (needTempResize) {
              // Use dpr=1 for explicit target pixel dimensions to avoid 2x VRAM spikes on HiDPI screens
              resizeRenderer(targetW, targetH, 'high', 1);
            }
            renderFrameNow({
              hideGizmo: true,
              hideGrid: options?.hideGrid ?? true,
              forceTransparentBg: options?.transparentBackground ?? false,
            });

            const out = document.createElement('canvas');
            out.width = canvas.width;
            out.height = canvas.height;
            const ctx = out.getContext('2d');
            if (!ctx) return null;
            ctx.drawImage(canvas, 0, 0);
            return out;
          } finally {
            if (needTempResize) {
              resizeRenderer(prevW, prevH, curQuality);
            } else {
              renderFrameNow();
            }
          }
        },

        frameScene(itemId?: string): void {
          const modelsRoot = modelsRootRef.current;
          const persp = perspCamRef.current;
          if (!modelsRoot || !persp) return;

          const targetObj = itemId ? mountedModelsRef.current.get(itemId)?.group : modelsRoot;
          if (!targetObj) return;
          targetObj.updateMatrixWorld(true);
          const box = new THREE.Box3().setFromObject(targetObj);
          if (box.isEmpty()) return;

          const center = new THREE.Vector3();
          const sphere = new THREE.Sphere();
          box.getCenter(center);
          box.getBoundingSphere(sphere);

          const radius = Math.max(0.45, sphere.radius);
          const fovRad = THREE.MathUtils.degToRad(persp.fov);
          const dist = Math.max(1.8, (radius / Math.sin(fovRad * 0.5)) * 1.12);

          const dir = persp.position.clone().sub(targetVecRef.current);
          if (dir.lengthSq() < 1e-4) dir.set(-0.22, 0.08, 1);
          dir.normalize();

          targetVecRef.current.copy(center);
          persp.position.copy(center).addScaledVector(dir, dist);
          persp.lookAt(center);
          syncOrthoFrustum();
          studio3DStoreActions.setCamera({
            position: [round2(persp.position.x), round2(persp.position.y), round2(persp.position.z)],
            target: [round2(center.x), round2(center.y), round2(center.z)],
          });
          requestRender();
        },
      }),
      [renderFrameNow, requestRender, resizeRenderer, syncOrthoFrustum]
    );

    // =========================================================================
    // 1. Mount & Dispose WebGL Renderer, Scenes, Cameras, Post-FX & Gizmo
    // =========================================================================
    useEffect(() => {
      const host = hostRef.current;
      const canvasHost = canvasHostRef.current;
      if (!host || !canvasHost) return;

      while (canvasHost.firstChild) {
        canvasHost.removeChild(canvasHost.firstChild);
      }

      let renderer: THREE.WebGLRenderer;
      try {
        renderer = createSafeWebGLRenderer({
          alpha: true,
          antialias: true,
          preserveDrawingBuffer: true,
        });
      } catch (err) {
        setLoadingProgress(null);
        setWebglError(
          err instanceof Error
            ? td(err.message)
            : t('WebGL is unavailable in this environment.')
        );
        return;
      }

      const canvas = renderer.domElement ?? document.createElement('canvas');
      canvas.setAttribute('data-testid', 'studio3d-canvas');
      canvas.className = 'block w-full h-full';
      canvasHost.appendChild(canvas);
      canvasRef.current = canvas;

      renderer.autoClear = false;
      renderer.shadowMap.enabled = true;
      renderer.shadowMap.type = THREE.PCFShadowMap;
      renderer.toneMapping = THREE.NoToneMapping;
      renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
      rendererRef.current = renderer;

      const scene = new THREE.Scene();
      sceneRef.current = scene;

      const gizmoScene = new THREE.Scene();
      gizmoSceneRef.current = gizmoScene;

      const envRT = createStudioEnvironmentMap(renderer);
      if (envRT) {
        scene.environment = envRT.texture;
        envMapRTRef.current = envRT;
      }

      const initialCam = useStudio3DStore.getState().camera;
      const persp = new THREE.PerspectiveCamera(initialCam.fov, 1, 0.08, 60);
      persp.position.set(...initialCam.position);
      targetVecRef.current.set(...initialCam.target);
      persp.lookAt(targetVecRef.current);
      perspCamRef.current = persp;

      const ortho = new THREE.OrthographicCamera(-2, 2, 2, -2, 0.08, 60);
      ortho.position.copy(persp.position);
      ortho.lookAt(targetVecRef.current);
      orthoCamRef.current = ortho;
      activeCamRef.current = initialCam.projection === 'orthographic' ? ortho : persp;

      // Scene containers
      const modelsRoot = new THREE.Group();
      modelsRoot.name = 'Studio3DModelsRoot';
      scene.add(modelsRoot);
      modelsRootRef.current = modelsRoot;

      const lightsRoot = new THREE.Group();
      lightsRoot.name = 'Studio3DLightsRoot';
      scene.add(lightsRoot);
      lightsRootRef.current = lightsRoot;

      const hemi = new THREE.HemisphereLight('#6f85a6', '#4e4138', 0.55);
      scene.add(hemi);
      hemiLightRef.current = hemi;

      const ambient = new THREE.AmbientLight('#ffffff', 0.16);
      scene.add(ambient);
      ambientLightRef.current = ambient;

      // Studio floor grid & soft shadow catcher plane
      const grid = new THREE.GridHelper(10, 20, 0x5c6370, 0x343840);
      grid.position.y = -0.96;
      const gridMats = Array.isArray(grid.material) ? grid.material : [grid.material];
      for (const gm of gridMats) {
        gm.transparent = true;
        gm.opacity = 0.35;
      }
      grid.visible = useStudio3DStore.getState().showGrid;
      scene.add(grid);
      gridHelperRef.current = grid;

      const shadowPlaneGeo = new THREE.PlaneGeometry(14, 14);
      const shadowPlaneMat = new THREE.ShadowMaterial({ opacity: 0.34, depthWrite: false });
      const shadowPlane = new THREE.Mesh(shadowPlaneGeo, shadowPlaneMat);
      shadowPlane.rotation.x = -Math.PI / 2;
      shadowPlane.position.y = -0.955;
      shadowPlane.receiveShadow = true;
      scene.add(shadowPlane);
      shadowPlaneRef.current = shadowPlane;

      // Post-processing fullscreen quad
      const { material: postMat, uniforms: postUniforms } = createStudio3DPostMaterial();
      const postScene = new THREE.Scene();
      const postCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
      const quadGeo = new THREE.PlaneGeometry(2, 2);
      const quadMesh = new THREE.Mesh(quadGeo, postMat);
      postScene.add(quadMesh);
      postSceneRef.current = postScene;
      postCamRef.current = postCam;
      postMatRef.current = postMat;
      postUniformsRef.current = postUniforms;

      const normalDepthMat = createNormalDepthOverrideMaterial();
      normalDepthMatRef.current = normalDepthMat;

      // TransformControls Gizmo on overlay gizmoScene
      const tc = new TransformControls(activeCamRef.current, canvas);
      tc.size = 0.78;
      tc.setSpace(useStudio3DStore.getState().gizmoSpace);
      const tcHelper = tc.getHelper();
      tcHelper.visible = false;
      gizmoScene.add(tcHelper);
      transformControlsRef.current = tc;
      transformHelperRef.current = tcHelper;

      const onTcDraggingChanged = (ev: { value?: unknown }) => {
        const dragging = Boolean(ev.value);
        isGizmoDraggingRef.current = dragging;
        if (dragging) {
          studio3DStoreActions.beginHistoryBatch();
        } else {
          // Persist final transform cleanly and commit pre-drag undo snapshot
          const obj = tc.object;
          const itemId = obj?.userData?.studioItemId as string | undefined;
          if (obj && itemId) {
            studio3DStoreActions.updateItemTransform(
              itemId,
              {
                position: [round2(obj.position.x), round2(obj.position.y), round2(obj.position.z)],
                rotation: [
                  round1(THREE.MathUtils.radToDeg(obj.rotation.x)),
                  round1(THREE.MathUtils.radToDeg(obj.rotation.y)),
                  round1(THREE.MathUtils.radToDeg(obj.rotation.z)),
                ],
                scale: [round2(obj.scale.x), round2(obj.scale.y), round2(obj.scale.z)],
              },
              false
            );
          }
          studio3DStoreActions.endHistoryBatch();
        }
        requestRender();
      };

      const onTcObjectChange = () => {
        const obj = tc.object;
        const itemId = obj?.userData?.studioItemId as string | undefined;
        if (obj && itemId) {
          studio3DStoreActions.updateItemTransform(
            itemId,
            {
              position: [round2(obj.position.x), round2(obj.position.y), round2(obj.position.z)],
              rotation: [
                round1(THREE.MathUtils.radToDeg(obj.rotation.x)),
                round1(THREE.MathUtils.radToDeg(obj.rotation.y)),
                round1(THREE.MathUtils.radToDeg(obj.rotation.z)),
              ],
              scale: [round2(obj.scale.x), round2(obj.scale.y), round2(obj.scale.z)],
            },
            false
          );
        }
        requestRender();
      };

      tc.addEventListener('dragging-changed', onTcDraggingChanged as never);
      tc.addEventListener('objectChange', onTcObjectChange as never);
      tc.addEventListener('change', requestRender as never);

      // ResizeObserver for crisp responsive viewport
      const ro = new ResizeObserver((entries) => {
        for (const entry of entries) {
          const { width, height } = entry.contentRect;
          if (width > 8 && height > 8) {
            resizeRenderer(width, height, useStudio3DStore.getState().quality);
          }
        }
      });
      ro.observe(host);

      const initialRect = host.getBoundingClientRect();
      resizeRenderer(
        initialRect.width > 16 ? initialRect.width : 320,
        initialRect.height > 16 ? initialRect.height : 320,
        useStudio3DStore.getState().quality
      );

      setWebglError(null);
      setSceneReadyVersion((v) => v + 1);

      const mountedModels = mountedModelsRef.current;
      const mountedLights = mountedLightsRef.current;
      const onContextLost = (e: Event) => {
        e.preventDefault();
        setWebglError(t('WebGL context lost — waiting for GPU recovery.'));
      };
      const onContextRestored = () => {
        setWebglError(null);
        requestRender();
      };
      canvas.addEventListener('webglcontextlost', onContextLost, false);
      canvas.addEventListener('webglcontextrestored', onContextRestored, false);
      isUnmountedRef.current = false;

      return () => {
        isUnmountedRef.current = true;
        suppressedGizmoCleanupRef.current?.();
        suppressedGizmoCleanupRef.current = null;
        if (eyedropperRafRef.current !== null) {
          cancelAnimationFrame(eyedropperRafRef.current);
          eyedropperRafRef.current = null;
        }
        canvas.removeEventListener('webglcontextlost', onContextLost, false);
        canvas.removeEventListener('webglcontextrestored', onContextRestored, false);
        if (lightHandleDragRef.current?.hasDragged || isGizmoDraggingRef.current) {
          lightHandleDragRef.current = null;
          isGizmoDraggingRef.current = false;
          studio3DStoreActions.endHistoryBatch();
        } else {
          lightHandleDragRef.current = null;
        }
        ro.disconnect();
        if (rafIdRef.current !== null) {
          cancelAnimationFrame(rafIdRef.current);
          rafIdRef.current = null;
        }
        tc.removeEventListener('dragging-changed', onTcDraggingChanged as never);
        tc.removeEventListener('objectChange', onTcObjectChange as never);
        tc.removeEventListener('change', requestRender as never);
        tc.detach();
        tc.dispose();

        // Dispose only per-mount materials (never shared template BufferGeometries)
        for (const [, entry] of mountedModels) {
          entry.material.dispose();
          releaseStudio3DModelInstance(entry.group);
        }
        mountedModels.clear();
        for (const [, entry] of mountedLights) {
          if (entry.light.shadow?.map) {
            entry.light.shadow.map.dispose();
          }
          entry.light.dispose();
        }
        mountedLights.clear();

        shadowPlaneGeo.dispose();
        shadowPlaneMat.dispose();
        grid.geometry.dispose();
        for (const gm of gridMats) gm.dispose();
        quadGeo.dispose();
        postMat.dispose();
        normalDepthMat.dispose();
        colorRTRef.current?.dispose();
        normalDepthRTRef.current?.dispose();
        envMapRTRef.current?.dispose();
        try {
          if (typeof renderer.forceContextLoss === 'function') {
            renderer.forceContextLoss();
          }
        } catch {
          // Ignore forceContextLoss errors on already-lost contexts
        }
        renderer.dispose();
        canvas.width = 0;
        canvas.height = 0;
        if (canvas.parentNode) {
          canvas.parentNode.removeChild(canvas);
        }
        canvasRef.current = null;

        colorRTRef.current = null;
        normalDepthRTRef.current = null;
        envMapRTRef.current = null;
        rendererRef.current = null;
        sceneRef.current = null;
        gizmoSceneRef.current = null;
        perspCamRef.current = null;
        orthoCamRef.current = null;
        activeCamRef.current = null;
        modelsRootRef.current = null;
        lightsRootRef.current = null;
        transformControlsRef.current = null;
        transformHelperRef.current = null;
      };
    }, [requestRender, resizeRenderer]);

    // =========================================================================
    // 2. Sync Camera changes coming from store (presets / projection / FOV / undo)
    // =========================================================================
    useEffect(() => {
      const persp = perspCamRef.current;
      const ortho = orthoCamRef.current;
      const tc = transformControlsRef.current;
      if (!persp || !ortho) return;

      persp.fov = cameraState.fov;
      persp.position.set(...cameraState.position);
      targetVecRef.current.set(...cameraState.target);
      persp.lookAt(targetVecRef.current);
      persp.updateProjectionMatrix();
      syncOrthoFrustum();

      const nextCam = cameraState.projection === 'orthographic' ? ortho : persp;
      activeCamRef.current = nextCam;
      if (tc) {
        tc.camera = nextCam;
      }
      requestRender();
    }, [
      cameraVersion,
      cameraState.fov,
      cameraState.projection,
      cameraState.orthoZoom,
      requestRender,
      syncOrthoFrustum,
    ]);

    // =========================================================================
    // 3. Sync Render Quality (DPR & shadow map size) & Grid
    // =========================================================================
    useEffect(() => {
      const { w, h } = viewportSizeRef.current;
      if (w > 8 && h > 8) {
        resizeRenderer(w, h, quality);
      }
    }, [quality, resizeRenderer]);

    useEffect(() => {
      if (gridHelperRef.current) {
        gridHelperRef.current.visible = showGrid;
        requestRender();
      }
    }, [showGrid, requestRender]);

    // =========================================================================
    // 4. Reconcile Multi-Model Scene Items (load, cache, transform, materials)
    // =========================================================================
    const applyMaterialToEntry = useCallback(
      (entry: MountedModelEntry, item: Studio3DSceneItem) => {
        const state = useStudio3DStore.getState();
        syncStudio3DSurfaceMaterial(
          entry.material,
          entry.uniforms,
          state.material,
          state.lighting,
          item.materialOverride
        );

        const wantOriginal =
          item.sourceType === 'custom' &&
          state.material.useOriginalTextures &&
          Boolean(entry.group.userData.hasEmbeddedTextures) &&
          !state.material.celEnabled &&
          !item.materialOverride;

        entry.group.traverse((obj) => {
          if ((obj as THREE.Mesh).isMesh) {
            const mesh = obj as THREE.Mesh;
            if (wantOriginal && mesh.userData.originalMaterial) {
              mesh.material = mesh.userData.originalMaterial;
            } else {
              mesh.material = entry.material;
            }
          }
        });
        entry.usingOriginalMaterials = wantOriginal;
      },
      []
    );

    const syncTransformToObject = (group: THREE.Group, item: Studio3DSceneItem) => {
      group.visible = item.visible;
      group.position.set(...item.transform.position);
      group.rotation.set(
        THREE.MathUtils.degToRad(item.transform.rotation[0]),
        THREE.MathUtils.degToRad(item.transform.rotation[1]),
        THREE.MathUtils.degToRad(item.transform.rotation[2])
      );
      group.scale.set(...item.transform.scale);
    };

    const syncGizmoAttachment = useCallback(() => {
      const tc = transformControlsRef.current;
      const helper = transformHelperRef.current;
      if (!tc || !helper) return;

      const state = useStudio3DStore.getState();
      const selItem = state.items.find((i) => i.id === state.selectedItemId);
      const entry = selItem ? mountedModelsRef.current.get(selItem.id) : undefined;

      if (
        !selItem ||
        !entry ||
        !selItem.visible ||
        selItem.locked ||
        state.gizmoMode === 'none' ||
        state.eyedropperActive
      ) {
        tc.detach();
        helper.visible = false;
        tc.enabled = false;
      } else {
        tc.setMode(state.gizmoMode);
        tc.setSpace(state.gizmoSpace);
        tc.setTranslationSnap(state.snapEnabled ? 0.1 : null);
        tc.setRotationSnap(state.snapEnabled ? THREE.MathUtils.degToRad(15) : null);
        tc.setScaleSnap(state.snapEnabled ? 0.1 : null);
        if (tc.object !== entry.group) {
          tc.attach(entry.group);
        }
        helper.visible = true;
        tc.enabled = true;
      }
      requestRender();
    }, [requestRender]);

    // =========================================================================
    // 5. Reconcile Multi-Light Rig + Sky + Shadows (reuses GPU shadow maps!)
    // =========================================================================
    const syncLightRig = useCallback(() => {
      const lightsRoot = lightsRootRef.current;
      const hemi = hemiLightRef.current;
      const ambient = ambientLightRef.current;
      const shadowPlane = shadowPlaneRef.current;
      if (!lightsRoot || !hemi || !ambient) return;

      const state = useStudio3DStore.getState();
      const curLighting = state.lighting;
      const shadowMapSize = getShadowMapSize(state.quality);
      const shadowsGlobalOn = curLighting.shadow.enabled;
      const shadowSoftness = curLighting.shadow.softness;

      // Dynamically fit directional/spot light target & shadow frustum to active scene bounds
      const sceneCenter = new THREE.Vector3(0, 0, 0);
      let shadowFrustumRadius = 2.6;
      const modelsRoot = modelsRootRef.current;
      if (modelsRoot && modelsRoot.children.length > 0) {
        modelsRoot.updateMatrixWorld(true);
        const sceneBox = new THREE.Box3().setFromObject(modelsRoot);
        if (!sceneBox.isEmpty()) {
          const sphere = new THREE.Sphere();
          sceneBox.getBoundingSphere(sphere);
          sceneCenter.copy(sphere.center);
          shadowFrustumRadius = Math.max(2.6, Math.min(14, sphere.radius * 1.55));
        }
      }

      const mounted = mountedLightsRef.current;
      const activeIds = new Set(curLighting.lights.map((l) => l.id));

      const disposeMountedLight = (entry: MountedLightEntry) => {
        lightsRoot.remove(entry.light);
        if ('target' in entry.light && entry.light.target) {
          lightsRoot.remove(entry.light.target);
        }
        if (entry.light.shadow?.map) {
          entry.light.shadow.map.dispose();
          entry.light.shadow.map = null;
        }
        entry.light.dispose();
      };

      // Remove deleted lights
      for (const [id, entry] of Array.from(mounted.entries())) {
        if (!activeIds.has(id)) {
          disposeMountedLight(entry);
          mounted.delete(id);
        }
      }

      for (const l of curLighting.lights) {
        const desiredMapSize = l.type === 'point' ? Math.min(1024, shadowMapSize) : shadowMapSize;
        let entry = mounted.get(l.id);

        // Recreate only if light doesn't exist yet, changed type, or changed shadow resolution
        if (entry && (entry.type !== l.type || entry.shadowMapSize !== desiredMapSize)) {
          disposeMountedLight(entry);
          mounted.delete(l.id);
          entry = undefined;
        }

        if (!entry) {
          let lightObj: THREE.DirectionalLight | THREE.SpotLight | THREE.PointLight;
          if (l.type === 'directional') {
            const dir = new THREE.DirectionalLight(l.color, l.intensity);
            dir.shadow.mapSize.set(desiredMapSize, desiredMapSize);
            dir.shadow.bias = -0.00045;
            dir.shadow.normalBias = 0.025;
            lightsRoot.add(dir);
            lightsRoot.add(dir.target);
            lightObj = dir;
          } else if (l.type === 'spot') {
            const spot = new THREE.SpotLight(
              l.color,
              l.intensity,
              Math.max(12, l.distance * 4 + shadowFrustumRadius),
              THREE.MathUtils.degToRad(l.coneAngle),
              l.coneEdge,
              l.decay
            );
            spot.shadow.mapSize.set(desiredMapSize, desiredMapSize);
            spot.shadow.bias = -0.00045;
            spot.shadow.normalBias = 0.024;
            lightsRoot.add(spot);
            lightsRoot.add(spot.target);
            lightObj = spot;
          } else {
            const point = new THREE.PointLight(
              l.color,
              l.intensity,
              Math.max(12, l.distance * 4 + shadowFrustumRadius),
              l.decay
            );
            point.shadow.mapSize.set(desiredMapSize, desiredMapSize);
            point.shadow.bias = -0.0006;
            point.shadow.normalBias = 0.028;
            lightsRoot.add(point);
            lightObj = point;
          }
          entry = { type: l.type, light: lightObj, shadowMapSize: desiredMapSize };
          mounted.set(l.id, entry);
        }

        const isActive = l.enabled && l.intensity > 0.001;
        const [x, y, z] = studioLightSphericalToCartesian(l.azimuth, l.elevation, l.distance);

        entry.light.visible = isActive;
        entry.light.color.set(l.color);
        entry.light.intensity = isActive ? l.intensity : 0;
        entry.light.position.set(sceneCenter.x + x, sceneCenter.y + y, sceneCenter.z + z);
        entry.light.castShadow = isActive && shadowsGlobalOn && l.castShadow;
        entry.light.shadow.radius = shadowSoftness;

        if (entry.light instanceof THREE.DirectionalLight) {
          entry.light.target.position.copy(sceneCenter);
          entry.light.target.updateMatrixWorld();
          const sc = entry.light.shadow.camera;
          sc.near = 0.2;
          sc.far = Math.max(16, shadowFrustumRadius * 4.5 + l.distance);
          sc.left = -shadowFrustumRadius;
          sc.right = shadowFrustumRadius;
          sc.top = shadowFrustumRadius;
          sc.bottom = -shadowFrustumRadius;
          sc.updateProjectionMatrix();
        } else if (entry.light instanceof THREE.SpotLight) {
          entry.light.target.position.copy(sceneCenter);
          entry.light.target.updateMatrixWorld();
          entry.light.distance = Math.max(12, l.distance * 4 + shadowFrustumRadius);
          entry.light.angle = THREE.MathUtils.degToRad(l.coneAngle);
          entry.light.penumbra = l.coneEdge;
          entry.light.decay = l.decay;
          const sc = entry.light.shadow.camera;
          sc.near = 0.25;
          sc.far = Math.max(12, l.distance * 3.5 + shadowFrustumRadius);
          sc.updateProjectionMatrix();
        } else if (entry.light instanceof THREE.PointLight) {
          entry.light.distance = Math.max(12, l.distance * 4 + shadowFrustumRadius);
          entry.light.decay = l.decay;
        }
      }

      // Sky hemisphere + global ambient
      hemi.visible = curLighting.sky.enabled;
      hemi.color.set(curLighting.sky.skyColor);
      hemi.groundColor.set(curLighting.sky.groundColor);
      hemi.intensity = curLighting.sky.enabled ? curLighting.sky.intensity : 0;

      ambient.intensity = curLighting.grading.ambientIntensity;

      // Ground shadow catcher plane
      if (shadowPlane) {
        shadowPlane.visible = curLighting.shadow.enabled && curLighting.shadow.groundShadow;
        (shadowPlane.material as THREE.ShadowMaterial).opacity =
          curLighting.shadow.groundShadowOpacity;
      }

      requestRender();
    }, [requestRender]);

    useEffect(() => {
      const modelsRoot = modelsRootRef.current;
      if (!modelsRoot) {
        setLoadingProgress(null);
        return;
      }

      const mounted = mountedModelsRef.current;
      const activeIds = new Set(items.map((i) => i.id));

      // Remove stale models
      for (const [id, entry] of Array.from(mounted.entries())) {
        if (!activeIds.has(id)) {
          if (transformControlsRef.current?.object === entry.group) {
            transformControlsRef.current.detach();
          }
          modelsRoot.remove(entry.group);
          entry.material.dispose();
          releaseStudio3DModelInstance(entry.group);
          mounted.delete(id);
        }
      }

      // Mount / update active items
      const seq = ++loadSeqRef.current;
      const toLoad: Studio3DSceneItem[] = [];

      for (const item of items) {
        const sourceKey = `${item.sourceType}:${item.sourceId}`;
        const existing = mounted.get(item.id);
        if (existing && existing.sourceKey === sourceKey) {
          if (!isGizmoDraggingRef.current || transformControlsRef.current?.object !== existing.group) {
            syncTransformToObject(existing.group, item);
          }
          applyMaterialToEntry(existing, item);
        } else {
          if (existing) {
            if (transformControlsRef.current?.object === existing.group) {
              transformControlsRef.current.detach();
            }
            modelsRoot.remove(existing.group);
            existing.material.dispose();
            releaseStudio3DModelInstance(existing.group);
            mounted.delete(item.id);
          }
          toLoad.push(item);
        }
      }

      if (toLoad.length === 0) {
        setLoadingProgress(null);
        syncGizmoAttachment();
        requestRender();
        return;
      }

      const controller = new AbortController();
      setLoadError(null);

      (async () => {
        for (let idx = 0; idx < toLoad.length; idx++) {
          const item = toLoad[idx];
          if (controller.signal.aborted || seq !== loadSeqRef.current) return;
          setLoadingProgress({ label: item.name, progress: 0.05 });

          try {
            const template = await loadStudio3DTemplate(item.sourceType, item.sourceId, {
              signal: controller.signal,
              onProgress: (ratio) => {
                if (seq === loadSeqRef.current) {
                  setLoadingProgress({ label: item.name, progress: ratio });
                }
              },
            });

            if (controller.signal.aborted || seq !== loadSeqRef.current || !modelsRootRef.current) {
              return;
            }

            // Verify item still exists in store after async load
            const latestItem = useStudio3DStore.getState().items.find((i) => i.id === item.id);
            if (!latestItem) continue;

            const instance = instantiateStudio3DModel(template, latestItem.id);
            const uniforms = createStudio3DSurfaceUniforms();
            const mat = createStudio3DSurfaceMaterial(uniforms);
            const entry: MountedModelEntry = {
              sourceKey: `${latestItem.sourceType}:${latestItem.sourceId}`,
              group: instance,
              material: mat,
              uniforms,
              usingOriginalMaterials: false,
            };

            syncTransformToObject(instance, latestItem);
            applyMaterialToEntry(entry, latestItem);

            modelsRootRef.current.add(instance);
            mountedModelsRef.current.set(latestItem.id, entry);
            syncGizmoAttachment();
            syncLightRig();
            requestRender();
          } catch (err) {
            if (controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
              return;
            }
            const msg = err instanceof Error ? td(err.message) : t('Failed to load 3D model.');
            setLoadError(msg);
          }
        }

        if (seq === loadSeqRef.current) {
          setLoadingProgress(null);
        }
      })();

      return () => {
        controller.abort();
        setLoadingProgress(null);
      };
    }, [items, sceneReadyVersion, applyMaterialToEntry, requestRender, syncGizmoAttachment, syncLightRig]);

    // Sync gizmo whenever selection/mode/space/snap/eyedropper changes
    useEffect(() => {
      syncGizmoAttachment();
    }, [selectedItemId, gizmoMode, gizmoSpace, snapEnabled, eyedropperActive, syncGizmoAttachment]);

    // Update lights & shadow frustums when lighting, quality, or model positions change
    useEffect(() => {
      syncLightRig();
    }, [lighting, quality, items, syncLightRig]);

    // Lightweight material & uniform sync (zero light/shadow reallocation when scrubbing surface sliders!)
    useEffect(() => {
      if (!rendererRef.current) return;
      for (const item of useStudio3DStore.getState().items) {
        const entry = mountedModelsRef.current.get(item.id);
        if (entry) {
          applyMaterialToEntry(entry, item);
        }
      }
      requestRender();
    }, [material, lighting, applyMaterialToEntry, requestRender]);

    // =========================================================================
    // 6. Viewport Pointer Controls (Orbit, Pan, Zoom, Click-Select, Eyedropper)
    // =========================================================================
    const suppressedGizmoCleanupRef = useRef<(() => void) | null>(null);
    const eyedropperRafRef = useRef<number | null>(null);
    const pendingEyedropperPosRef = useRef<{ x: number; y: number; commitColor: boolean } | null>(null);
    const isUnmountedRef = useRef(false);

    const scheduleEyedropperSample = (clientX: number, clientY: number, commitColor: boolean) => {
      const runSample = (x: number, y: number, commit: boolean) => {
        if (isUnmountedRef.current) return;
        const hit = samplePixelAtClient(x, y);
        if (hit) {
          setEyedropperPreview(hit);
          if (commit) {
            toolStoreActions.setPrimaryColor(hit.hex, false, colorModeRef.current);
          }
        }
      };
      if (typeof requestAnimationFrame === 'undefined') {
        runSample(clientX, clientY, commitColor);
        return;
      }
      // Leading-edge + trailing rAF throttle: immediate response on first hover/drag,
      // coalesced to max 1 GPU readPixels per frame during high-Hz mouse bursts.
      if (eyedropperRafRef.current === null) {
        pendingEyedropperPosRef.current = null;
        runSample(clientX, clientY, commitColor);
        eyedropperRafRef.current = requestAnimationFrame(() => {
          eyedropperRafRef.current = null;
          const pending = pendingEyedropperPosRef.current;
          pendingEyedropperPosRef.current = null;
          if (pending) {
            runSample(pending.x, pending.y, pending.commitColor);
          }
        });
      } else {
        pendingEyedropperPosRef.current = { x: clientX, y: clientY, commitColor };
      }
    };

    const restoreSuppressedGizmo = () => {
      suppressedGizmoCleanupRef.current?.();
      suppressedGizmoCleanupRef.current = null;
      if (gizmoSuppressedRef.current) {
        gizmoSuppressedRef.current = false;
        syncGizmoAttachment();
      }
    };

    const handleViewportPointerDownCapture = (e: React.PointerEvent<HTMLDivElement>) => {
      const tc = transformControlsRef.current;
      if (tc && tc.enabled && (eyedropperActive || e.button !== 0 || e.altKey || e.shiftKey)) {
        tc.enabled = false;
        gizmoSuppressedRef.current = true;
        suppressedGizmoCleanupRef.current?.();
        if (typeof window !== 'undefined') {
          const onEnd = () => restoreSuppressedGizmo();
          window.addEventListener('pointerup', onEnd);
          window.addEventListener('pointercancel', onEnd);
          suppressedGizmoCleanupRef.current = () => {
            window.removeEventListener('pointerup', onEnd);
            window.removeEventListener('pointercancel', onEnd);
          };
        }
      }
    };

    const handleViewportPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
      if (lightHandleDragRef.current) return;

      // Eyedropper samples lit 3D color directly into Ink Studio active brush color
      if (eyedropperActive && e.button === 0) {
        e.preventDefault();
        e.stopPropagation();
        e.currentTarget.setPointerCapture(e.pointerId);
        pointerActionRef.current = {
          mode: 'eyedropper',
          startX: e.clientX,
          startY: e.clientY,
          lastX: e.clientX,
          lastY: e.clientY,
          moved: false,
        };
        const hit = samplePixelAtClient(e.clientX, e.clientY);
        if (hit) {
          setEyedropperPreview(hit);
          toolStoreActions.setPrimaryColor(hit.hex, false, colorModeRef.current);
        }
        return;
      }

      // If TransformControls is dragging or hovered on an axis handle, let gizmo handle it!
      const tc = transformControlsRef.current;
      if (
        tc &&
        tc.enabled &&
        e.button === 0 &&
        !e.altKey &&
        !e.shiftKey &&
        (isGizmoDraggingRef.current || tc.dragging || tc.axis !== null)
      ) {
        return;
      }

      if (e.button !== 0 && e.button !== 1 && e.button !== 2) return;

      e.preventDefault();
      e.currentTarget.setPointerCapture(e.pointerId);

      const isPan = e.button === 1 || e.button === 2 || (e.button === 0 && e.shiftKey);
      pointerActionRef.current = {
        mode: isPan ? 'pan' : 'orbit',
        startX: e.clientX,
        startY: e.clientY,
        lastX: e.clientX,
        lastY: e.clientY,
        moved: false,
      };
    };

    const handleViewportPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
      const act = pointerActionRef.current;
      if (!act) {
        if (eyedropperActive) {
          scheduleEyedropperSample(e.clientX, e.clientY, false);
        }
        return;
      }

      const dx = e.clientX - act.lastX;
      const dy = e.clientY - act.lastY;
      act.lastX = e.clientX;
      act.lastY = e.clientY;

      if (Math.hypot(e.clientX - act.startX, e.clientY - act.startY) > 4) {
        act.moved = true;
      }

      if (act.mode === 'eyedropper') {
        scheduleEyedropperSample(e.clientX, e.clientY, true);
        return;
      }

      const persp = perspCamRef.current;
      if (!persp) return;

      const target = targetVecRef.current;

      if (act.mode === 'orbit') {
        const offset = persp.position.clone().sub(target);
        const spherical = new THREE.Spherical().setFromVector3(offset);
        spherical.theta -= dx * 0.0085;
        spherical.phi = Math.max(0.08, Math.min(Math.PI - 0.08, spherical.phi - dy * 0.0085));
        offset.setFromSpherical(spherical);
        persp.position.copy(target).add(offset);
        persp.lookAt(target);
        syncOrthoFrustum();
        requestRender();
      } else if (act.mode === 'pan') {
        const dist = Math.max(0.3, persp.position.distanceTo(target));
        const { h } = viewportSizeRef.current;
        const panScale = (dist * Math.tan(THREE.MathUtils.degToRad(persp.fov * 0.5)) * 2) / Math.max(100, h);
        const right = new THREE.Vector3().setFromMatrixColumn(persp.matrixWorld, 0);
        const up = new THREE.Vector3().setFromMatrixColumn(persp.matrixWorld, 1);
        const delta = right.multiplyScalar(-dx * panScale).add(up.multiplyScalar(dy * panScale));
        persp.position.add(delta);
        target.add(delta);
        persp.lookAt(target);
        syncOrthoFrustum();
        requestRender();
      }
    };

    const finishViewportPointer = (e: React.PointerEvent<HTMLDivElement>, isCancel: boolean) => {
      restoreSuppressedGizmo();
      const act = pointerActionRef.current;
      if (!act) return;
      pointerActionRef.current = null;

      if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }

      if (act.mode === 'eyedropper') {
        if (!isCancel) {
          const hit = samplePixelAtClient(e.clientX, e.clientY);
          if (hit) {
            toolStoreActions.setPrimaryColor(hit.hex, true, colorModeRef.current);
            onNotify?.(t('Picked {color} from 3D Studio', { color: hit.hex.toUpperCase() }));
          }
        }
        return;
      }

      // Short left-click => Raycast click-to-select a model in the scene!
      if (!isCancel && !act.moved && act.mode === 'orbit' && e.button === 0) {
        const cam = getActiveCamera();
        const canvas = canvasRef.current;
        const modelsRoot = modelsRootRef.current;
        if (cam && canvas && modelsRoot) {
          const rect = canvas.getBoundingClientRect();
          const ndc = new THREE.Vector2(
            ((e.clientX - rect.left) / Math.max(1, rect.width)) * 2 - 1,
            -((e.clientY - rect.top) / Math.max(1, rect.height)) * 2 + 1
          );
          raycasterRef.current.setFromCamera(ndc, cam);
          const hits = raycasterRef.current.intersectObjects(modelsRoot.children, true);
          if (hits.length > 0) {
            let cur: THREE.Object3D | null = hits[0].object;
            let hitId: string | null = null;
            while (cur) {
              if (typeof cur.userData?.studioItemId === 'string') {
                hitId = cur.userData.studioItemId;
                break;
              }
              cur = cur.parent;
            }
            if (hitId) {
              studio3DStoreActions.selectItem(hitId);
            }
          }
        }
        return;
      }

      // Persist updated camera position/target quietly (without bumping cameraVersion)
      const persp = perspCamRef.current;
      if (persp) {
        const tVec = targetVecRef.current;
        studio3DStoreActions.setCamera(
          {
            position: [round2(persp.position.x), round2(persp.position.y), round2(persp.position.z)],
            target: [round2(tVec.x), round2(tVec.y), round2(tVec.z)],
          },
          false
        );
      }
    };

    const handleViewportPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
      finishViewportPointer(e, false);
    };

    const handleViewportPointerCancel = (e: React.PointerEvent<HTMLDivElement>) => {
      finishViewportPointer(e, true);
    };

    const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
      e.preventDefault();
      e.stopPropagation();
      const persp = perspCamRef.current;
      if (!persp) return;

      const factor = e.deltaY > 0 ? 1.09 : 0.915;
      const state = useStudio3DStore.getState();

      if (state.camera.projection === 'orthographic') {
        const nextZoom = Math.max(0.25, Math.min(6, state.camera.orthoZoom / factor));
        studio3DStoreActions.setCamera({ orthoZoom: round2(nextZoom) }, false);
        syncOrthoFrustum();
        requestRender();
        return;
      }

      const target = targetVecRef.current;
      const offset = persp.position.clone().sub(target);
      const nextLen = Math.max(0.75, Math.min(18, offset.length() * factor));
      offset.setLength(nextLen);
      persp.position.copy(target).add(offset);
      persp.lookAt(target);
      syncOrthoFrustum();
      studio3DStoreActions.setCamera(
        {
          position: [round2(persp.position.x), round2(persp.position.y), round2(persp.position.z)],
        },
        false
      );
      requestRender();
    };

    // Interactive on-viewport Light Handle drag (Reference Images 1 & 3!)
    const updateLightFromViewportClient = useCallback(
      (clientX: number, clientY: number, lightId: string, rear: boolean, commit: boolean) => {
        const host = hostRef.current;
        const cam = getActiveCamera();
        if (!host || !cam) return;
        const rect = host.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return;

        // Map screen pointer relative to viewport center into camera-relative light hemisphere, then to world space!
        const nx = ((clientX - rect.left) / rect.width - 0.5) * 2.2;
        const ny = -(((clientY - rect.top) / rect.height - 0.5) * 2.2);
        const len = Math.hypot(nx, ny);
        const cx = len > 0.98 ? (nx / len) * 0.98 : nx;
        const cy = len > 0.98 ? (ny / len) * 0.98 : ny;
        const czMag = Math.sqrt(Math.max(0.01, 1 - cx * cx - cy * cy));
        const cz = rear ? -czMag : czMag;

        cam.updateMatrixWorld();
        const right = new THREE.Vector3().setFromMatrixColumn(cam.matrixWorld, 0);
        const up = new THREE.Vector3().setFromMatrixColumn(cam.matrixWorld, 1);
        const towardCam = new THREE.Vector3().setFromMatrixColumn(cam.matrixWorld, 2);

        const worldDir = new THREE.Vector3()
          .addScaledVector(right, cx)
          .addScaledVector(up, cy)
          .addScaledVector(towardCam, cz)
          .normalize();

        const { azimuth, elevation } = studioLightCartesianToSpherical(
          worldDir.x,
          worldDir.y,
          worldDir.z
        );
        studio3DStoreActions.updateLight(lightId, { azimuth, elevation }, commit);
      },
      [getActiveCamera]
    );

    const handleLightOrbPointerDown = (
      e: React.PointerEvent<HTMLButtonElement>,
      light: Studio3DLight
    ) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      studio3DStoreActions.selectLight(light.id);

      const cam = getActiveCamera();
      let rear = false;
      if (cam) {
        const [lx, ly, lz] = studioLightSphericalToCartesian(light.azimuth, light.elevation, 1);
        const camForward = new THREE.Vector3();
        cam.getWorldDirection(camForward);
        rear = new THREE.Vector3(lx, ly, lz).dot(camForward) > 0.15;
      }
      if (e.altKey) rear = !rear;

      lightHandleDragRef.current = {
        pointerId: e.pointerId,
        lightId: light.id,
        rear,
        startX: e.clientX,
        startY: e.clientY,
        hasDragged: false,
      };
      e.currentTarget.setPointerCapture?.(e.pointerId);
    };

    const handleLightOrbPointerMove = (e: React.PointerEvent<HTMLButtonElement>) => {
      const drag = lightHandleDragRef.current;
      if (!drag || e.pointerId !== drag.pointerId) return;
      e.stopPropagation();
      if (!drag.hasDragged) {
        if (Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY) <= 3) {
          return;
        }
        drag.hasDragged = true;
        studio3DStoreActions.beginHistoryBatch();
      }
      updateLightFromViewportClient(e.clientX, e.clientY, drag.lightId, drag.rear, false);
    };

    const finishLightOrbDrag = (
      e: React.PointerEvent<HTMLButtonElement>,
      isCancel: boolean
    ) => {
      const drag = lightHandleDragRef.current;
      if (!drag || e.pointerId !== drag.pointerId) return;
      e.stopPropagation();
      lightHandleDragRef.current = null;
      if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
      if (drag.hasDragged) {
        if (!isCancel) {
          updateLightFromViewportClient(e.clientX, e.clientY, drag.lightId, drag.rear, false);
        }
        studio3DStoreActions.endHistoryBatch();
      }
    };

    const handleLightOrbPointerUp = (e: React.PointerEvent<HTMLButtonElement>) => {
      finishLightOrbDrag(e, false);
    };

    const handleLightOrbPointerCancel = (e: React.PointerEvent<HTMLButtonElement>) => {
      finishLightOrbDrag(e, true);
    };

    // Drag & Drop custom 3D model files directly onto the viewport
    const handleDragOver = (e: React.DragEvent<HTMLDivElement>) => {
      if (Array.from(e.dataTransfer.types || []).includes('Files')) {
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
        setIsDragOverFile(true);
      }
    };

    const handleDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
      if (!e.currentTarget.contains?.(e.relatedTarget as Node | null)) {
        setIsDragOverFile(false);
      }
    };

    const handleDrop = async (e: React.DragEvent<HTMLDivElement>) => {
      e.preventDefault();
      setIsDragOverFile(false);
      const files = Array.from(e.dataTransfer.files || []);
      if (files.length === 0) return;
      const modelFiles = files.filter((f) => detect3DModelFormat(f.name) !== null);
      if (modelFiles.length === 0) {
        const msg = t('Unsupported 3D format. Please upload a .glb, .gltf, or .obj file.');
        setLoadError(msg);
        onNotify?.(msg);
        return;
      }

      const importedNames: string[] = [];
      const errors: string[] = [];
      try {
        for (let i = 0; i < modelFiles.length; i++) {
          if (isUnmountedRef.current) break;
          const modelFile = modelFiles[i];
          setLoadingProgress({
            label: modelFile.name,
            progress: (i + 0.35) / modelFiles.length,
          });
          try {
            const meta = await importCustom3DModelFile(modelFile);
            if (isUnmountedRef.current) break;
            studio3DStoreActions.registerCustomModel(meta, true);
            importedNames.push(meta.name);
          } catch (err) {
            const msg = err instanceof Error ? td(err.message) : t('Failed to import 3D model.');
            errors.push(modelFiles.length > 1 ? `${modelFile.name}: ${msg}` : msg);
          }
        }
        if (isUnmountedRef.current) return;
        if (importedNames.length > 0) {
          const successMsg =
            importedNames.length === 1
              ? t('Added 3D model "{name}" to stage', { name: importedNames[0] })
              : t('Added {count} 3D models to stage', { count: importedNames.length });
          onNotify?.(errors.length > 0 ? `${successMsg} (${errors[0]})` : successMsg);
        }
        if (errors.length > 0) {
          setLoadError(errors[0]);
          if (importedNames.length === 0) {
            onNotify?.(errors[0]);
          }
        }
      } finally {
        if (!isUnmountedRef.current) {
          setLoadingProgress(null);
        }
      }
    };

    const selectedItem = items.find((i) => i.id === selectedItemId) ?? null;

    return (
      <div
        ref={hostRef}
        data-testid="studio3d-viewport"
        onPointerDownCapture={handleViewportPointerDownCapture}
        onPointerDown={handleViewportPointerDown}
        onPointerMove={handleViewportPointerMove}
        onPointerUp={handleViewportPointerUp}
        onPointerCancel={handleViewportPointerCancel}
        onPointerLeave={() => setEyedropperPreview(null)}
        onWheel={handleWheel}
        onDoubleClick={(e) => {
          if (e.target === canvasRef.current) {
            studio3DStoreActions.resetCamera();
          }
        }}
        onContextMenu={(e) => e.preventDefault()}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        className={`relative w-full h-full overflow-hidden rounded-ui-md border border-ui-subtle bg-ui-void select-none touch-none ${
          eyedropperActive ? 'cursor-crosshair' : 'cursor-grab active:cursor-grabbing'
        } ${className}`}
      >
        <div ref={canvasHostRef} className="w-full h-full" />

        {/* Interactive Viewport Light Rays & Draggable Handles (Reference Images 1 & 3) */}
        {lighting.interactiveLights && !eyedropperActive && projectedHandles.length > 0 && (
          <div className="absolute inset-0 pointer-events-none overflow-hidden">
            <svg className="absolute inset-0 w-full h-full" aria-hidden="true">
              {projectedHandles
                .filter((h) => h.selected)
                .map((h) => (
                  <line
                    key={`ray-${h.id}`}
                    x1={h.originX}
                    y1={h.originY}
                    x2={h.x}
                    y2={h.y}
                    stroke={h.color}
                    strokeOpacity={h.enabled ? 0.6 : 0.25}
                    strokeWidth={1.6}
                    strokeDasharray={h.isBehind ? '4 3' : undefined}
                  />
                ))}
            </svg>

            {projectedHandles.map((h) => {
              const light = lighting.lights.find((l) => l.id === h.id);
              if (!light) return null;
              return (
                <button
                  key={h.id}
                  type="button"
                  data-testid={`studio3d-viewport-light-handle-${h.id}`}
                  onPointerDown={(e) => handleLightOrbPointerDown(e, light)}
                  onPointerMove={handleLightOrbPointerMove}
                  onPointerUp={handleLightOrbPointerUp}
                  onPointerCancel={handleLightOrbPointerCancel}
                  onLostPointerCapture={handleLightOrbPointerCancel}
                  style={{
                    left: h.x,
                    top: h.y,
                    transform: 'translate(-50%, -50%)',
                    borderColor: h.selected ? '#ffffff' : h.color,
                    backgroundColor: h.isBehind ? 'rgba(18,20,24,0.78)' : h.color,
                    boxShadow: h.selected ? `0 0 12px ${h.color}` : undefined,
                  }}
                  title={t('Drag {name} light directly in viewport (Alt+drag flips front/back)', {
                    name: h.name,
                  })}
                  className={`pointer-events-auto absolute rounded-full border-2 cursor-grab active:cursor-grabbing transition-transform hover:scale-125 ${
                    h.selected ? 'w-4 h-4 z-20' : 'w-3 h-3 z-10 opacity-75 hover:opacity-100'
                  } ${!h.enabled ? 'opacity-30' : ''}`}
                />
              );
            })}
          </div>
        )}

        {/* Top-left Micro Transform Gizmo Bar (Move / Rotate / Scale any model in the scene) */}
        <div
          onPointerDown={(e) => e.stopPropagation()}
          className="absolute top-1.5 left-1.5 z-20 flex items-center gap-0.5 p-0.5 rounded-ui-sm bg-ui-floating/88 backdrop-blur-sm border border-ui-subtle shadow-ui-floating"
        >
          {(
            [
              { id: 'none', icon: MousePointer2, label: t('Orbit / Select') },
              { id: 'translate', icon: Move, label: t('Move Model') },
              { id: 'rotate', icon: RotateCw, label: t('Rotate Model') },
              { id: 'scale', icon: Scale, label: t('Scale Model') },
            ] as const
          ).map(({ id, icon: Icon, label }) => {
            const active = gizmoMode === id && !eyedropperActive;
            return (
              <button
                key={id}
                type="button"
                data-testid={`studio3d-gizmo-${id}`}
                onClick={() => {
                  studio3DStoreActions.setEyedropperActive(false);
                  studio3DStoreActions.setGizmoMode(id);
                }}
                title={label}
                aria-label={label}
                aria-pressed={active}
                className={`w-5.5 h-5.5 rounded-ui-xs flex items-center justify-center transition-colors cursor-pointer ${
                  active
                    ? 'bg-ui-accent text-ui-accent-contrast'
                    : 'text-ui-icon-muted hover:text-ui-primary hover:bg-ui-control-hover'
                }`}
              >
                <Icon className="w-3 h-3" />
              </button>
            );
          })}

          {gizmoMode !== 'none' && (
            <>
              <div className="w-px h-3.5 bg-ui-subtle mx-0.5" />
              <button
                type="button"
                data-testid="studio3d-gizmo-space"
                onClick={() =>
                  studio3DStoreActions.setGizmoSpace(gizmoSpace === 'world' ? 'local' : 'world')
                }
                title={
                  gizmoSpace === 'world'
                    ? t('World Axis Space (Click for Local)')
                    : t('Local Axis Space (Click for World)')
                }
                className="h-5.5 px-1 rounded-ui-xs flex items-center gap-0.5 text-[9px] font-ui-mono uppercase text-ui-secondary hover:text-ui-primary hover:bg-ui-control-hover cursor-pointer"
              >
                {gizmoSpace === 'world' ? (
                  <Globe className="w-2.5 h-2.5" />
                ) : (
                  <Box className="w-2.5 h-2.5" />
                )}
              </button>
              <button
                type="button"
                data-testid="studio3d-gizmo-snap"
                onClick={() => studio3DStoreActions.setSnapEnabled(!snapEnabled)}
                title={t('Toggle Transform Snapping')}
                aria-pressed={snapEnabled}
                className={`w-5.5 h-5.5 rounded-ui-xs flex items-center justify-center transition-colors cursor-pointer ${
                  snapEnabled
                    ? 'bg-ui-accent-subtle text-ui-accent'
                    : 'text-ui-icon-muted hover:text-ui-primary hover:bg-ui-control-hover'
                }`}
              >
                <Magnet className="w-3 h-3" />
              </button>
            </>
          )}
        </div>

        {/* Top-right Viewport Corner Actions: Eyedropper + Theater Fullscreen Toggle */}
        <div
          onPointerDown={(e) => e.stopPropagation()}
          className="absolute top-1.5 right-1.5 z-20 flex items-center gap-0.5 p-0.5 rounded-ui-sm bg-ui-floating/88 backdrop-blur-sm border border-ui-subtle shadow-ui-floating"
        >
          <button
            type="button"
            data-testid="studio3d-eyedropper-toggle"
            onClick={() => studio3DStoreActions.setEyedropperActive(!eyedropperActive)}
            title={t('Sample Color from Lit 3D Model into Active Brush')}
            aria-label={t('3D Eyedropper')}
            aria-pressed={eyedropperActive}
            className={`w-5.5 h-5.5 rounded-ui-xs flex items-center justify-center transition-colors cursor-pointer ${
              eyedropperActive
                ? 'bg-ui-accent text-ui-accent-contrast'
                : 'text-ui-icon-muted hover:text-ui-primary hover:bg-ui-control-hover'
            }`}
          >
            <Pipette className="w-3 h-3" />
          </button>

          {onToggleTheater && (
            <button
              type="button"
              data-testid="studio3d-theater-toggle"
              onClick={onToggleTheater}
              title={isTheater ? t('Exit Expanded Studio') : t('Expand 3D Studio View')}
              aria-label={isTheater ? t('Exit Expanded Studio') : t('Expand 3D Studio View')}
              className="w-5.5 h-5.5 rounded-ui-xs flex items-center justify-center text-ui-icon-muted hover:text-ui-primary hover:bg-ui-control-hover transition-colors cursor-pointer"
            >
              {isTheater ? <Minimize2 className="w-3 h-3" /> : <Expand className="w-3 h-3" />}
            </button>
          )}
        </div>

        {/* Bottom-left subtle active model & scene badge */}
        {selectedItem && (
          <div className="pointer-events-none absolute bottom-1.5 left-1.5 z-10 flex items-center gap-1.5 px-1.5 py-0.5 rounded-ui-xs bg-ui-void/65 backdrop-blur-xs border border-ui-subtle/60 text-[9.5px] text-ui-secondary">
            <span className="truncate max-w-[140px]">{td(selectedItem.name)}</span>
            {items.length > 1 && (
              <span className="font-ui-mono text-[9px] text-ui-accent">
                +{items.length - 1}
              </span>
            )}
          </div>
        )}

        {/* Live Eyedropper Loupe Badge */}
        {eyedropperActive && eyedropperPreview && (
          <div
            data-testid="studio3d-eyedropper-loupe"
            style={{
              left: Math.max(4, Math.min(viewportSizeRef.current.w - 78, eyedropperPreview.x + 14)),
              top: Math.max(4, Math.min(viewportSizeRef.current.h - 28, eyedropperPreview.y - 26)),
            }}
            className="pointer-events-none absolute z-30 flex items-center gap-1.5 px-1.5 py-0.5 rounded-ui-sm bg-ui-elevated border border-ui-strong shadow-ui-floating text-[10px] font-ui-mono text-ui-primary"
          >
            <span
              className="w-3.5 h-3.5 rounded-full border border-white/60 shrink-0"
              style={{ backgroundColor: eyedropperPreview.hex }}
            />
            <span>{eyedropperPreview.hex.toUpperCase()}</span>
          </div>
        )}

        {/* Loading Progress Overlay */}
        {loadingProgress && (
          <div className="pointer-events-none absolute inset-x-3 bottom-3 z-30 p-2 rounded-ui-sm bg-ui-floating/92 border border-ui-default shadow-ui-floating">
            <div className="flex items-center justify-between text-[10px] text-ui-primary mb-1">
              <span className="truncate">{t('Loading {name}...', { name: loadingProgress.label })}</span>
              <span className="font-ui-mono tabular-nums text-ui-accent">
                {Math.round(loadingProgress.progress * 100)}%
              </span>
            </div>
            <div className="w-full h-1 rounded-full bg-ui-input overflow-hidden">
              <div
                className="h-full bg-ui-accent transition-all duration-150"
                style={{ width: `${Math.max(8, Math.round(loadingProgress.progress * 100))}%` }}
              />
            </div>
          </div>
        )}

        {/* Drag-and-Drop 3D File Overlay */}
        {isDragOverFile && (
          <div className="pointer-events-none absolute inset-0 z-30 flex flex-col items-center justify-center gap-1.5 bg-ui-void/80 border-2 border-dashed border-ui-accent rounded-ui-md text-ui-accent">
            <Upload className="w-6 h-6" />
            <span className="text-[11px] font-medium">{t('Drop .GLB / .GLTF / .OBJ to Add to Scene')}</span>
          </div>
        )}

        {/* Error / WebGL Fallback Overlay */}
        {(webglError || loadError) && (
          <div
            data-testid="studio3d-viewport-error"
            className="absolute inset-x-3 top-10 z-30 p-2 rounded-ui-sm bg-ui-elevated/95 border border-ui-danger/50 text-[10.5px] text-ui-danger shadow-ui-floating flex items-center justify-between gap-2"
          >
            <span className="truncate">{webglError ?? loadError}</span>
            {loadError && !webglError && (
              <button
                type="button"
                onClick={() => setLoadError(null)}
                className="px-1.5 py-0.5 rounded-ui-xs bg-ui-control text-ui-primary text-[9.5px] cursor-pointer"
              >
                {t('Dismiss')}
              </button>
            )}
          </div>
        )}
      </div>
    );
  }
);
Studio3DViewport.displayName = 'Studio3DViewport';
