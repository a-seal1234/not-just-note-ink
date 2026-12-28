/* The "blue and yellow" canvas. The color math is the same as src/utils/pigmentMath.ts in the app. */
(() => {
  var __getOwnPropNames = Object.getOwnPropertyNames;
  var __esm = (fn, res, err) => function __init() {
    if (err) throw err[0];
    try {
      return fn && (res = (0, fn[__getOwnPropNames(fn)[0]])(fn = 0)), res;
    } catch (e) {
      throw err = [e], e;
    }
  };
  var __commonJS = (cb, mod) => function __require() {
    try {
      return mod || (0, cb[__getOwnPropNames(cb)[0]])((mod = { exports: {} }).exports, mod), mod.exports;
    } catch (e) {
      throw mod = 0, e;
    }
  };

  function srgbToLinear(c255) {
    if (c255 <= 0) return 0;
    if (c255 >= 255) return 1;
    const idx = c255 | 0;
    const frac = c255 - idx;
    if (idx >= 255) return 1;
    const v0 = SRGB_TO_LINEAR_LUT[idx];
    return frac > 0 ? v0 + (SRGB_TO_LINEAR_LUT[idx + 1] - v0) * frac : v0;
  }
  function linearToSrgb255(c) {
    if (c <= 0) return 0;
    if (c >= 1) return 255;
    if (c <= 31308e-7) return c * (12.92 * 255);
    const pos = c * LIN_TO_SRGB_SIZE;
    const idx = pos | 0;
    const v0 = LIN_TO_SRGB_LUT[idx];
    return v0 + (LIN_TO_SRGB_LUT[idx + 1] - v0) * (pos - idx);
  }
  function clamp255(v) {
    return v <= 0 ? 0 : v >= 255 ? 255 : v;
  }
  function measuredToInternal(rm) {
    const x = rm > SAUNDERSON_K1 ? (rm - SAUNDERSON_K1) * SAUNDERSON_INV_ONE_MINUS_K1 : 0;
    const ri = x / (SAUNDERSON_ONE_MINUS_K2 + SAUNDERSON_K2 * x);
    return REFL_FLOOR + ri * REFL_SPAN;
  }
  function internalToMeasured(ri) {
    const rRaw = (ri - REFL_FLOOR) * INV_REFL_SPAN;
    const r = rRaw <= 0 ? 0 : rRaw >= 1 ? 1 : rRaw;
    const x = SAUNDERSON_ONE_MINUS_K2 * r / (1 - SAUNDERSON_K2 * r);
    return SAUNDERSON_K1 + (1 - SAUNDERSON_K1) * x;
  }
  function srgbToSpectralStateOut(r255, g255, b255, out, offset) {
    const cr = r255 <= 0 ? 0 : r255 >= 255 ? 255 : r255;
    const cg = g255 <= 0 ? 0 : g255 >= 255 ? 255 : g255;
    const cb = b255 <= 0 ? 0 : b255 >= 255 ? 255 : b255;
    const lr = srgbToLinear(cr);
    const lg = srgbToLinear(cg);
    const lb = srgbToLinear(cb);
    const rInt = cr + 0.5 | 0;
    const gInt = cg + 0.5 | 0;
    const bInt = cb + 0.5 | 0;
    const key = rInt << 16 | gInt << 8 | bInt;
    const slot = (rInt * 73 ^ gInt * 151 ^ bInt * 233) & ENC_CACHE_MASK;
    if (_encCacheKeys[slot] === key) {
      const base2 = slot * SPECTRAL_STATE_SIZE;
      for (let i = 0; i < 9; i++) out[offset + i] = _encCacheVals[base2 + i];
      out[offset + 9] = lr - _encCacheVals[base2 + 9];
      out[offset + 10] = lg - _encCacheVals[base2 + 10];
      out[offset + 11] = lb - _encCacheVals[base2 + 11];
      return;
    }
    const qr = SRGB_TO_LINEAR_LUT[rInt];
    const qg = SRGB_TO_LINEAR_LUT[gInt];
    const qb = SRGB_TO_LINEAR_LUT[bInt];
    const rr = measuredToInternal(qr);
    const gg = measuredToInternal(qg);
    const bb = measuredToInternal(qb);
    const lum = 0.2126 * qr + 0.7152 * qg + 0.0722 * qb;
    const minQ = qr < qg ? qr < qb ? qr : qb : qg < qb ? qg : qb;
    const maxQ = qr > qg ? qr > qb ? qr : qb : qg > qb ? qg : qb;
    const S = SCATTER_BASE + SCATTER_LUM * Math.sqrt(lum <= 0 ? 0 : lum >= 1 ? 1 : lum) + SCATTER_MAX * Math.cbrt(maxQ <= 0 ? 0 : maxQ >= 1 ? 1 : maxQ) + SCATTER_WHITE * Math.sqrt(minQ <= 0 ? 0 : minQ >= 1 ? 1 : minQ);
    let w;
    let c;
    let p;
    let secBasis;
    let priBasis;
    if (rr <= gg && rr <= bb) {
      w = rr;
      if (gg <= bb) {
        c = gg - rr;
        p = bb - gg;
        secBasis = B_C;
        priBasis = B_B;
      } else {
        c = bb - rr;
        p = gg - bb;
        secBasis = B_C;
        priBasis = B_G;
      }
    } else if (gg <= rr && gg <= bb) {
      w = gg;
      if (rr <= bb) {
        c = rr - gg;
        p = bb - rr;
        secBasis = B_M;
        priBasis = B_B;
      } else {
        c = bb - gg;
        p = rr - bb;
        secBasis = B_M;
        priBasis = B_R;
      }
    } else {
      w = bb;
      if (rr <= gg) {
        c = rr - bb;
        p = gg - rr;
        secBasis = B_Y;
        priBasis = B_G;
      } else {
        c = gg - bb;
        p = rr - gg;
        secBasis = B_Y;
        priBasis = B_R;
      }
    }
    const base = slot * SPECTRAL_STATE_SIZE;
    let br = 0;
    let bg = 0;
    let bbAcc = 0;
    for (let i = 0; i < 8; i++) {
      const sp = w + c * secBasis[i] + p * priBasis[i];
      const rc = sp < REFL_CLAMP_MIN ? REFL_CLAMP_MIN : sp > REFL_CLAMP_MAX ? REFL_CLAMP_MAX : sp;
      const rm = internalToMeasured(rc);
      br += rm * W_R[i];
      bg += rm * W_G[i];
      bbAcc += rm * W_B[i];
      const oneMinusR = 1 - rc;
      const ks = oneMinusR * oneMinusR / (2 * rc);
      const u = S * Math.cbrt(ks);
      out[offset + i] = u;
      _encCacheVals[base + i] = u;
    }
    out[offset + 8] = S;
    out[offset + 9] = lr - br;
    out[offset + 10] = lg - bg;
    out[offset + 11] = lb - bbAcc;
    _encCacheKeys[slot] = key;
    _encCacheVals[base + 8] = S;
    _encCacheVals[base + 9] = br;
    _encCacheVals[base + 10] = bg;
    _encCacheVals[base + 11] = bbAcc;
  }
  function spectralStateToSrgbOut(state, offset, out) {
    const s = state[offset + 8];
    const invS = 1 / (s > 1e-6 ? s : 1e-6);
    let mr = 0;
    let mg = 0;
    let mb = 0;
    for (let i = 0; i < 8; i++) {
      const u = state[offset + i] * invS;
      const ks = u > 0 ? u * u * u : 0;
      const rm = internalToMeasured(1 / (1 + ks + Math.sqrt(ks * ks + 2 * ks)));
      mr += rm * W_R[i];
      mg += rm * W_G[i];
      mb += rm * W_B[i];
    }
    out.r = linearToSrgb255(mr + state[offset + 9]);
    out.g = linearToSrgb255(mg + state[offset + 10]);
    out.b = linearToSrgb255(mb + state[offset + 11]);
    return out;
  }
  function pigmentMixRgbOut(r1, g1, b1, r2, g2, b2, weight2, pigmentStrength, out) {
    const t = weight2 <= 0 ? 0 : weight2 >= 1 ? 1 : weight2;
    if (t <= 1e-4) {
      out.r = clamp255(r1);
      out.g = clamp255(g1);
      out.b = clamp255(b1);
      return out;
    }
    if (t >= 0.9999) {
      out.r = clamp255(r2);
      out.g = clamp255(g2);
      out.b = clamp255(b2);
      return out;
    }
    const strength = pigmentStrength <= 0 ? 0 : pigmentStrength >= 1 ? 1 : pigmentStrength;
    const dr = r2 - r1;
    const dg = g2 - g1;
    const db = b2 - b1;
    const linR = r1 + dr * t;
    const linG = g1 + dg * t;
    const linB = b1 + db * t;
    if (strength <= 5e-3 || dr * dr + dg * dg + db * db < 1) {
      out.r = clamp255(linR);
      out.g = clamp255(linG);
      out.b = clamp255(linB);
      return out;
    }
    srgbToSpectralStateOut(r1, g1, b1, _z1, 0);
    srgbToSpectralStateOut(r2, g2, b2, _z2, 0);
    const invT = 1 - t;
    for (let i = 0; i < SPECTRAL_STATE_SIZE; i++) {
      _zMix[i] = invT * _z1[i] + t * _z2[i];
    }
    spectralStateToSrgbOut(_zMix, 0, out);
    const effStrength = strength;
    if (effStrength >= 0.995) {
      return out;
    }
    out.r = clamp255(linR + (out.r - linR) * effStrength);
    out.g = clamp255(linG + (out.g - linG) * effStrength);
    out.b = clamp255(linB + (out.b - linB) * effStrength);
    return out;
  }
  var SPECTRAL_STATE_SIZE, INV_255, SAUNDERSON_K1, SAUNDERSON_INV_ONE_MINUS_K1, SAUNDERSON_K2, SAUNDERSON_ONE_MINUS_K2, REFL_FLOOR, REFL_SPAN, INV_REFL_SPAN, REFL_CLAMP_MIN, REFL_CLAMP_MAX, SCATTER_BASE, SCATTER_LUM, SCATTER_MAX, SCATTER_WHITE, W_R, W_G, W_B, B_R, B_G, B_B, B_C, B_M, B_Y, SRGB_TO_LINEAR_LUT, LIN_TO_SRGB_SIZE, LIN_TO_SRGB_LUT, ENC_CACHE_SIZE, ENC_CACHE_MASK, _encCacheKeys, _encCacheVals, _z1, _z2, _zMix;
  var init_pm = __esm({
    "../../Users/maria/AppData/Local/Temp/claude/s/655600544539/scratchpad/tools/pm.ts"() {
      SPECTRAL_STATE_SIZE = 12;
      INV_255 = 1 / 255;
      SAUNDERSON_K1 = 52e-4;
      SAUNDERSON_INV_ONE_MINUS_K1 = 1 / (1 - SAUNDERSON_K1);
      SAUNDERSON_K2 = 0.38;
      SAUNDERSON_ONE_MINUS_K2 = 1 - SAUNDERSON_K2;
      REFL_FLOOR = 4e-4;
      REFL_SPAN = 0.999 - REFL_FLOOR;
      INV_REFL_SPAN = 1 / REFL_SPAN;
      REFL_CLAMP_MIN = REFL_FLOOR;
      REFL_CLAMP_MAX = 0.9995;
      SCATTER_BASE = 0.12;
      SCATTER_LUM = 0.12;
      SCATTER_MAX = 0.66;
      SCATTER_WHITE = 0.18;
      W_R = new Float32Array([0, 0, 0, 0, 0, 0.34, 0.48, 0.18]);
      W_G = new Float32Array([0, 0, 0.06, 0.56, 0.38, 0, 0, 0]);
      W_B = new Float32Array([0.26, 0.66, 0.08, 0, 0, 0, 0, 0]);
      B_R = new Float32Array([0.24, 0.014, 1e-3, 1e-3, 0.13, 0.96, 1, 1]);
      B_G = new Float32Array([1e-3, 1e-3, 0.08, 0.995, 1, 0.65, 0.015, 1e-3]);
      B_B = new Float32Array([1, 1, 0.96, 0.52, 0.028, 1e-3, 1e-3, 0.06]);
      B_C = new Float32Array([0.85, 0.995, 1, 0.995, 0.62, 2e-3, 1e-3, 1e-3]);
      B_M = new Float32Array([1, 0.995, 0.08, 1e-3, 3e-3, 0.85, 1, 1]);
      B_Y = new Float32Array([4e-3, 4e-3, 0.02, 0.98, 1, 1, 1, 1]);
      SRGB_TO_LINEAR_LUT = new Float32Array(256);
      for (let i = 0; i < 256; i++) {
        const v = i / 255;
        SRGB_TO_LINEAR_LUT[i] = v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
      }
      LIN_TO_SRGB_SIZE = 4096;
      LIN_TO_SRGB_LUT = new Float32Array(LIN_TO_SRGB_SIZE + 1);
      for (let i = 0; i <= LIN_TO_SRGB_SIZE; i++) {
        const v = i / LIN_TO_SRGB_SIZE;
        const s = v <= 31308e-7 ? 12.92 * v : 1.055 * Math.pow(v, 1 / 2.4) - 0.055;
        LIN_TO_SRGB_LUT[i] = s <= 0 ? 0 : s >= 1 ? 255 : s * 255;
      }
      ENC_CACHE_SIZE = 256;
      ENC_CACHE_MASK = ENC_CACHE_SIZE - 1;
      _encCacheKeys = new Int32Array(ENC_CACHE_SIZE).fill(-1);
      _encCacheVals = new Float32Array(ENC_CACHE_SIZE * SPECTRAL_STATE_SIZE);
      _z1 = new Float32Array(SPECTRAL_STATE_SIZE);
      _z2 = new Float32Array(SPECTRAL_STATE_SIZE);
      _zMix = new Float32Array(SPECTRAL_STATE_SIZE);
    }
  });

  var require_mix_src = __commonJS({
    "../../Users/maria/AppData/Local/Temp/claude/s/655600544539/scratchpad/tools/mix.src.ts"() {
      init_pm();
      var W = 520;
      var H = 320;
      var R = 30;
      var BLUE = [18, 56, 200];
      var YELLOW = [255, 212, 0];
      var tmp = { r: 0, g: 0, b: 0 };
      var bristles = Array.from({ length: 64 }, (_, i) => 0.45 + 0.55 * Math.abs(Math.sin(i * 12.9898) * 43758.5453 % 1));
      var bristleAt = (v) => {
        const p = (v + 1) / 2 * 62;
        const i = Math.max(0, Math.min(62, Math.floor(p)));
        return bristles[i] + (bristles[i + 1] - bristles[i]) * (p - i);
      };
      function mix(mode, a, ai, b, t, out) {
        if (mode === "pigment") {
          pigmentMixRgbOut(a[ai], a[ai + 1], a[ai + 2], b[0], b[1], b[2], t, 1, tmp);
          out[0] = tmp.r;
          out[1] = tmp.g;
          out[2] = tmp.b;
        } else {
          for (let k = 0; k < 3; k++) out[k] = a[ai + k] + (b[k] - a[ai + k]) * t;
        }
      }
      function dab(s, x, y, dx, dy, load, strength, pickup) {
        const x0 = Math.max(0, Math.floor(x - R)), x1 = Math.min(W - 1, Math.ceil(x + R));
        const y0 = Math.max(0, Math.floor(y - R)), y1 = Math.min(H - 1, Math.ceil(y + R));
        const sum = [0, 0, 0];
        let n = 0;
        const out = [0, 0, 0];
        for (let py = y0; py <= y1; py++) for (let px = x0; px <= x1; px++) {
          const ox = (px - x) / R, oy = (py - y) / R, d = ox * ox + oy * oy;
          if (d >= 1) continue;
          const i = (py * W + px) * 3;
          sum[0] += s.px[i];
          sum[1] += s.px[i + 1];
          sum[2] += s.px[i + 2];
          n++;
          const edge = Math.min(1, (1 - Math.sqrt(d)) * 4);
          mix(s.mode, s.px, i, load, strength * edge * bristleAt(oy * dx - ox * dy), out);
          s.px[i] = out[0];
          s.px[i + 1] = out[1];
          s.px[i + 2] = out[2];
        }
        if (n && pickup) {
          mix(s.mode, load, 0, sum.map((v) => v / n), pickup, out);
          load[0] = out[0];
          load[1] = out[1];
          load[2] = out[2];
        }
      }
      function colorUnder(s, x, y) {
        const i = (Math.max(0, Math.min(H - 1, y | 0)) * W + Math.max(0, Math.min(W - 1, x | 0))) * 3;
        return [s.px[i], s.px[i + 1], s.px[i + 2]];
      }
      function show(s) {
        const d = s.img.data;
        for (let i = 0, j = 0; i < s.px.length; i += 3, j += 4) {
          d[j] = s.px[i];
          d[j + 1] = s.px[i + 1];
          d[j + 2] = s.px[i + 2];
          d[j + 3] = 255;
        }
        s.ctx.putImageData(s.img, 0, 0);
      }
      function stroke(s, from, to, load, strength, pickup) {
        const dx = to[0] - from[0], dy = to[1] - from[1], len = Math.hypot(dx, dy), steps = Math.max(1, Math.ceil(len / 5));
        for (let i = 1; i <= steps; i++) dab(s, from[0] + dx * i / steps, from[1] + dy * i / steps, len ? dx / len : 1, len ? dy / len : 0, load, strength, pickup);
      }
      function start(s) {
        s.px.fill(255);
        const patch = (c, a, b) => {
          for (let i = 0; i < 6; i++) stroke(s, [a, 62 + i * 39], [b, 56 + i * 41], [...c], 0.5, 0);
        };
        patch(BLUE, 62, 236);
        patch(YELLOW, 458, 284);
        for (const y of [92, 158, 226]) {
          const load = [...BLUE];
          stroke(s, [190, y], [330, y + 8], load, 0.3, 0.05);
          stroke(s, [330, y + 8], [200, y + 26], load, 0.3, 0.05);
        }
        show(s);
      }
      var root = document.getElementById("mix");
      if (root) {
        const canvases = [...root.querySelectorAll(".mix-canvas")];
        const sheets = canvases.map((c) => {
          const ctx = c.getContext("2d");
          return { ctx, img: ctx.createImageData(W, H), px: new Float32Array(W * H * 3), mode: c.dataset.mode };
        });
        sheets.forEach(start);
        let paint = null;
        const push = (from, to, loads) => sheets.forEach((s, i) => {
          stroke(s, from, to, loads[i], paint ? 0.45 : 0.3, paint ? 0.02 : 0.05);
          show(s);
        });

        // Picking a color also paints one stroke with it, so you see right away what it does.
        const calm = matchMedia("(prefers-reduced-motion: reduce)");
        const rows = [262, 118, 190, 66];
        let row = 0;
        let frame = 0;
        const stopDemo = () => cancelAnimationFrame(frame);
        const demoStroke = () => {
          stopDemo();
          const y = rows[row++ % rows.length];
          const point = (t) => [44 + t * 432, y + Math.sin(t * Math.PI * 2) * 12];
          const loads = sheets.map((s) => paint ? [...paint] : colorUnder(s, 100, y));
          const began = performance.now();
          let done = 0;
          const step = (now) => {
            const t = calm.matches ? 1 : Math.min(1, Math.max(0, (now - began) / 550));
            while (done < t) {
              const next = Math.min(t, done + 0.05);
              push(point(done), point(next), loads);
              done = next;
            }
            if (t < 1) frame = requestAnimationFrame(step);
          };
          frame = requestAnimationFrame(step);
        };
        const tools = [...document.querySelectorAll(".mix-tool")];
        tools.forEach((b) => b.addEventListener("click", () => {
          const hex = b.dataset.paint;
          paint = hex ? [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) : null;
          tools.forEach((t) => {
            t.classList.toggle("is-on", t === b);
            t.setAttribute("aria-pressed", String(t === b));
          });
          demoStroke();
        }));
        document.getElementById("mix-reset")?.addEventListener("click", () => {
          stopDemo();
          row = 0;
          sheets.forEach(start);
        });
        canvases.forEach((c) => {
          let last = null;
          let loads = [];
          const at = (e) => {
            const r = c.getBoundingClientRect();
            return [(e.clientX - r.left) / r.width * W, (e.clientY - r.top) / r.height * H];
          };
          c.addEventListener("pointerdown", (e) => {
            stopDemo();
            c.setPointerCapture(e.pointerId);
            last = at(e);
            loads = sheets.map((s) => paint ? [...paint] : colorUnder(s, last[0], last[1]));
            if (paint) push(last, last, loads);
          });
          c.addEventListener("pointermove", (e) => {
            if (!last) return;
            const p = at(e);
            if (Math.hypot(p[0] - last[0], p[1] - last[1]) < 2) return;
            push(last, p, loads);
            last = p;
          });
          const end = () => {
            last = null;
          };
          c.addEventListener("pointerup", end);
          c.addEventListener("pointercancel", end);
        });
      }
    }
  });
  require_mix_src();
})();
