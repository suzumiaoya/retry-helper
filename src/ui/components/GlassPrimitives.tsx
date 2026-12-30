import React, {
  forwardRef,
  useCallback,
  useEffect,
  useId,
  useSyncExternalStore,
} from 'react';
import { createPortal } from 'react-dom';
import {
  AlertTriangle,
  CheckCircle2,
  Info,
  Loader2,
  X,
  XCircle,
} from 'lucide-react';
import type { BlockStatus, TaskPriority } from '@/core/types';

// ============================================================================
// Internal Class Helper
// ============================================================================

function cx(...classes: Array<string | false | null | undefined>): string {
  return classes.filter(Boolean).join(' ');
}

// ============================================================================
// Shared Visual Metadata Maps (FR-301 & Task Priority)
// ============================================================================

export type GlassBadgeVariant =
  | 'default'
  | 'info'
  | 'success'
  | 'warning'
  | 'danger'
  | 'purple';

export const BLOCK_STATUS_META: Record<
  BlockStatus,
  { label: string; badgeVariant: GlassBadgeVariant; blockClass: string }
> = {
  draft: {
    label: '待确认',
    badgeVariant: 'info',
    blockClass: 'lg-block-draft',
  },
  confirmed: {
    label: '已确认',
    badgeVariant: 'default',
    blockClass: 'lg-block-confirmed',
  },
  locked: {
    label: '已锁定',
    badgeVariant: 'purple',
    blockClass: 'lg-block-locked',
  },
  completed: {
    label: '已完成',
    badgeVariant: 'success',
    blockClass: 'lg-block-completed',
  },
  needs_review: {
    label: '需复核',
    badgeVariant: 'danger',
    blockClass: 'lg-block-needs-review',
  },
};

export const TASK_PRIORITY_META: Record<
  TaskPriority,
  { label: string; badgeVariant: GlassBadgeVariant }
> = {
  high: { label: '高优先级', badgeVariant: 'danger' },
  medium: { label: '中优先级', badgeVariant: 'warning' },
  low: { label: '低优先级', badgeVariant: 'default' },
};

// ============================================================================
// GlassCard (Crisp solid Apple content card — zero backdrop-filter per HIG)
// ============================================================================

export interface GlassCardProps
  extends Omit<React.HTMLAttributes<HTMLDivElement>, 'title'> {
  padding?: 'none' | 'sm' | 'md' | 'lg';
  /** Subtle extra elevation for sidebar containers (still solid per Apple HIG) */
  elevated?: boolean;
  interactive?: boolean;
  title?: React.ReactNode;
  subtitle?: React.ReactNode;
  headerAction?: React.ReactNode;
}

const CARD_PADDING: Record<NonNullable<GlassCardProps['padding']>, string> = {
  none: '',
  sm: 'p-3 sm:p-3.5',
  md: 'p-3.5 sm:p-4.5',
  lg: 'p-4 sm:p-6',
};

export const GlassCard = forwardRef<HTMLDivElement, GlassCardProps>(
  function GlassCard(
    {
      padding = 'md',
      elevated = false,
      interactive = false,
      title,
      subtitle,
      headerAction,
      className,
      children,
      ...rest
    },
    ref,
  ) {
    const hasHeader =
      title !== undefined ||
      subtitle !== undefined ||
      headerAction !== undefined;
    return (
      <div
        ref={ref}
        className={cx(
          'lg-card',
          elevated && 'shadow-[0_2px_10px_rgba(0,0,0,0.06)] dark:shadow-[0_4px_16px_rgba(0,0,0,0.42)]',
          interactive && 'lg-card-interactive cursor-pointer',
          CARD_PADDING[padding],
          className,
        )}
        {...rest}
      >
        {hasHeader && (
          <div className="mb-3.5 flex items-start justify-between gap-3">
            <div className="min-w-0">
              {title !== undefined && (
                <div className="truncate text-[15px] font-semibold tracking-tight lg-text-primary">
                  {title}
                </div>
              )}
              {subtitle !== undefined && (
                <div className="mt-0.5 text-xs leading-relaxed lg-text-muted">
                  {subtitle}
                </div>
              )}
            </div>
            {headerAction !== undefined && (
              <div className="shrink-0">{headerAction}</div>
            )}
          </div>
        )}
        {children}
      </div>
    );
  },
);

// ============================================================================
// GlassButton
// ============================================================================

export type GlassButtonVariant =
  | 'primary'
  | 'secondary'
  | 'ghost'
  | 'danger'
  | 'success';

export type GlassButtonSize = 'xs' | 'sm' | 'md' | 'lg';

export interface GlassButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: GlassButtonVariant;
  size?: GlassButtonSize;
  loading?: boolean;
  icon?: React.ReactNode;
  iconRight?: React.ReactNode;
  fullWidth?: boolean;
}

const BUTTON_VARIANT: Record<GlassButtonVariant, string> = {
  primary: 'lg-btn-primary',
  secondary: 'lg-btn-secondary',
  ghost: 'lg-btn-ghost',
  danger: 'lg-btn-danger',
  success: 'lg-btn-success',
};

const BUTTON_SIZE: Record<GlassButtonSize, string> = {
  xs: 'h-7 px-2.5 text-xs',
  sm: 'h-8 px-3 text-xs',
  md: 'h-9 px-4 text-sm',
  lg: 'h-10 px-5 text-sm',
};

export const GlassButton = forwardRef<HTMLButtonElement, GlassButtonProps>(
  function GlassButton(
    {
      variant = 'secondary',
      size = 'md',
      loading = false,
      icon,
      iconRight,
      fullWidth = false,
      type = 'button',
      disabled,
      className,
      children,
      ...rest
    },
    ref,
  ) {
    return (
      <button
        ref={ref}
        type={type}
        disabled={disabled || loading}
        className={cx(
          'lg-btn',
          BUTTON_VARIANT[variant],
          BUTTON_SIZE[size],
          fullWidth && 'w-full',
          className,
        )}
        {...rest}
      >
        {loading ? (
          <Loader2
            className="h-3.5 w-3.5 shrink-0 animate-spin"
            aria-hidden="true"
          />
        ) : (
          icon && <span className="inline-flex shrink-0 items-center">{icon}</span>
        )}
        {children !== undefined && <span>{children}</span>}
        {!loading && iconRight && (
          <span className="inline-flex shrink-0 items-center">{iconRight}</span>
        )}
      </button>
    );
  },
);

// ============================================================================
// GlassBadge
// ============================================================================

export interface GlassBadgeProps extends React.HTMLAttributes<HTMLSpanElement> {
  variant?: GlassBadgeVariant;
  size?: 'sm' | 'md';
  dot?: boolean;
  icon?: React.ReactNode;
}

const BADGE_VARIANT: Record<GlassBadgeVariant, string> = {
  default: 'lg-badge-default',
  info: 'lg-badge-info',
  success: 'lg-badge-success',
  warning: 'lg-badge-warning',
  danger: 'lg-badge-danger',
  purple: 'lg-badge-purple',
};

const BADGE_DOT_COLOR: Record<GlassBadgeVariant, string> = {
  default: 'bg-slate-400',
  info: 'bg-sky-500',
  success: 'bg-emerald-500',
  warning: 'bg-amber-500',
  danger: 'bg-rose-500',
  purple: 'bg-indigo-500',
};

export function GlassBadge({
  variant = 'default',
  size = 'sm',
  dot = false,
  icon,
  className,
  children,
  ...rest
}: GlassBadgeProps) {
  return (
    <span
      className={cx(
        'lg-badge',
        BADGE_VARIANT[variant],
        size === 'sm'
          ? 'px-2 py-0.5 text-[11px] leading-4'
          : 'px-2.5 py-0.5 text-xs leading-5',
        className,
      )}
      {...rest}
    >
      {dot && (
        <span
          className={cx(
            'h-1.5 w-1.5 shrink-0 rounded-full',
            BADGE_DOT_COLOR[variant],
          )}
          aria-hidden="true"
        />
      )}
      {icon && <span className="inline-flex shrink-0 items-center">{icon}</span>}
      {children}
    </span>
  );
}

// ============================================================================
// GlassInput
// ============================================================================

export interface GlassInputProps
  extends React.InputHTMLAttributes<HTMLInputElement> {
  label?: string;
  hint?: string;
  error?: string;
  leftIcon?: React.ReactNode;
  rightElement?: React.ReactNode;
  containerClassName?: string;
}

export const GlassInput = forwardRef<HTMLInputElement, GlassInputProps>(
  function GlassInput(
    {
      label,
      hint,
      error,
      leftIcon,
      rightElement,
      containerClassName,
      className,
      id,
      ...rest
    },
    ref,
  ) {
    const generatedId = useId();
    const inputId = id ?? generatedId;

    return (
      <div className={cx('flex flex-col gap-1', containerClassName)}>
        {label && (
          <label
            htmlFor={inputId}
            className="text-xs font-medium lg-text-secondary"
          >
            {label}
          </label>
        )}
        <div className="relative flex items-center">
          {leftIcon && (
            <span className="pointer-events-none absolute left-3 inline-flex items-center lg-text-muted">
              {leftIcon}
            </span>
          )}
          <input
            ref={ref}
            id={inputId}
            className={cx(
              'lg-input h-9 px-3',
              Boolean(leftIcon) && 'pl-9',
              Boolean(rightElement) && 'pr-9',
              Boolean(error) && 'lg-input-error',
              className,
            )}
            {...rest}
          />
          {rightElement && (
            <span className="absolute right-2 inline-flex items-center">
              {rightElement}
            </span>
          )}
        </div>
        {error ? (
          <span className="text-xs text-rose-600 dark:text-rose-400">
            {error}
          </span>
        ) : (
          hint && <span className="text-[11px] lg-text-muted">{hint}</span>
        )}
      </div>
    );
  },
);

// ============================================================================
// GlassSelect
// ============================================================================

export interface GlassSelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

export interface GlassSelectProps
  extends React.SelectHTMLAttributes<HTMLSelectElement> {
  label?: string;
  hint?: string;
  error?: string;
  options?: GlassSelectOption[];
  placeholder?: string;
  containerClassName?: string;
}

export const GlassSelect = forwardRef<HTMLSelectElement, GlassSelectProps>(
  function GlassSelect(
    {
      label,
      hint,
      error,
      options,
      placeholder,
      containerClassName,
      className,
      id,
      children,
      ...rest
    },
    ref,
  ) {
    const generatedId = useId();
    const selectId = id ?? generatedId;

    return (
      <div className={cx('flex flex-col gap-1', containerClassName)}>
        {label && (
          <label
            htmlFor={selectId}
            className="text-xs font-medium lg-text-secondary"
          >
            {label}
          </label>
        )}
        <select
          ref={ref}
          id={selectId}
          className={cx(
            'lg-input h-9 cursor-pointer px-3 pr-7',
            Boolean(error) && 'lg-input-error',
            className,
          )}
          {...rest}
        >
          {placeholder !== undefined && (
            <option value="">{placeholder}</option>
          )}
          {options
            ? options.map((opt) => (
                <option
                  key={opt.value}
                  value={opt.value}
                  disabled={opt.disabled}
                >
                  {opt.label}
                </option>
              ))
            : children}
        </select>
        {error ? (
          <span className="text-xs text-rose-600 dark:text-rose-400">
            {error}
          </span>
        ) : (
          hint && <span className="text-[11px] lg-text-muted">{hint}</span>
        )}
      </div>
    );
  },
);

// ============================================================================
// GlassTextarea
// ============================================================================

export interface GlassTextareaProps
  extends React.TextareaHTMLAttributes<HTMLTextAreaElement> {
  label?: string;
  hint?: string;
  error?: string;
  containerClassName?: string;
}

export const GlassTextarea = forwardRef<HTMLTextAreaElement, GlassTextareaProps>(
  function GlassTextarea(
    { label, hint, error, containerClassName, className, id, rows = 3, ...rest },
    ref,
  ) {
    const generatedId = useId();
    const textareaId = id ?? generatedId;

    return (
      <div className={cx('flex flex-col gap-1', containerClassName)}>
        {label && (
          <label
            htmlFor={textareaId}
            className="text-xs font-medium lg-text-secondary"
          >
            {label}
          </label>
        )}
        <textarea
          ref={ref}
          id={textareaId}
          rows={rows}
          className={cx(
            'lg-input lg-scroll resize-y px-3 py-2',
            Boolean(error) && 'lg-input-error',
            className,
          )}
          {...rest}
        />
        {error ? (
          <span className="text-xs text-rose-600 dark:text-rose-400">
            {error}
          </span>
        ) : (
          hint && <span className="text-[11px] lg-text-muted">{hint}</span>
        )}
      </div>
    );
  },
);

// ============================================================================
// GlassSwitch
// ============================================================================

export interface GlassSwitchProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label?: React.ReactNode;
  description?: string;
  disabled?: boolean;
  size?: 'sm' | 'md';
  id?: string;
  className?: string;
}

export function GlassSwitch({
  checked,
  onChange,
  label,
  description,
  disabled = false,
  size = 'md',
  id,
  className,
}: GlassSwitchProps) {
  const generatedId = useId();
  const switchId = id ?? generatedId;

  const trackSize = size === 'sm' ? 'h-5 w-9' : 'h-6 w-11';
  const thumbSize = size === 'sm' ? 'h-3.5 w-3.5' : 'h-4 w-4';
  const thumbTranslate =
    size === 'sm'
      ? checked
        ? 'translate-x-4'
        : 'translate-x-0.5'
      : checked
        ? 'translate-x-5'
        : 'translate-x-1';

  return (
    <div
      className={cx(
        'inline-flex items-center gap-2.5',
        disabled && 'opacity-55',
        className,
      )}
    >
      <button
        id={switchId}
        type="button"
        role="switch"
        aria-checked={checked}
        disabled={disabled}
        onClick={() => !disabled && onChange(!checked)}
        className={cx(
          'relative inline-flex shrink-0 cursor-pointer items-center rounded-full border transition-all duration-150 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-500 disabled:cursor-not-allowed',
          trackSize,
          checked
            ? 'border-transparent bg-[#34C759] dark:bg-[#30D158]'
            : 'border-black/10 bg-black/[0.14] dark:border-white/10 dark:bg-white/[0.18]',
        )}
      >
        <span
          className={cx(
            'pointer-events-none inline-block rounded-full bg-white shadow-sm transition-transform duration-150',
            thumbSize,
            thumbTranslate,
          )}
        />
      </button>
      {(label !== undefined || description !== undefined) && (
        <label
          htmlFor={switchId}
          className={cx(
            'flex flex-col select-none',
            disabled ? 'cursor-not-allowed' : 'cursor-pointer',
          )}
        >
          {label !== undefined && (
            <span className="text-sm font-medium lg-text-primary">{label}</span>
          )}
          {description !== undefined && (
            <span className="text-xs lg-text-muted">{description}</span>
          )}
        </label>
      )}
    </div>
  );
}

// ============================================================================
// Shared Overlay Hook (ESC key & Body Scroll Lock)
// ============================================================================

function useOverlayBehavior(
  open: boolean,
  onClose: () => void,
  closeOnEsc: boolean,
) {
  useEffect(() => {
    if (!open) return;

    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const handleKeyDown = (event: KeyboardEvent) => {
      if (closeOnEsc && event.key === 'Escape') {
        event.stopPropagation();
        onClose();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [open, onClose, closeOnEsc]);
}

// ============================================================================
// GlassModal (Real-time optical Liquid Glass dialog)
// ============================================================================

export type GlassModalSize = 'sm' | 'md' | 'lg' | 'xl';

export interface GlassModalProps {
  open: boolean;
  onClose: () => void;
  title?: React.ReactNode;
  subtitle?: React.ReactNode;
  size?: GlassModalSize;
  footer?: React.ReactNode;
  closeOnBackdrop?: boolean;
  closeOnEsc?: boolean;
  hideCloseButton?: boolean;
  className?: string;
  children?: React.ReactNode;
}

const MODAL_SIZE: Record<GlassModalSize, string> = {
  sm: 'max-w-md',
  md: 'max-w-xl',
  lg: 'max-w-3xl',
  xl: 'max-w-5xl',
};

export function GlassModal({
  open,
  onClose,
  title,
  subtitle,
  size = 'md',
  footer,
  closeOnBackdrop = true,
  closeOnEsc = true,
  hideCloseButton = false,
  className,
  children,
}: GlassModalProps) {
  useOverlayBehavior(open, onClose, closeOnEsc);
  const titleId = useId();

  if (!open || typeof document === 'undefined') return null;

  return createPortal(
    <div
      className="lg-scrim lg-animate-fade fixed inset-0 z-50 flex items-end justify-center p-0 backdrop-blur-[6px] sm:items-center sm:p-6"
      style={{ backgroundColor: 'var(--lg-backdrop-scrim)' }}
      onMouseDown={(e) => {
        if (closeOnBackdrop && e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={title ? titleId : undefined}
        className={cx(
          'lg-modal lg-animate-sheet-up sm:lg-animate-scale flex max-h-[88dvh] w-full flex-col overflow-hidden rounded-t-[26px] rounded-b-none sm:max-h-[88vh] sm:rounded-[24px]',
          MODAL_SIZE[size],
          className,
        )}
      >
        <div
          aria-hidden="true"
          className="mx-auto mt-2.5 mb-0.5 h-1 w-9 shrink-0 rounded-full bg-black/15 sm:hidden dark:bg-white/20"
        />
        {(title !== undefined || !hideCloseButton) && (
          <div className="lg-divider flex shrink-0 items-start justify-between gap-4 border-b px-4 py-3.5 sm:px-6 sm:py-4">
            <div className="min-w-0">
              {title !== undefined && (
                <h2
                  id={titleId}
                  className="text-base font-semibold tracking-tight leading-snug lg-text-primary"
                >
                  {title}
                </h2>
              )}
              {subtitle !== undefined && (
                <p className="mt-1 text-xs leading-relaxed lg-text-muted">
                  {subtitle}
                </p>
              )}
            </div>
            {!hideCloseButton && (
              <button
                type="button"
                onClick={onClose}
                aria-label="关闭弹窗"
                className="lg-btn lg-btn-ghost h-8 w-8 shrink-0 rounded-full p-0"
              >
                <X className="h-4 w-4" />
              </button>
            )}
          </div>
        )}

        <div className="lg-scroll flex-1 overflow-y-auto px-4 py-4 sm:px-6 sm:py-5">
          {children}
        </div>

        {footer !== undefined && (
          <div className="lg-divider flex shrink-0 items-center justify-end gap-2.5 border-t px-4 py-3.5 pb-[max(14px,env(safe-area-inset-bottom))] sm:px-6 sm:py-4">
            {footer}
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}

// ============================================================================
// GlassDrawer (Real-time optical Liquid Glass side inspector)
// ============================================================================

export interface GlassDrawerProps {
  open: boolean;
  onClose: () => void;
  title?: React.ReactNode;
  subtitle?: React.ReactNode;
  side?: 'left' | 'right';
  widthClass?: string;
  footer?: React.ReactNode;
  closeOnBackdrop?: boolean;
  closeOnEsc?: boolean;
  className?: string;
  children?: React.ReactNode;
}

export function GlassDrawer({
  open,
  onClose,
  title,
  subtitle,
  side = 'right',
  widthClass = 'w-full max-w-md',
  footer,
  closeOnBackdrop = true,
  closeOnEsc = true,
  className,
  children,
}: GlassDrawerProps) {
  useOverlayBehavior(open, onClose, closeOnEsc);
  const titleId = useId();

  if (!open || typeof document === 'undefined') return null;

  return createPortal(
    <div
      className={cx(
        'lg-scrim lg-animate-fade fixed inset-0 z-50 flex backdrop-blur-[6px]',
        side === 'right' ? 'justify-end' : 'justify-start',
      )}
      style={{ backgroundColor: 'var(--lg-backdrop-scrim)' }}
      onMouseDown={(e) => {
        if (closeOnBackdrop && e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={title ? titleId : undefined}
        className={cx(
          'lg-drawer flex h-full flex-col overflow-hidden',
          side === 'left'
            ? 'lg-drawer-left lg-animate-slide-left'
            : 'lg-animate-slide-right',
          widthClass,
          className,
        )}
      >
        <div className="lg-divider flex shrink-0 items-start justify-between gap-4 border-b px-6 py-4">
          <div className="min-w-0">
            {title !== undefined && (
              <h2
                id={titleId}
                className="text-base font-semibold tracking-tight leading-snug lg-text-primary"
              >
                {title}
              </h2>
            )}
            {subtitle !== undefined && (
              <p className="mt-0.5 text-xs leading-relaxed lg-text-muted">
                {subtitle}
              </p>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭抽屉"
            className="lg-btn lg-btn-ghost h-8 w-8 shrink-0 rounded-full p-0"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="lg-scroll flex-1 overflow-y-auto px-5 py-4">
          {children}
        </div>

        {footer !== undefined && (
          <div className="lg-divider flex shrink-0 items-center justify-end gap-2.5 border-t px-6 py-4">
            {footer}
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}

// ============================================================================
// ConfirmDialog (NFR-9: required for all destructive / overwrite actions)
// ============================================================================

export interface ConfirmDialogProps {
  open: boolean;
  onClose: () => void;
  onConfirm: () => void;
  title: string;
  description?: React.ReactNode;
  confirmText?: string;
  cancelText?: string;
  variant?: 'danger' | 'warning' | 'primary';
  loading?: boolean;
  children?: React.ReactNode;
}

export function ConfirmDialog({
  open,
  onClose,
  onConfirm,
  title,
  description,
  confirmText = '确认',
  cancelText = '取消',
  variant = 'danger',
  loading = false,
  children,
}: ConfirmDialogProps) {
  const iconNode =
    variant === 'danger' ? (
      <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl bg-rose-500/15 text-rose-600 dark:text-rose-400">
        <AlertTriangle className="h-5 w-5" />
      </div>
    ) : variant === 'warning' ? (
      <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl bg-amber-500/15 text-amber-600 dark:text-amber-400">
        <AlertTriangle className="h-5 w-5" />
      </div>
    ) : (
      <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl bg-blue-500/15 text-blue-600 dark:text-blue-400">
        <Info className="h-5 w-5" />
      </div>
    );

  return (
    <GlassModal
      open={open}
      onClose={onClose}
      size="sm"
      title={title}
      footer={
        <>
          <GlassButton variant="secondary" onClick={onClose} disabled={loading}>
            {cancelText}
          </GlassButton>
          <GlassButton
            variant={variant === 'danger' ? 'danger' : 'primary'}
            onClick={onConfirm}
            loading={loading}
          >
            {confirmText}
          </GlassButton>
        </>
      }
    >
      <div className="flex items-start gap-3.5">
        {iconNode}
        <div className="min-w-0 flex-1 space-y-2 text-sm lg-text-secondary">
          {description && <div className="leading-relaxed">{description}</div>}
          {children}
        </div>
      </div>
    </GlassModal>
  );
}

// ============================================================================
// Toast System (Compact Translucent Glass Pill — Max 2, Inline Undo Action)
// ============================================================================

export type ToastVariant = 'info' | 'success' | 'warning' | 'error';

export interface ToastAction {
  label: string;
  onClick: () => void;
}

export interface ToastItem {
  id: string;
  message: string;
  title?: string;
  variant: ToastVariant;
  durationMs?: number;
  action?: ToastAction;
}

export interface ToastInput {
  message: string;
  title?: string;
  variant?: ToastVariant;
  durationMs?: number;
  action?: ToastAction;
}

type ToastListener = () => void;

interface ToastTimerEntry {
  timer: ReturnType<typeof setTimeout> | null;
  startedAt: number;
  remainingMs: number;
}

const toastListeners = new Set<ToastListener>();
let toastList: ToastItem[] = [];
const toastTimers = new Map<string, ToastTimerEntry>();
let toastCounter = 0;

function emitToastChange() {
  toastListeners.forEach((listener) => listener());
}

function subscribeToasts(listener: ToastListener): () => void {
  toastListeners.add(listener);
  return () => {
    toastListeners.delete(listener);
  };
}

function getToastSnapshot(): ToastItem[] {
  return toastList;
}

function scheduleToastTimer(id: string, durationMs: number): void {
  const existing = toastTimers.get(id);
  if (existing?.timer) {
    clearTimeout(existing.timer);
  }
  if (durationMs <= 0) {
    toastTimers.delete(id);
    return;
  }
  const timer = setTimeout(() => {
    dismissToast(id);
  }, durationMs);
  toastTimers.set(id, {
    timer,
    startedAt: Date.now(),
    remainingMs: durationMs,
  });
}

function pauseToastTimer(id: string): void {
  const entry = toastTimers.get(id);
  if (!entry || !entry.timer) return;
  clearTimeout(entry.timer);
  const elapsed = Date.now() - entry.startedAt;
  entry.timer = null;
  entry.remainingMs = Math.max(600, entry.remainingMs - elapsed);
}

function resumeToastTimer(id: string): void {
  const entry = toastTimers.get(id);
  if (!entry || entry.timer) return;
  scheduleToastTimer(id, entry.remainingMs);
}

export function dismissToast(id: string): void {
  const entry = toastTimers.get(id);
  if (entry?.timer) {
    clearTimeout(entry.timer);
  }
  toastTimers.delete(id);
  const next = toastList.filter((item) => item.id !== id);
  if (next.length !== toastList.length) {
    toastList = next;
    emitToastChange();
  }
}

export function clearAllToasts(): void {
  toastTimers.forEach((entry) => {
    if (entry.timer) clearTimeout(entry.timer);
  });
  toastTimers.clear();
  if (toastList.length > 0) {
    toastList = [];
    emitToastChange();
  }
}

export function pushToast(input: ToastInput | string): string {
  const normalized: ToastInput =
    typeof input === 'string' ? { message: input } : input;
  const id = `lg-toast-${++toastCounter}`;
  const defaultDuration = normalized.action ? 4200 : 2800;
  const durationMs = normalized.durationMs ?? defaultDuration;
  const item: ToastItem = {
    id,
    message: normalized.message,
    title: normalized.title,
    variant: normalized.variant ?? 'info',
    durationMs,
    action: normalized.action,
  };

  // Keep at most 2 visible toasts so notifications remain calm and unobtrusive
  const evicted = toastList.slice(0, Math.max(0, toastList.length - 1));
  for (const old of evicted) {
    const oldEntry = toastTimers.get(old.id);
    if (oldEntry?.timer) {
      clearTimeout(oldEntry.timer);
    }
    toastTimers.delete(old.id);
  }
  toastList = [...toastList.slice(-1), item];
  emitToastChange();

  if (durationMs > 0) {
    scheduleToastTimer(id, durationMs);
  }

  return id;
}

/** Imperative toast helper usable anywhere in React components or store callbacks */
export const toast = {
  show: pushToast,
  info: (message: string, title?: string, durationMs?: number) =>
    pushToast({ message, title, variant: 'info', durationMs: durationMs ?? 2800 }),
  success: (message: string, title?: string, durationMs?: number) =>
    pushToast({ message, title, variant: 'success', durationMs: durationMs ?? 2800 }),
  warning: (message: string, title?: string, durationMs?: number) =>
    pushToast({ message, title, variant: 'warning', durationMs: durationMs ?? 2800 }),
  error: (message: string, title?: string, durationMs?: number) =>
    pushToast({ message, title, variant: 'error', durationMs: durationMs ?? 3600 }),
  withUndo: (
    message: string,
    onUndo: () => void,
    options?: {
      title?: string;
      variant?: ToastVariant;
      durationMs?: number;
      actionLabel?: string;
    },
  ) =>
    pushToast({
      message,
      title: options?.title,
      variant: options?.variant ?? 'success',
      durationMs: options?.durationMs ?? 4200,
      action: {
        label: options?.actionLabel ?? '撤销',
        onClick: onUndo,
      },
    }),
  dismiss: dismissToast,
  clear: clearAllToasts,
};

export function useToast() {
  const toasts = useSyncExternalStore(
    subscribeToasts,
    getToastSnapshot,
    getToastSnapshot,
  );

  const addToast = useCallback(
    (input: ToastInput | string) => pushToast(input),
    [],
  );
  const removeToast = useCallback((id: string) => dismissToast(id), []);
  const clearToasts = useCallback(() => clearAllToasts(), []);

  return {
    toasts,
    addToast,
    removeToast,
    clearToasts,
    toast,
  };
}

export interface ToastContainerProps {
  /** Optional controlled toast list; omit to automatically render global useToast/toast store */
  toasts?: ToastItem[];
  onDismiss?: (id: string) => void;
  className?: string;
}

const TOAST_ICON: Record<ToastVariant, React.ReactNode> = {
  info: <Info className="h-3.5 w-3.5 shrink-0 text-sky-500" />,
  success: <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-500" />,
  warning: <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-500" />,
  error: <XCircle className="h-3.5 w-3.5 shrink-0 text-rose-500" />,
};

export function ToastContainer({
  toasts: controlledToasts,
  onDismiss,
  className,
}: ToastContainerProps = {}) {
  const subscribedToasts = useSyncExternalStore(
    subscribeToasts,
    getToastSnapshot,
    getToastSnapshot,
  );

  const items = (controlledToasts ?? subscribedToasts).slice(-2);
  const handleDismiss = onDismiss ?? dismissToast;

  if (items.length === 0 || typeof document === 'undefined') return null;

  return createPortal(
    <div
      role="region"
      aria-label="通知提示"
      aria-live="polite"
      className={cx(
        'pointer-events-none fixed inset-x-3 top-auto bottom-[calc(74px+env(safe-area-inset-bottom))] z-[60] flex flex-col-reverse items-center gap-2 md:inset-x-auto md:right-4 md:bottom-4 md:left-auto md:max-w-sm md:items-end',
        className,
      )}
    >
      {items.map((item) => (
        <div
          key={item.id}
          role="status"
          onPointerEnter={(e) => {
            if (e.pointerType === 'mouse') pauseToastTimer(item.id);
          }}
          onPointerLeave={(e) => {
            if (e.pointerType === 'mouse') resumeToastTimer(item.id);
          }}
          onFocusCapture={() => pauseToastTimer(item.id)}
          onBlurCapture={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
              resumeToastTimer(item.id);
            }
          }}
          className={cx(
            'lg-toast-pill lg-animate-toast-up pointer-events-auto inline-flex max-w-full items-center gap-2 px-3.5 py-2 text-xs',
            item.title || item.message.length > 26
              ? 'rounded-2xl'
              : 'rounded-full',
          )}
        >
          <span>{TOAST_ICON[item.variant]}</span>
          <div className="min-w-0 flex-1">
            {item.title && (
              <div className="font-semibold leading-snug lg-text-primary">
                {item.title}
              </div>
            )}
            <div className="break-words leading-snug font-medium lg-text-primary">
              {item.message}
            </div>
          </div>
          {item.action && (
            <button
              type="button"
              onClick={() => {
                const actionFn = item.action?.onClick;
                handleDismiss(item.id);
                actionFn?.();
              }}
              className="shrink-0 cursor-pointer rounded-full bg-[#007AFF]/12 px-2.5 py-0.5 text-[11px] font-semibold text-[#0066D6] transition-colors hover:bg-[#007AFF]/20 dark:bg-[#0A84FF]/22 dark:text-[#66B2FF] dark:hover:bg-[#0A84FF]/32"
            >
              {item.action.label}
            </button>
          )}
          <button
            type="button"
            onClick={() => handleDismiss(item.id)}
            aria-label="关闭通知"
            className="lg-btn lg-btn-ghost -mr-1 h-5 w-5 shrink-0 rounded-full p-0 opacity-70 hover:opacity-100"
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      ))}
    </div>,
    document.body,
  );
}
