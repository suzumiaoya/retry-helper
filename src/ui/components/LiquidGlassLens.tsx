import React, {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
} from 'react';
import { useAppStore } from '@/store/useAppStore';
import {
  SPRING_JELLY,
  SPRING_MAGNETIC,
  SPRING_OPTICAL,
  createSpringState,
  prefersReducedMotion,
  stepSpring,
} from '@/ui/components/springPhysics';
import {
  notifyGlassDirty,
  registerGlassLens,
  unregisterGlassLens,
  updateGlassLensInteraction,
} from '@/ui/components/WebGLLiquidGlassCanvas';

export interface LiquidGlassSurfaceProps
  extends Omit<React.HTMLAttributes<HTMLElement>, 'children'> {
  as?: 'div' | 'nav' | 'button' | 'header' | 'aside';
  /** Border radius in px, or 'pill' to automatically track height / 2 */
  radius?: number | 'pill';
  /** Curved optical bezel width in px for WebGL2 Snell's Law refraction */
  bezelWidth?: number;
  /** Optical refraction intensity hint (default 30 -> 1.0x WebGL2 Snell strength) */
  refractionScale?: number;
  /** Retained for API compatibility */
  blurAmount?: number;
  /** Cauchy RGB chromatic dispersion intensity multiplier (default 1.0) */
  aberrationIntensity?: number;
  /** Optical color saturation percentage for pure-GPU spotlight fallback */
  saturation?: number;
  /** Magnetic liquid spring pull multiplier (0 = anchored, default 1) */
  elasticity?: number;
  /** Retained for API compatibility */
  mode?: 'standard' | 'polar' | 'prominent' | 'shader';
  /**
   * Visual preset:
   * - 'island' & 'sidebar': sit over WebGLLiquidGlassCanvas (GPU GLSL Snell + Cauchy RGB + Fresnel)
   * - 'spotlight': floats over live DOM calendar blocks (100% pure GPU backdrop-filter blur+saturate, ZERO SVG!)
   */
  variant?: 'island' | 'spotlight' | 'sidebar';
  /** Button-only attributes when as="button" */
  type?: 'button' | 'submit' | 'reset';
  disabled?: boolean;
  /** Optional class for the inner z-10 content wrapper */
  contentClassName?: string;
  children?: React.ReactNode;
}

function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(' ');
}

/**
 * 100% GPU-Accelerated Liquid Glass Surface (Zero CPU SVG filters, Zero React pointer re-renders):
 * - 'island' & 'sidebar': registered imperatively with WebGLLiquidGlassCanvas for true GPU
 *   Snell's Law refraction + Cauchy RGB dispersion + Fresnel specular rim + click liquid ripple.
 * - 'spotlight': pure hardware-accelerated GPU `backdrop-filter: blur(16px) saturate(200%)`
 *   floating seamlessly over live DOM calendar blocks.
 * - Driven by a frame-rate-independent Hooke spring-damper physics loop (60/120/144/240Hz)
 *   for magnetic liquid hover, jelly press squash-and-stretch, and 0% CPU at rest.
 */
export function LiquidGlassSurface({
  as = 'div',
  radius = 'pill',
  bezelWidth,
  refractionScale,
  blurAmount: _blurAmount,
  aberrationIntensity,
  saturation,
  elasticity,
  mode: _mode,
  variant = 'island',
  type = 'button',
  disabled,
  className,
  contentClassName,
  style,
  onPointerEnter,
  onPointerMove,
  onPointerLeave,
  onPointerDown,
  onPointerUp,
  onPointerCancel,
  children,
  ...rest
}: LiquidGlassSurfaceProps): React.JSX.Element {
  const visualStyle = useAppStore((s) => s.uiPreferences.visualStyle);
  const isHighContrast = visualStyle === 'high-contrast';
  const isSidebar = variant === 'sidebar';
  const isSpotlight = variant === 'spotlight';
  const isInteractiveButton = as === 'button';
  const usesWebGLBackdrop = !isHighContrast && !isSpotlight;

  const rawId = useId();
  const lensId = useMemo(
    () => `lg-lens-${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`,
    [rawId],
  );

  const hostRef = useRef<HTMLElement | null>(null);
  const rectRef = useRef<DOMRect | null>(null);
  const hoveredRef = useRef(false);
  const pressedRef = useRef(false);
  const springRafRef = useRef<number | null>(null);
  const lastSpringMsRef = useRef<number>(0);

  // Imperative Hooke spring-damper state (ZERO React setState!)
  const springsRef = useRef({
    tx: createSpringState(0),
    ty: createSpringState(0),
    sx: createSpringState(1),
    sy: createSpringState(1),
    hover: createSpringState(0),
    press: createSpringState(0),
  });

  const pullStrength = useMemo(() => {
    if (isSidebar || isHighContrast) return 0;
    if (elasticity !== undefined) return Math.max(0, Math.min(2, elasticity));
    return 1;
  }, [isSidebar, isHighContrast, elasticity]);

  const resolvedBezel = bezelWidth ?? (isSidebar ? 22 : 18);
  const resolvedRefractionStrength = useMemo(() => {
    if (refractionScale === undefined) return 1.0;
    return Math.max(0.35, Math.min(2.0, refractionScale / 30));
  }, [refractionScale]);
  const resolvedDispersion = useMemo(() => {
    if (aberrationIntensity === undefined) return 1.0;
    return Math.max(0.0, Math.min(2.0, aberrationIntensity));
  }, [aberrationIntensity]);

  // Register island / sidebar surfaces imperatively with WebGLLiquidGlassCanvas
  useEffect(() => {
    if (!usesWebGLBackdrop) return;
    const el = hostRef.current;
    if (!el) return;

    registerGlassLens(lensId, el, {
      radius,
      bezel: resolvedBezel,
      refractionStrength: resolvedRefractionStrength,
      dispersion: resolvedDispersion,
      variant: isSidebar ? 'sidebar' : 'island',
    });

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(() => {
        rectRef.current = null;
        notifyGlassDirty();
      });
      ro.observe(el);
    }

    return () => {
      ro?.disconnect();
      unregisterGlassLens(lensId);
    };
  }, [
    usesWebGLBackdrop,
    lensId,
    radius,
    resolvedBezel,
    resolvedRefractionStrength,
    resolvedDispersion,
    isSidebar,
  ]);

  const applySpringVisuals = useCallback(() => {
    const el = hostRef.current;
    const sp = springsRef.current;
    if (!el) return;

    if (!isSidebar && !isHighContrast) {
      const tx = sp.tx.value;
      const ty = sp.ty.value;
      // Subtle velocity-coupled liquid micro-stretch during magnetic pull
      const velStretchX = Math.min(0.025, Math.abs(sp.tx.velocity) / 1600);
      const velStretchY = Math.min(0.025, Math.abs(sp.ty.velocity) / 1600);
      const sx = sp.sx.value * (1 + velStretchX - velStretchY * 0.4);
      const sy = sp.sy.value * (1 + velStretchY - velStretchX * 0.4);

      const isIdentity =
        Math.abs(tx) < 0.01 &&
        Math.abs(ty) < 0.01 &&
        Math.abs(sx - 1) < 0.0005 &&
        Math.abs(sy - 1) < 0.0005;

      el.style.transform = isIdentity
        ? ''
        : `translate3d(${tx.toFixed(2)}px, ${ty.toFixed(2)}px, 0) scale(${sx.toFixed(4)}, ${sy.toFixed(4)})`;

      if (usesWebGLBackdrop) {
        updateGlassLensInteraction(lensId, {
          tx,
          ty,
          scaleX: sx,
          scaleY: sy,
          hover: sp.hover.value,
          press: sp.press.value,
        });
      }
    } else if (usesWebGLBackdrop) {
      updateGlassLensInteraction(lensId, {
        hover: sp.hover.value,
        press: sp.press.value,
      });
    }

    el.style.setProperty('--lg-hover', sp.hover.value.toFixed(3));
  }, [isSidebar, isHighContrast, usesWebGLBackdrop, lensId]);

  const startSpringLoop = useCallback(() => {
    if (isHighContrast) return;

    if (prefersReducedMotion()) {
      const sp = springsRef.current;
      sp.tx.value = sp.tx.target;
      sp.tx.velocity = 0;
      sp.ty.value = sp.ty.target;
      sp.ty.velocity = 0;
      sp.sx.value = sp.sx.target;
      sp.sx.velocity = 0;
      sp.sy.value = sp.sy.target;
      sp.sy.velocity = 0;
      sp.hover.value = sp.hover.target;
      sp.hover.velocity = 0;
      sp.press.value = sp.press.target;
      sp.press.velocity = 0;
      applySpringVisuals();
      return;
    }

    if (springRafRef.current !== null) return;
    lastSpringMsRef.current = performance.now();

    const tick = (now: number) => {
      springRafRef.current = null;
      const dt = (now - lastSpringMsRef.current) / 1000;
      lastSpringMsRef.current = now;

      const sp = springsRef.current;
      const m1 = stepSpring(sp.tx, dt, SPRING_MAGNETIC);
      const m2 = stepSpring(sp.ty, dt, SPRING_MAGNETIC);
      const m3 = stepSpring(sp.sx, dt, SPRING_JELLY);
      const m4 = stepSpring(sp.sy, dt, SPRING_JELLY);
      const m5 = stepSpring(sp.hover, dt, SPRING_OPTICAL);
      const m6 = stepSpring(sp.press, dt, SPRING_JELLY);

      applySpringVisuals();

      if (m1 || m2 || m3 || m4 || m5 || m6) {
        springRafRef.current = requestAnimationFrame(tick);
      }
    };

    springRafRef.current = requestAnimationFrame(tick);
  }, [isHighContrast, applySpringVisuals]);

  // Cancel pending spring rAF on unmount
  useEffect(() => {
    return () => {
      if (springRafRef.current !== null) {
        cancelAnimationFrame(springRafRef.current);
        springRafRef.current = null;
      }
    };
  }, []);

  const setIdleScaleTarget = useCallback(() => {
    const sp = springsRef.current;
    if (hoveredRef.current && isInteractiveButton && !isSidebar) {
      sp.sx.target = 1.028;
      sp.sy.target = 1.028;
    } else if (hoveredRef.current && !isSidebar) {
      sp.sx.target = 1.012;
      sp.sy.target = 1.012;
    } else {
      sp.sx.target = 1;
      sp.sy.target = 1;
    }
  }, [isInteractiveButton, isSidebar]);

  const handlePointerEnter = useCallback(
    (e: React.PointerEvent<HTMLElement>) => {
      const el = hostRef.current;
      if (el && !isHighContrast) {
        rectRef.current = el.getBoundingClientRect();
        hoveredRef.current = true;
        el.dataset.hovered = 'true';
        const sp = springsRef.current;
        sp.hover.target = 1;
        setIdleScaleTarget();
        startSpringLoop();
      }
      onPointerEnter?.(e);
    },
    [isHighContrast, setIdleScaleTarget, startSpringLoop, onPointerEnter],
  );

  const handlePointerMove = useCallback(
    (e: React.PointerEvent<HTMLElement>) => {
      if (!isHighContrast) {
        const el = hostRef.current;
        if (el) {
          if (!rectRef.current) {
            rectRef.current = el.getBoundingClientRect();
          }
          const rect = rectRef.current;
          if (rect.width > 0 && rect.height > 0) {
            const outsideBounds =
              e.clientX < rect.left - 4 ||
              e.clientX > rect.right + 4 ||
              e.clientY < rect.top - 4 ||
              e.clientY > rect.bottom + 4;

            const sp = springsRef.current;
            if (outsideBounds) {
              sp.hover.target = 0;
              sp.tx.target = 0;
              sp.ty.target = 0;
              sp.sx.target = 1;
              sp.sy.target = 1;
              startSpringLoop();
            } else {
              const px = Math.max(
                0,
                Math.min(1, (e.clientX - rect.left) / rect.width),
              );
              const py = Math.max(
                0,
                Math.min(1, (e.clientY - rect.top) / rect.height),
              );
              const nx = (px - 0.5) * 2;
              const ny = (py - 0.5) * 2;
              const angleDeg = (Math.atan2(ny, nx) * 180) / Math.PI + 90;

              el.style.setProperty('--lg-mx', `${(px * 100).toFixed(1)}%`);
              el.style.setProperty('--lg-my', `${(py * 100).toFixed(1)}%`);
              el.style.setProperty('--lg-rim-angle', `${angleDeg.toFixed(1)}deg`);

              sp.hover.target = 1;
              if (pullStrength > 0) {
                const maxX = (isInteractiveButton ? 4.5 : 3.5) * pullStrength;
                const maxY = (isInteractiveButton ? 3.5 : 2.6) * pullStrength;
                sp.tx.target = nx * maxX;
                sp.ty.target = ny * maxY;
              }
              startSpringLoop();
            }
          }
        }
      }
      onPointerMove?.(e);
    },
    [
      isHighContrast,
      pullStrength,
      isInteractiveButton,
      startSpringLoop,
      onPointerMove,
    ],
  );

  const handlePointerLeave = useCallback(
    (e: React.PointerEvent<HTMLElement>) => {
      rectRef.current = null;
      hoveredRef.current = false;
      pressedRef.current = false;
      const el = hostRef.current;
      if (el) {
        delete el.dataset.hovered;
        delete el.dataset.pressed;
        el.style.setProperty('--lg-rim-angle', '135deg');
      }
      const sp = springsRef.current;
      sp.tx.target = 0;
      sp.ty.target = 0;
      sp.sx.target = 1;
      sp.sy.target = 1;
      sp.hover.target = 0;
      sp.press.target = 0;
      startSpringLoop();
      onPointerLeave?.(e);
    },
    [startSpringLoop, onPointerLeave],
  );

  const handlePointerDown = useCallback(
    (e: React.PointerEvent<HTMLElement>) => {
      const el = hostRef.current;
      if (el && !isHighContrast && !disabled) {
        const target = e.target as HTMLElement | null;
        if (!target?.closest('[role="menu"]')) {
          pressedRef.current = true;
          el.dataset.pressed = 'true';
          const sp = springsRef.current;
          sp.press.target = 1;
          if (!isSidebar) {
            // Tactile liquid jelly press squish -> bouncy Hooke spring rebound
            sp.sx.target = isInteractiveButton ? 0.96 : 0.985;
            sp.sy.target = isInteractiveButton ? 0.93 : 0.972;
          }
          if (usesWebGLBackdrop) {
            updateGlassLensInteraction(lensId, {
              triggerRipple: true,
              rippleX: e.clientX,
              rippleY: e.clientY,
            });
          }
          startSpringLoop();
        }
      }
      onPointerDown?.(e);
    },
    [
      isHighContrast,
      disabled,
      isSidebar,
      isInteractiveButton,
      usesWebGLBackdrop,
      lensId,
      startSpringLoop,
      onPointerDown,
    ],
  );

  const releasePress = useCallback(() => {
    if (!pressedRef.current) return;
    pressedRef.current = false;
    const el = hostRef.current;
    if (el) {
      delete el.dataset.pressed;
    }
    const sp = springsRef.current;
    sp.press.target = 0;
    setIdleScaleTarget();
    startSpringLoop();
  }, [setIdleScaleTarget, startSpringLoop]);

  const handlePointerUp = useCallback(
    (e: React.PointerEvent<HTMLElement>) => {
      releasePress();
      onPointerUp?.(e);
    },
    [releasePress, onPointerUp],
  );

  const handlePointerCancel = useCallback(
    (e: React.PointerEvent<HTMLElement>) => {
      releasePress();
      onPointerCancel?.(e);
    },
    [releasePress, onPointerCancel],
  );

  const borderRadiusStyle = radius === 'pill' ? '9999px' : `${radius}px`;
  const hasExplicitPosition = /\b(fixed|absolute|sticky)\b/.test(
    className ?? '',
  );

  const variantClass = isSpotlight
    ? 'lg-liquid-lens-spotlight'
    : isSidebar
      ? 'lg-liquid-lens-sidebar'
      : 'lg-liquid-lens-island';

  const hostClassName = cx(
    'lg-liquid-lens',
    isInteractiveButton && 'lg-liquid-lens-interactive',
    !hasExplicitPosition && 'relative',
    variantClass,
    className,
  );

  // Pure hardware-accelerated GPU backdrop-filter ONLY for spotlight surfaces floating over
  // live DOM calendar blocks (ZERO slow CPU SVG url(#...) filters anywhere!).
  const spotlightBackdrop =
    !isHighContrast && isSpotlight
      ? `blur(16px) saturate(${saturation ?? 200}%)`
      : undefined;

  const hostStyle: React.CSSProperties = {
    borderRadius: borderRadiusStyle,
    ...(spotlightBackdrop
      ? {
          backdropFilter: spotlightBackdrop,
          WebkitBackdropFilter: spotlightBackdrop,
        }
      : undefined),
    ...style,
  };

  const innerContent = (
    <>
      {/* Layer 0: Lightweight crystal tint fill */}
      <span
        aria-hidden="true"
        className="lg-liquid-lens-backdrop pointer-events-none absolute inset-0"
        style={{ borderRadius: 'inherit' }}
      />

      {/* Layer 1: Crystal meniscus sheen + live GPU pointer caustic glint */}
      <span
        aria-hidden="true"
        className="lg-liquid-lens-caustic pointer-events-none absolute inset-0"
        style={{ borderRadius: 'inherit' }}
      />

      {/* Layer 2: Razor-sharp anisotropic 135deg/315deg liquid-chrome specular rim */}
      <span
        aria-hidden="true"
        className="lg-liquid-lens-rim pointer-events-none absolute inset-0"
        style={{ borderRadius: 'inherit' }}
      />

      {/* Layer 3: Crisp UI Content */}
      <span
        className={cx(
          'relative z-10 flex h-full w-full items-center',
          contentClassName,
        )}
      >
        {children}
      </span>
    </>
  );

  const sharedEvents = {
    onPointerEnter: handlePointerEnter,
    onPointerMove: handlePointerMove,
    onPointerLeave: handlePointerLeave,
    onPointerDown: handlePointerDown,
    onPointerUp: handlePointerUp,
    onPointerCancel: handlePointerCancel,
  };

  if (as === 'button') {
    return (
      <button
        ref={(node) => {
          hostRef.current = node;
        }}
        type={type}
        disabled={disabled}
        className={hostClassName}
        style={hostStyle}
        {...sharedEvents}
        {...(rest as React.ButtonHTMLAttributes<HTMLButtonElement>)}
      >
        {innerContent}
      </button>
    );
  }

  if (as === 'nav') {
    return (
      <nav
        ref={(node) => {
          hostRef.current = node;
        }}
        className={hostClassName}
        style={hostStyle}
        {...sharedEvents}
        {...(rest as React.HTMLAttributes<HTMLElement>)}
      >
        {innerContent}
      </nav>
    );
  }

  if (as === 'header') {
    return (
      <header
        ref={(node) => {
          hostRef.current = node;
        }}
        className={hostClassName}
        style={hostStyle}
        {...sharedEvents}
        {...(rest as React.HTMLAttributes<HTMLElement>)}
      >
        {innerContent}
      </header>
    );
  }

  if (as === 'aside') {
    return (
      <aside
        ref={(node) => {
          hostRef.current = node;
        }}
        className={hostClassName}
        style={hostStyle}
        {...sharedEvents}
        {...(rest as React.HTMLAttributes<HTMLElement>)}
      >
        {innerContent}
      </aside>
    );
  }

  return (
    <div
      ref={(node) => {
        hostRef.current = node;
      }}
      className={hostClassName}
      style={hostStyle}
      {...sharedEvents}
      {...(rest as React.HTMLAttributes<HTMLDivElement>)}
    >
      {innerContent}
    </div>
  );
}
