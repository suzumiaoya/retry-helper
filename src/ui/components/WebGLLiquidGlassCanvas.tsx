import React, { useEffect, useRef } from 'react';
import { useAppStore } from '@/store/useAppStore';
import type { WallpaperMode } from '@/core/types';

export const MAX_LENSES = 8;

export interface GlassLensOptions {
  /** Corner radius in CSS px, or 'pill' to automatically track half height */
  radius: number | 'pill';
  /** Curved optical bezel width in CSS px */
  bezel: number;
  /** Snell refraction multiplier (default 1.0) */
  refractionStrength?: number;
  /** Cauchy RGB chromatic dispersion multiplier (default 1.0) */
  dispersion?: number;
  /** Surface variant hint ('island' | 'sidebar') */
  variant?: 'island' | 'sidebar';
}

export interface GlassLensInteractionUpdate {
  hover?: number;
  press?: number;
  tx?: number;
  ty?: number;
  scaleX?: number;
  scaleY?: number;
  rippleX?: number;
  rippleY?: number;
  triggerRipple?: boolean;
}

interface RegisteredLens {
  id: string;
  el: HTMLElement;
  options: GlassLensOptions;
  /** Cached un-transformed layout center & half extents in CSS px */
  cx: number;
  cy: number;
  halfW: number;
  halfH: number;
  valid: boolean;
  /** Live spring interaction state (zero reflow updates) */
  hover: number;
  press: number;
  tx: number;
  ty: number;
  scaleX: number;
  scaleY: number;
}

interface WebGLDebugTelemetry {
  active: boolean;
  isWebGL2: boolean;
  programValid: boolean;
  glError: number;
  activeLensCount: number;
  drawCalls: number;
  lastFrameMs: number;
  wallpaperMode: WallpaperMode;
  theme: 'light' | 'dark';
}

declare global {
  interface Window {
    __WEBGL_LIQUID_GLASS__?: WebGLDebugTelemetry;
  }
}

// ============================================================================
// Imperative Zero-Rerender Lens Registry (shared with <LiquidGlassSurface>)
// ============================================================================

const lensRegistry = new Map<string, RegisteredLens>();
let onRegistryWake: (() => void) | null = null;
let geometryDirty = true;

const pointerState = {
  mx: -9999,
  my: -9999,
  rippleX: -9999,
  rippleY: -9999,
  rippleStartMs: 0,
  rippleActive: false,
};

function wakeRenderer(): void {
  onRegistryWake?.();
}

export function registerGlassLens(
  id: string,
  el: HTMLElement,
  options: GlassLensOptions,
): void {
  const existing = lensRegistry.get(id);
  if (existing) {
    existing.el = el;
    existing.options = options;
  } else {
    lensRegistry.set(id, {
      id,
      el,
      options,
      cx: 0,
      cy: 0,
      halfW: 0,
      halfH: 0,
      valid: false,
      hover: 0,
      press: 0,
      tx: 0,
      ty: 0,
      scaleX: 1,
      scaleY: 1,
    });
  }
  geometryDirty = true;
  wakeRenderer();
}

export function unregisterGlassLens(id: string): void {
  if (lensRegistry.delete(id)) {
    geometryDirty = true;
    wakeRenderer();
  }
}

export function notifyGlassDirty(): void {
  geometryDirty = true;
  wakeRenderer();
}

export function updateGlassLensInteraction(
  id: string,
  update: GlassLensInteractionUpdate,
): void {
  const lens = lensRegistry.get(id);
  if (!lens) return;
  if (update.hover !== undefined) lens.hover = update.hover;
  if (update.press !== undefined) lens.press = update.press;
  if (update.tx !== undefined) lens.tx = update.tx;
  if (update.ty !== undefined) lens.ty = update.ty;
  if (update.scaleX !== undefined) lens.scaleX = update.scaleX;
  if (update.scaleY !== undefined) lens.scaleY = update.scaleY;
  if (update.triggerRipple) {
    pointerState.rippleX =
      update.rippleX !== undefined ? update.rippleX : pointerState.mx;
    pointerState.rippleY =
      update.rippleY !== undefined ? update.rippleY : pointerState.my;
    pointerState.rippleStartMs = performance.now();
    pointerState.rippleActive = true;
  }
  wakeRenderer();
}

function measureAllLenses(): void {
  for (const lens of lensRegistry.values()) {
    const el = lens.el;
    if (!el.isConnected) {
      lens.valid = false;
      continue;
    }
    const rect = el.getBoundingClientRect();
    if (rect.width < 4 || rect.height < 4) {
      lens.valid = false;
      continue;
    }
    // Remove current spring transform delta so we store pure layout rect;
    // spring offsets are re-applied cleanly per frame with zero forced reflow!
    const sx = Math.max(0.5, lens.scaleX || 1);
    const sy = Math.max(0.5, lens.scaleY || 1);
    const baseW = rect.width / sx;
    const baseH = rect.height / sy;
    lens.cx = rect.left + rect.width * 0.5 - lens.tx;
    lens.cy = rect.top + rect.height * 0.5 - lens.ty;
    lens.halfW = baseW * 0.5;
    lens.halfH = baseH * 0.5;
    lens.valid = true;
  }
  geometryDirty = false;
}

// ============================================================================
// WebGL2 GLSL ES 3.00 Shaders (Snell's Law + Cauchy RGB Dispersion + Fresnel)
// ============================================================================

const VERTEX_SHADER_SRC = `#version 300 es
precision highp float;

const vec2 POS[3] = vec2[3](
  vec2(-1.0, -1.0),
  vec2( 3.0, -1.0),
  vec2(-1.0,  3.0)
);

void main() {
  gl_Position = vec4(POS[gl_VertexID], 0.0, 1.0);
}
`;

const FRAGMENT_SHADER_SRC = `#version 300 es
precision highp float;

#define MAX_LENSES 8

uniform sampler2D uWallpaper;
uniform vec2 uResolution;
uniform vec2 uFramebufferSize;
uniform float uIsDark;
uniform float uWallpaperMode;
uniform int uLensCount;
uniform vec4 uRects[MAX_LENSES];    // cx, cy, halfW, halfH (CSS px)
uniform vec4 uParams[MAX_LENSES];   // radius, bezel, hover, press
uniform vec4 uOptical[MAX_LENSES];  // refractionStrength, dispersion, isSidebar, 0.0
uniform vec4 uMouse;                // mx, my, rippleX, rippleY (CSS px)
uniform float uRippleTime;          // seconds since click ripple (0 = inactive)

out vec4 outColor;

vec2 cssToUv(vec2 q) {
  return clamp(
    vec2(q.x / uResolution.x, 1.0 - q.y / uResolution.y),
    vec2(0.001),
    vec2(0.999)
  );
}

// Exact Inigo Quilez Rounded-Box Signed Distance Field (negative inside)
float sdRoundedBox(vec2 p, vec2 b, float r) {
  vec2 q = abs(p) - b + vec2(r);
  return min(max(q.x, q.y), 0.0) + length(max(q, 0.0)) - r;
}

// Exact analytical outward unit normal of rounded-box SDF (zero finite-difference noise)
vec2 sdRoundedBoxNormal(vec2 p, vec2 b, float r) {
  vec2 q = abs(p) - b + vec2(r);
  vec2 s = vec2(p.x >= 0.0 ? 1.0 : -1.0, p.y >= 0.0 ? 1.0 : -1.0);
  vec2 m = max(q, 0.0);
  float lm = length(m);
  if (lm > 0.0001) {
    return (m / lm) * s;
  }
  return (q.x > q.y) ? vec2(s.x, 0.0) : vec2(0.0, s.y);
}

// Fast GPU optical sampler (1-tap crisp, 5-tap micro-softened water, 9-tap frosted sidebar)
vec3 sampleBg(vec2 cssPos, float blurPx) {
  if (blurPx <= 0.25) {
    return texture(uWallpaper, cssToUv(cssPos)).rgb;
  }
  vec2 px = vec2(blurPx) / uResolution;
  vec2 uv = cssToUv(cssPos);

  if (blurPx < 3.0) {
    vec3 c = texture(uWallpaper, uv).rgb * 0.40;
    c += texture(uWallpaper, clamp(uv + vec2( px.x,  px.y) * 0.72, 0.001, 0.999)).rgb * 0.15;
    c += texture(uWallpaper, clamp(uv + vec2(-px.x,  px.y) * 0.72, 0.001, 0.999)).rgb * 0.15;
    c += texture(uWallpaper, clamp(uv + vec2( px.x, -px.y) * 0.72, 0.001, 0.999)).rgb * 0.15;
    c += texture(uWallpaper, clamp(uv + vec2(-px.x, -px.y) * 0.72, 0.001, 0.999)).rgb * 0.15;
    return c;
  }

  // 9-tap rotated Poisson optical frost for sidebar legibility
  vec3 c = texture(uWallpaper, uv).rgb * 0.24;
  c += texture(uWallpaper, clamp(uv + vec2( 0.92,  0.38) * px, 0.001, 0.999)).rgb * 0.095;
  c += texture(uWallpaper, clamp(uv + vec2(-0.92, -0.38) * px, 0.001, 0.999)).rgb * 0.095;
  c += texture(uWallpaper, clamp(uv + vec2(-0.38,  0.92) * px, 0.001, 0.999)).rgb * 0.095;
  c += texture(uWallpaper, clamp(uv + vec2( 0.38, -0.92) * px, 0.001, 0.999)).rgb * 0.095;
  c += texture(uWallpaper, clamp(uv + vec2( 0.48, -0.32) * px, 0.001, 0.999)).rgb * 0.095;
  c += texture(uWallpaper, clamp(uv + vec2(-0.48,  0.32) * px, 0.001, 0.999)).rgb * 0.095;
  c += texture(uWallpaper, clamp(uv + vec2( 0.32,  0.48) * px, 0.001, 0.999)).rgb * 0.095;
  c += texture(uWallpaper, clamp(uv + vec2(-0.32, -0.48) * px, 0.001, 0.999)).rgb * 0.095;
  return c;
}

void main() {
  vec2 normUv = gl_FragCoord.xy / max(uFramebufferSize, vec2(1.0));
  vec2 p = vec2(normUv.x * uResolution.x, (1.0 - normUv.y) * uResolution.y);

  // Crisp background wallpaper outside all glass lenses
  vec3 color = texture(uWallpaper, cssToUv(p)).rgb;

  // Evaluate registered floating glass surfaces (single-pass GPU shader)
  for (int i = 0; i < MAX_LENSES; i++) {
    if (i >= uLensCount) break;

    vec2 center = uRects[i].xy;
    vec2 halfSize = uRects[i].zw;

    // Fast AABB reject (+2px anti-aliasing margin)
    vec2 local = p - center;
    if (abs(local.x) > halfSize.x + 2.0 || abs(local.y) > halfSize.y + 2.0) {
      continue;
    }

    float r = min(uParams[i].x, min(halfSize.x, halfSize.y));
    float d = sdRoundedBox(local, halfSize, r);
    if (d > 1.25) {
      continue;
    }

    float cov = 1.0 - smoothstep(-0.65, 0.65, d);
    float distIn = max(0.0, -d);
    float bezel = min(max(uParams[i].y, 8.0), min(halfSize.x, halfSize.y));
    float hover = clamp(uParams[i].z, 0.0, 1.0);
    float press = clamp(uParams[i].w, 0.0, 1.0);

    float refractMult = uOptical[i].x;
    float dispMult = uOptical[i].y;
    float isSidebar = uOptical[i].z;

    // Normalized bezel coordinate: 0 at outer glass rim -> 1 at flat optical interior
    float u = clamp(distIn / bezel, 0.0, 1.0);
    float inv = 1.0 - u;

    // Exact outward SDF normal
    vec2 n2d = sdRoundedBoxNormal(local, halfSize, r);

    // Apple WWDC25 convex squircle bezel slope profile (C2 smooth, zero interior distortion)
    float edgeCurve = inv * inv * (0.48 + 0.52 * sqrt(max(0.0, 1.0 - u * u)));

    // 3D Snell's Law refraction through crown optical glass (IOR = 1.52)
    vec3 N = normalize(vec3(n2d * edgeCurve * 1.12, 1.0));
    vec3 refracted = refract(vec3(0.0, 0.0, -1.0), N, 1.0 / 1.52);

    float thickness =
      mix(38.0, 26.0, isSidebar) *
      refractMult *
      (1.0 + 0.14 * hover + 0.18 * press);

    // Subtle interior convex lens magnification + strong Snell bezel refraction
    vec2 domeMagnify = -(local / max(halfSize, vec2(1.0))) * (2.2 + 1.4 * hover) * (1.0 - isSidebar * 0.65);
    vec2 refractPx = refracted.xy * thickness + domeMagnify;

    // Interactive click/press radial liquid ripple displacement
    if (uRippleTime > 0.0001 && uRippleTime < 1.15) {
      vec2 toRipple = p - uMouse.zw;
      float rDist = length(toRipple);
      float wavePos = uRippleTime * 290.0;
      float env = exp(-pow((rDist - wavePos) / 34.0, 2.0)) * exp(-uRippleTime * 3.3);
      float wave = sin((rDist - wavePos) * 0.17) * env * 10.5;
      vec2 rDir = (rDist > 0.5) ? (toRipple / rDist) : vec2(0.0);
      refractPx += rDir * wave;
    }

    // Real GPU Cauchy RGB Chromatic Dispersion concentrated along curved 2-4px bezel
    float dispMask = smoothstep(0.86, 0.0, u) * dispMult;
    vec2 dispShift = refracted.xy * thickness * 0.24 * dispMask;
    float blurPx = mix(1.4, 5.2, isSidebar);

    vec3 glass;
    if (dispMask > 0.01) {
      glass.r = sampleBg(p + refractPx - dispShift, blurPx).r;
      glass.g = sampleBg(p + refractPx,             blurPx).g;
      glass.b = sampleBg(p + refractPx + dispShift, blurPx).b;
    } else {
      glass = sampleBg(p + refractPx, blurPx);
    }

    // Optical glass saturation & clarity lift
    float luma = dot(glass, vec3(0.2126, 0.7152, 0.0722));
    glass = mix(vec3(luma), glass, mix(1.20, 1.28, uIsDark));

    // Mode-aware crystal tint (preserves crisp SF ink contrast on clean, tahoe & custom wallpapers)
    float cleanBoost = (uWallpaperMode < 0.5) ? 0.08 : 0.0;
    vec3 crystalTint = mix(vec3(1.0, 1.0, 1.0), vec3(0.06, 0.10, 0.18), uIsDark);
    float tintAlpha = mix(
      mix(0.16, 0.34, isSidebar) + cleanBoost,
      mix(0.24, 0.42, isSidebar) + cleanBoost * 0.6,
      uIsDark
    );
    glass = mix(glass, crystalTint, tintAlpha);

    // Subtle internal optical thickness meniscus (luminous top arc + grounded lower weight)
    float meniscusBand = smoothstep(bezel * 0.9, 0.0, distIn);
    float topArc = smoothstep(0.0, 1.0, -n2d.y);
    float botArc = smoothstep(0.0, 1.0,  n2d.y);
    glass += vec3(1.0) * topArc * meniscusBand * mix(0.20, 0.11, uIsDark);
    glass -= vec3(0.06, 0.10, 0.16) * botArc * meniscusBand * mix(0.18, 0.34, uIsDark);

    // Crisp Anisotropic 135deg / 315deg Fresnel Specular Rim Highlight
    float fresnel = pow(1.0 - clamp(N.z, 0.0, 1.0), 2.1);
    float rimBand = smoothstep(2.8, 0.0, distIn);
    vec2 lightDir = normalize(vec2(-0.7071, -0.7071));
    float anisoPrimary = pow(max(0.0, dot(n2d, lightDir)), 2.2);
    float anisoBounce  = pow(max(0.0, dot(n2d, -lightDir)), 2.6) * 0.68;

    vec3 rimSpecColor = mix(vec3(1.0, 1.0, 1.0), vec3(0.76, 0.93, 1.0), uIsDark * 0.45);
    float rimIntensity = (0.22 + 0.72 * anisoPrimary + 0.50 * anisoBounce + 0.25 * fresnel) * rimBand;
    glass += rimSpecColor * rimIntensity * mix(0.82, 0.70, uIsDark);

    // Prismatic edge micro-gleam along outermost 3px bevel
    float prismBand = smoothstep(3.2, 0.0, distIn) * dispMult;
    vec3 prismTint = vec3(
      smoothstep(-0.2, 0.9, dot(n2d, vec2(-0.8, -0.6))),
      0.35,
      smoothstep(-0.2, 0.9, dot(n2d, vec2(0.8, 0.6)))
    );
    glass += prismTint * prismBand * mix(0.06, 0.11, uIsDark);

    // Live pointer-following specular caustic glint
    if (hover > 0.005) {
      vec2 toPtr = uMouse.xy - p;
      float ptrDist = length(toPtr);
      float causticPool = exp(-(ptrDist * ptrDist) / (118.0 * 118.0)) * hover;
      vec2 ptrDir = (ptrDist > 1.0) ? (toPtr / ptrDist) : vec2(0.0);
      float ptrRim = pow(max(0.0, dot(n2d, ptrDir)), 3.0) * rimBand * hover;
      vec3 causticColor = mix(vec3(1.0, 1.0, 1.0), vec3(0.72, 0.92, 1.0), uIsDark * 0.55);
      glass += causticColor * (causticPool * mix(0.18, 0.14, uIsDark) + ptrRim * 0.42);
    }

    color = mix(color, clamp(glass, 0.0, 1.0), cov);
  }

  outColor = vec4(color, 1.0);
}
`;

// ============================================================================
// Procedural & Custom Wallpaper 2D Renderer (uploads to GPU ONLY on change)
// ============================================================================

function drawCleanWallpaper(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  isDark: boolean,
): void {
  if (!isDark) {
    // Refined Apple macOS studio canvas: calm #F2F2F7 with delicate architectural studio light
    const base = ctx.createLinearGradient(0, 0, w, h);
    base.addColorStop(0, '#eef1f7');
    base.addColorStop(0.45, '#f2f2f7');
    base.addColorStop(1, '#e9edf5');
    ctx.fillStyle = base;
    ctx.fillRect(0, 0, w, h);

    // Soft top-left & top-right architectural studio light domes (catch subtle Snell refraction)
    const dome1 = ctx.createRadialGradient(
      w * 0.18,
      h * 0.04,
      10,
      w * 0.18,
      h * 0.04,
      w * 0.42,
    );
    dome1.addColorStop(0, 'rgba(255, 255, 255, 0.92)');
    dome1.addColorStop(0.55, 'rgba(220, 234, 252, 0.36)');
    dome1.addColorStop(1, 'rgba(242, 242, 247, 0)');
    ctx.fillStyle = dome1;
    ctx.fillRect(0, 0, w, h);

    const dome2 = ctx.createRadialGradient(
      w * 0.82,
      h * 0.06,
      10,
      w * 0.82,
      h * 0.06,
      w * 0.38,
    );
    dome2.addColorStop(0, 'rgba(210, 228, 250, 0.48)');
    dome2.addColorStop(0.6, 'rgba(232, 238, 248, 0.20)');
    dome2.addColorStop(1, 'rgba(242, 242, 247, 0)');
    ctx.fillStyle = dome2;
    ctx.fillRect(0, 0, w, h);

    // Subtle crisp architectural contour arcs near top header & left sidebar margin
    ctx.save();
    ctx.strokeStyle = 'rgba(130, 165, 212, 0.22)';
    ctx.lineWidth = Math.max(1.2, w / 1100);
    ctx.beginPath();
    ctx.moveTo(0, h * 0.055);
    ctx.bezierCurveTo(
      w * 0.28,
      h * 0.015,
      w * 0.62,
      h * 0.095,
      w,
      h * 0.04,
    );
    ctx.stroke();

    ctx.strokeStyle = 'rgba(255, 255, 255, 0.72)';
    ctx.beginPath();
    ctx.moveTo(0, h * 0.058);
    ctx.bezierCurveTo(
      w * 0.28,
      h * 0.018,
      w * 0.62,
      h * 0.098,
      w,
      h * 0.043,
    );
    ctx.stroke();

    // Subtle left studio light ribbon behind sidebar
    const sideGlow = ctx.createLinearGradient(0, 0, w * 0.22, h);
    sideGlow.addColorStop(0, 'rgba(255, 255, 255, 0.55)');
    sideGlow.addColorStop(0.5, 'rgba(208, 226, 248, 0.28)');
    sideGlow.addColorStop(1, 'rgba(230, 238, 248, 0.42)');
    ctx.fillStyle = sideGlow;
    ctx.fillRect(0, 0, w * 0.24, h);
    ctx.restore();
    return;
  }

  // Dark Clean Mode: deep Apple Obsidian (#0A0A0C) + subtle cool architectural top aura
  const base = ctx.createLinearGradient(0, 0, w, h);
  base.addColorStop(0, '#090b12');
  base.addColorStop(0.5, '#0a0a0c');
  base.addColorStop(1, '#080a10');
  ctx.fillStyle = base;
  ctx.fillRect(0, 0, w, h);

  const aura1 = ctx.createRadialGradient(
    w * 0.22,
    h * 0.03,
    10,
    w * 0.22,
    h * 0.03,
    w * 0.42,
  );
  aura1.addColorStop(0, 'rgba(34, 78, 146, 0.34)');
  aura1.addColorStop(0.55, 'rgba(18, 38, 74, 0.14)');
  aura1.addColorStop(1, 'rgba(10, 10, 12, 0)');
  ctx.fillStyle = aura1;
  ctx.fillRect(0, 0, w, h);

  const aura2 = ctx.createRadialGradient(
    w * 0.80,
    h * 0.05,
    10,
    w * 0.80,
    h * 0.05,
    w * 0.36,
  );
  aura2.addColorStop(0, 'rgba(26, 98, 152, 0.26)');
  aura2.addColorStop(0.6, 'rgba(14, 34, 62, 0.10)');
  aura2.addColorStop(1, 'rgba(10, 10, 12, 0)');
  ctx.fillStyle = aura2;
  ctx.fillRect(0, 0, w, h);

  // Subtle metallic contour arc catching dark obsidian Fresnel rim
  ctx.save();
  ctx.strokeStyle = 'rgba(120, 198, 255, 0.18)';
  ctx.lineWidth = Math.max(1.2, w / 1100);
  ctx.beginPath();
  ctx.moveTo(0, h * 0.055);
  ctx.bezierCurveTo(w * 0.28, h * 0.015, w * 0.62, h * 0.095, w, h * 0.04);
  ctx.stroke();
  ctx.restore();
}

function drawTahoeWallpaper(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  isDark: boolean,
): void {
  const sx = w / 1600;
  const sy = h / 900;
  ctx.save();
  ctx.scale(sx, sy);

  if (!isDark) {
    // Luminous Apple macOS Tahoe Coastal Mountain-Wave Sculpture (Light)
    const sky = ctx.createLinearGradient(0, 0, 1600, 900);
    sky.addColorStop(0, '#d7e8fb');
    sky.addColorStop(0.48, '#f0f7ff');
    sky.addColorStop(1, '#c8dff8');
    ctx.fillStyle = sky;
    ctx.fillRect(0, 0, 1600, 900);

    const makeGrad = (
      x0: number,
      y0: number,
      x1: number,
      y1: number,
      stops: Array<[number, string]>,
    ) => {
      const g = ctx.createLinearGradient(x0, y0, x1, y1);
      for (const [o, c] of stops) g.addColorStop(o, c);
      return g;
    };

    const r1 = makeGrad(0, 0, 1600, 320, [
      [0, '#5d9fe4'],
      [0.52, '#96c8f5'],
      [1, '#4c91dc'],
    ]);
    const r2 = makeGrad(0, 0, 1400, 800, [
      [0, '#4489d8'],
      [0.52, '#7bb8ed'],
      [1, '#c2def9'],
    ]);
    const r3 = makeGrad(0, 0, 1600, 900, [
      [0, '#f7fbff'],
      [0.58, '#d0e5fb'],
      [1, '#92c2f0'],
    ]);
    const r4 = makeGrad(0, 460, 420, 900, [
      [0, '#5a9de2'],
      [0.58, '#90c2f2'],
      [1, '#d3e7fc'],
    ]);

    // Upper sculptural ridge behind left/center/right floating islands
    ctx.globalAlpha = 0.86;
    ctx.fillStyle = r1;
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(445, 0);
    ctx.bezierCurveTo(320, 68, 190, 108, 0, 134);
    ctx.closePath();
    ctx.fill();

    ctx.globalAlpha = 0.96;
    ctx.fillStyle = r3;
    ctx.beginPath();
    ctx.moveTo(415, 0);
    ctx.lineTo(1125, 0);
    ctx.bezierCurveTo(960, 74, 770, 102, 545, 88);
    ctx.bezierCurveTo(395, 78, 290, 108, 180, 140);
    ctx.closePath();
    ctx.fill();

    ctx.globalAlpha = 0.84;
    ctx.fillStyle = r2;
    ctx.beginPath();
    ctx.moveTo(1040, 0);
    ctx.lineTo(1600, 0);
    ctx.lineTo(1600, 136);
    ctx.bezierCurveTo(1425, 86, 1270, 58, 1085, 108);
    ctx.bezierCurveTo(985, 134, 920, 68, 1040, 0);
    ctx.closePath();
    ctx.fill();

    // High-contrast sunlit wave crest sweeping right behind the 3 top glass pills (y ~ 20..68)
    ctx.globalAlpha = 0.52;
    ctx.fillStyle = r1;
    ctx.beginPath();
    ctx.moveTo(0, 48);
    ctx.bezierCurveTo(175, 10, 315, 76, 520, 36);
    ctx.bezierCurveTo(710, 2, 875, 72, 1085, 30);
    ctx.bezierCurveTo(1275, -4, 1435, 68, 1600, 24);
    ctx.lineTo(1600, 200);
    ctx.lineTo(0, 212);
    ctx.closePath();
    ctx.fill();

    ctx.globalAlpha = 0.92;
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    ctx.moveTo(0, 48);
    ctx.bezierCurveTo(175, 10, 315, 76, 520, 36);
    ctx.bezierCurveTo(710, 2, 875, 72, 1085, 30);
    ctx.bezierCurveTo(1275, -4, 1435, 68, 1600, 24);
    ctx.stroke();

    // Left coastal mountain tiers behind the floating sidebar
    ctx.globalAlpha = 0.72;
    ctx.fillStyle = r2;
    ctx.beginPath();
    ctx.moveTo(0, 214);
    ctx.bezierCurveTo(112, 158, 215, 176, 345, 268);
    ctx.lineTo(308, 470);
    ctx.lineTo(0, 400);
    ctx.closePath();
    ctx.fill();

    ctx.globalAlpha = 0.85;
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    ctx.moveTo(0, 214);
    ctx.bezierCurveTo(112, 158, 215, 176, 345, 268);
    ctx.stroke();

    ctx.globalAlpha = 0.96;
    ctx.fillStyle = r3;
    ctx.beginPath();
    ctx.moveTo(0, 386);
    ctx.bezierCurveTo(118, 316, 222, 352, 340, 448);
    ctx.lineTo(310, 676);
    ctx.lineTo(0, 592);
    ctx.closePath();
    ctx.fill();

    ctx.globalAlpha = 0.88;
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    ctx.moveTo(0, 386);
    ctx.bezierCurveTo(118, 316, 222, 352, 340, 448);
    ctx.stroke();

    ctx.globalAlpha = 0.78;
    ctx.fillStyle = r4;
    ctx.beginPath();
    ctx.moveTo(0, 554);
    ctx.bezierCurveTo(135, 476, 240, 524, 358, 626);
    ctx.lineTo(328, 900);
    ctx.lineTo(0, 900);
    ctx.closePath();
    ctx.fill();

    ctx.globalAlpha = 0.82;
    ctx.strokeStyle = '#eef7ff';
    ctx.lineWidth = 1.7;
    ctx.beginPath();
    ctx.moveTo(0, 554);
    ctx.bezierCurveTo(135, 476, 240, 524, 358, 626);
    ctx.stroke();

    ctx.globalAlpha = 0.92;
    ctx.fillStyle = '#e0eefc';
    ctx.beginPath();
    ctx.moveTo(0, 730);
    ctx.bezierCurveTo(134, 654, 244, 698, 354, 798);
    ctx.lineTo(324, 900);
    ctx.lineTo(0, 900);
    ctx.closePath();
    ctx.fill();

    ctx.globalAlpha = 0.55;
    ctx.fillStyle = r3;
    ctx.beginPath();
    ctx.moveTo(250, 360);
    ctx.bezierCurveTo(560, 210, 920, 335, 1600, 175);
    ctx.lineTo(1600, 900);
    ctx.lineTo(250, 900);
    ctx.closePath();
    ctx.fill();
  } else {
    // Deep Midnight Tahoe Obsidian Mountain-Wave Sculpture (Dark)
    const dsky = ctx.createLinearGradient(0, 0, 1600, 900);
    dsky.addColorStop(0, '#040a16');
    dsky.addColorStop(0.46, '#0a1c39');
    dsky.addColorStop(1, '#051022');
    ctx.fillStyle = dsky;
    ctx.fillRect(0, 0, 1600, 900);

    const makeGrad = (
      x0: number,
      y0: number,
      x1: number,
      y1: number,
      stops: Array<[number, string]>,
    ) => {
      const g = ctx.createLinearGradient(x0, y0, x1, y1);
      for (const [o, c] of stops) g.addColorStop(o, c);
      return g;
    };

    const dr1 = makeGrad(0, 0, 1600, 360, [
      [0, '#10448c'],
      [0.5, '#0c7699'],
      [1, '#1c58ad'],
    ]);
    const dr2 = makeGrad(0, 0, 1400, 760, [
      [0, '#2371d6'],
      [0.52, '#0d5e8a'],
      [1, '#071a36'],
    ]);
    const dr3 = makeGrad(0, 0, 1600, 900, [
      [0, '#0a2956'],
      [0.55, '#14649e'],
      [1, '#061428'],
    ]);

    ctx.globalAlpha = 0.9;
    ctx.fillStyle = dr1;
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(465, 0);
    ctx.bezierCurveTo(340, 68, 205, 110, 0, 140);
    ctx.closePath();
    ctx.fill();

    ctx.globalAlpha = 0.85;
    ctx.fillStyle = dr2;
    ctx.beginPath();
    ctx.moveTo(410, 0);
    ctx.lineTo(1145, 0);
    ctx.bezierCurveTo(975, 78, 780, 106, 540, 96);
    ctx.bezierCurveTo(390, 88, 300, 118, 190, 148);
    ctx.closePath();
    ctx.fill();

    ctx.globalAlpha = 0.9;
    ctx.fillStyle = dr1;
    ctx.beginPath();
    ctx.moveTo(1040, 0);
    ctx.lineTo(1600, 0);
    ctx.lineTo(1600, 138);
    ctx.bezierCurveTo(1420, 98, 1265, 64, 1080, 114);
    ctx.bezierCurveTo(980, 140, 905, 80, 1040, 0);
    ctx.closePath();
    ctx.fill();

    // Luminous cyan crest behind top floating islands
    ctx.globalAlpha = 0.82;
    ctx.fillStyle = dr3;
    ctx.beginPath();
    ctx.moveTo(0, 54);
    ctx.bezierCurveTo(180, 12, 315, 78, 520, 40);
    ctx.bezierCurveTo(705, 8, 855, 76, 1070, 34);
    ctx.bezierCurveTo(1265, 0, 1425, 74, 1600, 28);
    ctx.lineTo(1600, 198);
    ctx.lineTo(0, 212);
    ctx.closePath();
    ctx.fill();

    ctx.globalAlpha = 0.78;
    ctx.strokeStyle = '#8ce6ff';
    ctx.lineWidth = 2.0;
    ctx.beginPath();
    ctx.moveTo(0, 54);
    ctx.bezierCurveTo(180, 12, 315, 78, 520, 40);
    ctx.bezierCurveTo(705, 8, 855, 76, 1070, 34);
    ctx.bezierCurveTo(1265, 0, 1425, 74, 1600, 28);
    ctx.stroke();

    // Left dark obsidian alpine tiers behind sidebar
    ctx.globalAlpha = 0.94;
    ctx.fillStyle = dr2;
    ctx.beginPath();
    ctx.moveTo(0, 214);
    ctx.bezierCurveTo(110, 156, 215, 176, 342, 268);
    ctx.lineTo(302, 472);
    ctx.lineTo(0, 402);
    ctx.closePath();
    ctx.fill();

    ctx.globalAlpha = 0.72;
    ctx.strokeStyle = '#88e2ff';
    ctx.lineWidth = 1.7;
    ctx.beginPath();
    ctx.moveTo(0, 214);
    ctx.bezierCurveTo(110, 156, 215, 176, 342, 268);
    ctx.stroke();

    ctx.globalAlpha = 0.9;
    ctx.fillStyle = dr1;
    ctx.beginPath();
    ctx.moveTo(0, 384);
    ctx.bezierCurveTo(115, 314, 218, 350, 336, 446);
    ctx.lineTo(306, 676);
    ctx.lineTo(0, 592);
    ctx.closePath();
    ctx.fill();

    ctx.globalAlpha = 0.68;
    ctx.strokeStyle = '#64d2ff';
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.moveTo(0, 384);
    ctx.bezierCurveTo(115, 314, 218, 350, 336, 446);
    ctx.stroke();

    ctx.globalAlpha = 0.95;
    ctx.fillStyle = dr3;
    ctx.beginPath();
    ctx.moveTo(0, 550);
    ctx.bezierCurveTo(135, 470, 238, 520, 356, 622);
    ctx.lineTo(326, 900);
    ctx.lineTo(0, 900);
    ctx.closePath();
    ctx.fill();

    ctx.globalAlpha = 0.62;
    ctx.strokeStyle = '#9eeaff';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(0, 550);
    ctx.bezierCurveTo(135, 470, 238, 520, 356, 622);
    ctx.stroke();

    ctx.globalAlpha = 0.94;
    ctx.fillStyle = '#0c305a';
    ctx.beginPath();
    ctx.moveTo(0, 726);
    ctx.bezierCurveTo(132, 648, 242, 694, 350, 796);
    ctx.lineTo(320, 900);
    ctx.lineTo(0, 900);
    ctx.closePath();
    ctx.fill();
  }

  ctx.restore();
}

function drawCoverImage(
  ctx: CanvasRenderingContext2D,
  img: HTMLImageElement,
  w: number,
  h: number,
  blurPx: number,
  dimPct: number,
): void {
  const imgW = img.naturalWidth || img.width || 1;
  const imgH = img.naturalHeight || img.height || 1;
  const overscan = blurPx > 0 ? blurPx * 2 + 12 : 0;
  const targetW = w + overscan * 2;
  const targetH = h + overscan * 2;

  const scale = Math.max(targetW / imgW, targetH / imgH);
  const drawW = imgW * scale;
  const drawH = imgH * scale;
  const dx = (w - drawW) * 0.5;
  const dy = (h - drawH) * 0.5;

  ctx.save();
  ctx.fillStyle = '#0a0a0c';
  ctx.fillRect(0, 0, w, h);
  if (blurPx > 0) {
    ctx.filter = `blur(${blurPx}px)`;
  }
  ctx.drawImage(img, dx, dy, drawW, drawH);
  ctx.filter = 'none';

  if (dimPct > 0) {
    ctx.fillStyle = `rgba(0, 0, 0, ${(dimPct / 100).toFixed(3)})`;
    ctx.fillRect(0, 0, w, h);
  }
  ctx.restore();
}

function compileShader(
  gl: WebGL2RenderingContext,
  type: number,
  source: string,
): WebGLShader | null {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

function createProgram(
  gl: WebGL2RenderingContext,
  vsSource: string,
  fsSource: string,
): WebGLProgram | null {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSource);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSource);
  if (!vs || !fs) {
    if (vs) gl.deleteShader(vs);
    if (fs) gl.deleteShader(fs);
    return null;
  }
  const program = gl.createProgram();
  if (!program) {
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    return null;
  }
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program);
    return null;
  }
  return program;
}

// ============================================================================
// <WebGLLiquidGlassCanvas /> — 1 Single GPU Draw Call, Idle-Sleeping rAF Loop
// ============================================================================

export interface WebGLLiquidGlassCanvasProps {
  /** Called when WebGL2 is unavailable or an external custom wallpaper cannot be bound due to CORS */
  onFallbackChange?: (fallbackActive: boolean) => void;
}

export function WebGLLiquidGlassCanvas({
  onFallbackChange,
}: WebGLLiquidGlassCanvasProps): React.JSX.Element | null {
  const visualStyle = useAppStore((s) => s.uiPreferences.visualStyle);
  const theme = useAppStore((s) => s.uiPreferences.theme);
  const wallpaperMode = useAppStore(
    (s) => s.uiPreferences.wallpaperMode ?? 'clean',
  );
  const customWallpaperDataUrl = useAppStore(
    (s) => s.uiPreferences.customWallpaperDataUrl,
  );
  const customWallpaperUrl = useAppStore(
    (s) => s.uiPreferences.customWallpaperUrl,
  );
  const wallpaperBlur = useAppStore((s) =>
    Math.max(0, Math.min(20, Math.round(s.uiPreferences.wallpaperBlur ?? 0))),
  );
  const wallpaperDim = useAppStore((s) =>
    Math.max(0, Math.min(60, Math.round(s.uiPreferences.wallpaperDim ?? 10))),
  );

  const isHighContrast = visualStyle === 'high-contrast';
  const customSrc = customWallpaperDataUrl || customWallpaperUrl || null;

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const fallbackCbRef = useRef(onFallbackChange);
  fallbackCbRef.current = onFallbackChange;

  // Store latest appearance props in refs so texture uploader never recreates the GL context!
  const appearanceRef = useRef({
    theme,
    wallpaperMode,
    customSrc,
    wallpaperBlur,
    wallpaperDim,
  });
  appearanceRef.current = {
    theme,
    wallpaperMode,
    customSrc,
    wallpaperBlur,
    wallpaperDim,
  };

  const uploadWallpaperRef = useRef<(() => void) | null>(null);

  // Main WebGL2 lifecycle (mounts once when not in high-contrast mode)
  useEffect(() => {
    if (isHighContrast) {
      delete document.documentElement.dataset.webglGlass;
      fallbackCbRef.current?.(true);
      if (typeof window !== 'undefined') {
        window.__WEBGL_LIQUID_GLASS__ = {
          active: false,
          isWebGL2: false,
          programValid: false,
          glError: 0,
          activeLensCount: 0,
          drawCalls: 0,
          lastFrameMs: 0,
          wallpaperMode: appearanceRef.current.wallpaperMode,
          theme: appearanceRef.current.theme,
        };
      }
      return;
    }

    const canvas = canvasRef.current;
    if (!canvas) return;

    let gl: WebGL2RenderingContext | null = null;
    try {
      gl = canvas.getContext('webgl2', {
        alpha: false,
        antialias: false,
        depth: false,
        stencil: false,
        premultipliedAlpha: false,
        preserveDrawingBuffer: false,
        powerPreference: 'high-performance',
      });
    } catch {
      gl = null;
    }

    if (!gl) {
      delete document.documentElement.dataset.webglGlass;
      fallbackCbRef.current?.(true);
      return;
    }

    const program = createProgram(gl, VERTEX_SHADER_SRC, FRAGMENT_SHADER_SRC);
    if (!program) {
      delete document.documentElement.dataset.webglGlass;
      fallbackCbRef.current?.(true);
      return;
    }

    const vao = gl.createVertexArray();
    const texture = gl.createTexture();
    if (!texture) {
      gl.deleteProgram(program);
      if (vao) gl.deleteVertexArray(vao);
      delete document.documentElement.dataset.webglGlass;
      fallbackCbRef.current?.(true);
      return;
    }

    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);

    // Seed 1x1 pixel immediately so texture is complete before first draw
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA,
      1,
      1,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      new Uint8Array([242, 242, 247, 255]),
    );

    const locWallpaper = gl.getUniformLocation(program, 'uWallpaper');
    const locResolution = gl.getUniformLocation(program, 'uResolution');
    const locFramebufferSize = gl.getUniformLocation(program, 'uFramebufferSize');
    const locIsDark = gl.getUniformLocation(program, 'uIsDark');
    const locWallpaperMode = gl.getUniformLocation(program, 'uWallpaperMode');
    const locLensCount = gl.getUniformLocation(program, 'uLensCount');
    const locRects = gl.getUniformLocation(program, 'uRects[0]');
    const locParams = gl.getUniformLocation(program, 'uParams[0]');
    const locOptical = gl.getUniformLocation(program, 'uOptical[0]');
    const locMouse = gl.getUniformLocation(program, 'uMouse');
    const locRippleTime = gl.getUniformLocation(program, 'uRippleTime');

    // Pre-allocated typed arrays -> ZERO GC allocations per frame!
    const rectsData = new Float32Array(MAX_LENSES * 4);
    const paramsData = new Float32Array(MAX_LENSES * 4);
    const opticalData = new Float32Array(MAX_LENSES * 4);

    // Offscreen 2D canvas reused solely when wallpaper/theme/viewport changes
    const bgCanvas = document.createElement('canvas');
    const bgCtx = bgCanvas.getContext('2d');

    let cssW = Math.max(1, window.innerWidth);
    let cssH = Math.max(1, window.innerHeight);
    let dpr = Math.min(window.devicePixelRatio || 1, 2);
    let fbW = Math.round(cssW * dpr);
    let fbH = Math.round(cssH * dpr);

    let disposed = false;
    let rafId: number | null = null;
    let lastActivityMs = performance.now();
    let drawCalls = 0;
    let uploadGeneration = 0;

    const IDLE_SLEEP_MS = 350;

    const uploadBgCanvasToTexture = () => {
      if (!gl || disposed) return;
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, bgCanvas);
      wakeLoop();
    };

    const rebuildWallpaperTexture = () => {
      if (!bgCtx || disposed) return;
      const gen = ++uploadGeneration;
      // Cap texture dimensions at <= 1920px wide for instant GPU upload & crisp 1:1 quality
      const texScale = Math.min(dpr, 1920 / Math.max(1, cssW), 1.5);
      const texW = Math.max(64, Math.round(cssW * texScale));
      const texH = Math.max(64, Math.round(cssH * texScale));
      if (bgCanvas.width !== texW || bgCanvas.height !== texH) {
        bgCanvas.width = texW;
        bgCanvas.height = texH;
      }

      const {
        theme: curTheme,
        wallpaperMode: curMode,
        customSrc: curCustom,
        wallpaperBlur: curBlur,
        wallpaperDim: curDim,
      } = appearanceRef.current;
      const isDark = curTheme === 'dark';

      if (curMode === 'custom' && curCustom) {
        // Immediately paint clean base while custom image decodes
        drawCleanWallpaper(bgCtx, texW, texH, isDark);
        uploadBgCanvasToTexture();

        const img = new Image();
        if (!curCustom.startsWith('data:') && !curCustom.startsWith('blob:')) {
          img.crossOrigin = 'anonymous';
        }
        img.onload = () => {
          if (disposed || gen !== uploadGeneration) return;
          try {
            drawCoverImage(
              bgCtx,
              img,
              texW,
              texH,
              Math.round(curBlur * texScale),
              curDim,
            );
            uploadBgCanvasToTexture();
            document.documentElement.dataset.webglGlass = 'active';
            fallbackCbRef.current?.(false);
          } catch {
            // Tainted cross-origin image: fall back cleanly to DOM wallpaper
            delete document.documentElement.dataset.webglGlass;
            fallbackCbRef.current?.(true);
          }
        };
        img.onerror = () => {
          if (disposed || gen !== uploadGeneration) return;
          drawCleanWallpaper(bgCtx, texW, texH, isDark);
          uploadBgCanvasToTexture();
        };
        img.src = curCustom;
        return;
      }

      if (curMode === 'tahoe') {
        drawTahoeWallpaper(bgCtx, texW, texH, isDark);
      } else {
        drawCleanWallpaper(bgCtx, texW, texH, isDark);
      }
      uploadBgCanvasToTexture();
      document.documentElement.dataset.webglGlass = 'active';
      fallbackCbRef.current?.(false);
    };

    uploadWallpaperRef.current = rebuildWallpaperTexture;

    const syncCanvasSize = () => {
      cssW = Math.max(1, window.innerWidth);
      cssH = Math.max(1, window.innerHeight);
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      fbW = Math.max(1, Math.round(cssW * dpr));
      fbH = Math.max(1, Math.round(cssH * dpr));
      if (canvas.width !== fbW || canvas.height !== fbH) {
        canvas.width = fbW;
        canvas.height = fbH;
      }
      geometryDirty = true;
      rebuildWallpaperTexture();
    };

    const renderFrame = (now: number) => {
      rafId = null;
      if (disposed || !gl || document.hidden) return;

      const t0 = performance.now();

      if (geometryDirty) {
        measureAllLenses();
      }

      let activeCount = 0;
      for (const lens of lensRegistry.values()) {
        if (!lens.valid || activeCount >= MAX_LENSES) continue;
        const idx = activeCount * 4;
        const sx = lens.scaleX || 1;
        const sy = lens.scaleY || 1;
        const hw = lens.halfW * sx;
        const hh = lens.halfH * sy;
        const cx = lens.cx + lens.tx;
        const cy = lens.cy + lens.ty;

        rectsData[idx] = cx;
        rectsData[idx + 1] = cy;
        rectsData[idx + 2] = hw;
        rectsData[idx + 3] = hh;

        const r =
          lens.options.radius === 'pill'
            ? hh
            : Math.min(lens.options.radius, Math.min(hw, hh));

        paramsData[idx] = r;
        paramsData[idx + 1] = lens.options.bezel;
        paramsData[idx + 2] = lens.hover;
        paramsData[idx + 3] = lens.press;

        opticalData[idx] = lens.options.refractionStrength ?? 1.0;
        opticalData[idx + 1] = lens.options.dispersion ?? 1.0;
        opticalData[idx + 2] = lens.options.variant === 'sidebar' ? 1.0 : 0.0;
        opticalData[idx + 3] = 0.0;

        activeCount++;
      }

      // Compute liquid ripple timer (0 = inactive)
      let rippleTime = 0.0;
      if (pointerState.rippleActive) {
        const elapsedSec = (now - pointerState.rippleStartMs) / 1000;
        if (elapsedSec >= 0 && elapsedSec < 1.15) {
          rippleTime = Math.max(0.001, elapsedSec);
        } else {
          pointerState.rippleActive = false;
        }
      }

      const modeIndex =
        appearanceRef.current.wallpaperMode === 'custom'
          ? 2.0
          : appearanceRef.current.wallpaperMode === 'tahoe'
            ? 1.0
            : 0.0;

      gl.viewport(0, 0, fbW, fbH);
      gl.useProgram(program);
      if (vao) gl.bindVertexArray(vao);

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.uniform1i(locWallpaper, 0);
      gl.uniform2f(locResolution, cssW, cssH);
      gl.uniform2f(locFramebufferSize, fbW, fbH);
      gl.uniform1f(locIsDark, appearanceRef.current.theme === 'dark' ? 1.0 : 0.0);
      gl.uniform1f(locWallpaperMode, modeIndex);
      gl.uniform1i(locLensCount, activeCount);

      if (activeCount > 0) {
        gl.uniform4fv(locRects, rectsData);
        gl.uniform4fv(locParams, paramsData);
        gl.uniform4fv(locOptical, opticalData);
      }
      gl.uniform4f(
        locMouse,
        pointerState.mx,
        pointerState.my,
        pointerState.rippleX,
        pointerState.rippleY,
      );
      gl.uniform1f(locRippleTime, rippleTime);

      // Single fullscreen GPU draw call (<0.5ms)
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      drawCalls++;

      const frameMs = performance.now() - t0;

      // Update lightweight telemetry for verification
      if (typeof window !== 'undefined') {
        window.__WEBGL_LIQUID_GLASS__ = {
          active: true,
          isWebGL2: gl instanceof WebGL2RenderingContext,
          programValid: Boolean(gl.getProgramParameter(program, gl.LINK_STATUS)),
          glError: drawCalls <= 2 ? gl.getError() : 0,
          activeLensCount: activeCount,
          drawCalls,
          lastFrameMs: Number(frameMs.toFixed(3)),
          wallpaperMode: appearanceRef.current.wallpaperMode,
          theme: appearanceRef.current.theme,
        };
      }

      // Smart idle-sleeping rAF loop: 0% GPU/CPU once stillness exceeds ~350ms
      const shouldKeepRunning =
        pointerState.rippleActive || now - lastActivityMs < IDLE_SLEEP_MS;
      if (shouldKeepRunning && !disposed && !document.hidden) {
        rafId = requestAnimationFrame(renderFrame);
      }
    };

    const wakeLoop = () => {
      if (disposed || document.hidden) return;
      lastActivityMs = performance.now();
      if (rafId === null) {
        rafId = requestAnimationFrame(renderFrame);
      }
    };

    onRegistryWake = wakeLoop;

    const handlePointerMove = (e: PointerEvent) => {
      pointerState.mx = e.clientX;
      pointerState.my = e.clientY;
      wakeLoop();
    };

    const handleResize = () => {
      syncCanvasSize();
    };

    const handleScroll = (e: Event) => {
      // Ignore inner scroll containers (e.g. calendar .lg-scroll) so fixed lenses incur zero reflows!
      const t = e.target;
      if (
        t === document ||
        t === window ||
        t === document.documentElement ||
        t === document.body
      ) {
        geometryDirty = true;
        wakeLoop();
      }
    };

    const handleVisibility = () => {
      if (document.hidden) {
        if (rafId !== null) {
          cancelAnimationFrame(rafId);
          rafId = null;
        }
      } else {
        geometryDirty = true;
        wakeLoop();
      }
    };

    const handleContextLost = (e: Event) => {
      e.preventDefault();
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      delete document.documentElement.dataset.webglGlass;
      fallbackCbRef.current?.(true);
    };

    window.addEventListener('pointermove', handlePointerMove, { passive: true });
    window.addEventListener('resize', handleResize, { passive: true });
    window.addEventListener('scroll', handleScroll, { passive: true, capture: true });
    document.addEventListener('visibilitychange', handleVisibility);
    canvas.addEventListener('webglcontextlost', handleContextLost);

    document.documentElement.dataset.webglGlass = 'active';
    fallbackCbRef.current?.(false);
    syncCanvasSize();

    return () => {
      disposed = true;
      onRegistryWake = null;
      uploadWallpaperRef.current = null;
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('resize', handleResize);
      window.removeEventListener('scroll', handleScroll, true);
      document.removeEventListener('visibilitychange', handleVisibility);
      canvas.removeEventListener('webglcontextlost', handleContextLost);
      delete document.documentElement.dataset.webglGlass;
      if (gl) {
        gl.deleteTexture(texture);
        gl.deleteProgram(program);
        if (vao) gl.deleteVertexArray(vao);
      }
    };
  }, [isHighContrast]);

  // Re-upload GPU wallpaper texture ONLY when wallpaper/theme/blur/dim changes
  useEffect(() => {
    if (isHighContrast) return;
    uploadWallpaperRef.current?.();
  }, [
    isHighContrast,
    theme,
    wallpaperMode,
    customSrc,
    wallpaperBlur,
    wallpaperDim,
  ]);

  if (isHighContrast) return null;

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      data-testid="webgl-liquid-glass-canvas"
      className="pointer-events-none fixed inset-0 z-0 h-full w-full"
    />
  );
}
