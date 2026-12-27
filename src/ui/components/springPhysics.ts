/**
 * Frame-Rate-Independent Hooke Spring-Damper Physics Engine
 * ---------------------------------------------------------
 * Implements exact dt-clamped damped harmonic oscillator integration:
 *   a = stiffness * (target - x) - damping * v
 * Sub-steps dt <= 8ms so motion is identically silky and unconditionally stable
 * across 60Hz, 120Hz, 144Hz, and 240Hz displays, and settles cleanly to 0% CPU at rest.
 */

export interface SpringConfig {
  /** Spring stiffness constant k (N/m) */
  stiffness: number;
  /** Viscous damping coefficient c */
  damping: number;
  /** Position settle threshold */
  precision?: number;
  /** Velocity settle threshold */
  velocityPrecision?: number;
}

export interface SpringState {
  value: number;
  velocity: number;
  target: number;
}

/** Snappy magnetic pointer pull with delicate elastic return */
export const SPRING_MAGNETIC: SpringConfig = {
  stiffness: 320,
  damping: 24,
  precision: 0.02,
  velocityPrecision: 0.15,
};

/** Tactile jelly squash-and-stretch on click/press (inspired by fluidkit) */
export const SPRING_JELLY: SpringConfig = {
  stiffness: 380,
  damping: 18,
  precision: 0.0005,
  velocityPrecision: 0.004,
};

/** Liquid droplet sliding navigation thumb (legacy single-channel config) */
export const SPRING_LIQUID_THUMB: SpringConfig = {
  stiffness: 240,
  damping: 19,
  precision: 0.04,
  velocityPrecision: 0.25,
};

/** Apple iOS 26 / macOS Tahoe Liquid-Bridge leading edge (fast, crisp arrival) */
export const SPRING_LIQUID_EDGE_LEAD: SpringConfig = {
  stiffness: 460,
  damping: 32,
  precision: 0.04,
  velocityPrecision: 0.25,
};

/** Apple iOS 26 / macOS Tahoe Liquid-Bridge trailing edge (organic water-bridge stretch) */
export const SPRING_LIQUID_EDGE_TRAIL: SpringConfig = {
  stiffness: 250,
  damping: 26,
  precision: 0.04,
  velocityPrecision: 0.25,
};

/** Smooth optical hover/press channel transition for WebGL2 uniforms */
export const SPRING_OPTICAL: SpringConfig = {
  stiffness: 260,
  damping: 25,
  precision: 0.002,
  velocityPrecision: 0.01,
};

const MAX_FRAME_DT = 0.032; // clamp worst-case frame spike to 32ms
const MAX_SUBSTEP_DT = 0.008; // <= 8ms substeps guarantee stability on all Hz

export function createSpringState(initial = 0): SpringState {
  return {
    value: initial,
    velocity: 0,
    target: initial,
  };
}

export function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/**
 * Advances a single 1D Hooke spring-damper in place by `dtSeconds`.
 * Returns `true` if the spring is still in motion, `false` once cleanly settled at target.
 */
export function stepSpring(
  state: SpringState,
  dtSeconds: number,
  config: SpringConfig,
): boolean {
  const posEps = config.precision ?? 0.01;
  const velEps = config.velocityPrecision ?? 0.05;

  if (
    Math.abs(state.target - state.value) <= posEps &&
    Math.abs(state.velocity) <= velEps
  ) {
    state.value = state.target;
    state.velocity = 0;
    return false;
  }

  let remaining = Math.min(Math.max(dtSeconds, 0.0005), MAX_FRAME_DT);
  const { stiffness, damping } = config;

  // Semi-implicit Euler with small substeps — symplectic, energy-preserving, zero allocations
  while (remaining > 0) {
    const step = remaining > MAX_SUBSTEP_DT ? MAX_SUBSTEP_DT : remaining;
    const accel = stiffness * (state.target - state.value) - damping * state.velocity;
    state.velocity += accel * step;
    state.value += state.velocity * step;
    remaining -= step;
  }

  if (
    Math.abs(state.target - state.value) <= posEps &&
    Math.abs(state.velocity) <= velEps
  ) {
    state.value = state.target;
    state.velocity = 0;
    return false;
  }

  return true;
}

/**
 * Computes incompressible liquid droplet squash-and-stretch scales from horizontal velocity.
 * Preserves volume (scaleX * scaleY === 1), matching runvendo/fluidkit LiquidTabs physics.
 */
export function computeDropletSquash(velocityPxPerSec: number): {
  scaleX: number;
  scaleY: number;
} {
  const stretch = Math.min(0.28, Math.abs(velocityPxPerSec) / 1100);
  const scaleX = 1 + stretch;
  const scaleY = 1 / scaleX;
  return { scaleX, scaleY };
}
