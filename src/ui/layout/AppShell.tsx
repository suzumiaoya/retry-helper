import React, {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  AlertTriangle,
  BookOpen,
  CalendarDays,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Contrast,
  Download,
  Image as ImageIcon,
  Import,
  ListTodo,
  Moon,
  MoreHorizontal,
  PanelLeft,
  Radio,
  RefreshCw,
  Settings,
  SlidersHorizontal,
  Sparkles,
  Sun,
  Undo2,
  Wand2,
} from 'lucide-react';
import {
  getDateForWeekAndDay,
  getWeekNumberForDate,
} from '@/core/dateUtils';
import { resolveAiBrand } from '@/core/ai/brandResolver';
import { isTauriRuntime } from '@/services/storage';
import type { AppUpdateInfo } from '@/services/updater';
import { useAppStore } from '@/store/useAppStore';
import { AiAdjustmentBar } from '@/ui/ai/AiAdjustmentBar';
import { ProviderBrandIcon } from '@/ui/ai/ProviderBrandIcon';
import { CalendarSidebar } from '@/ui/calendar/CalendarSidebar';
import { WeekCalendarView } from '@/ui/calendar/WeekCalendarView';
import {
  ConfirmDialog,
  GlassButton,
  GlassDrawer,
  ToastContainer,
  toast,
} from '@/ui/components/GlassPrimitives';
import { LiquidGlassSurface } from '@/ui/components/LiquidGlassLens';
import {
  SPRING_LIQUID_EDGE_LEAD,
  SPRING_LIQUID_EDGE_TRAIL,
  createSpringState,
  prefersReducedMotion,
  stepSpring,
} from '@/ui/components/springPhysics';
import { WebGLLiquidGlassCanvas } from '@/ui/components/WebGLLiquidGlassCanvas';
import type { SettingsSection } from '@/ui/settings/SettingsView';

const loadPendingPlanModal = () =>
  import('@/ui/ai/PendingPlanModal').then((m) => ({
    default: m.PendingPlanModal,
  }));
const loadImportWizardModal = () =>
  import('@/ui/import/ImportWizardModal').then((m) => ({
    default: m.ImportWizardModal,
  }));
const loadConstraintsDrawer = () =>
  import('@/ui/settings/ConstraintsDrawer').then((m) => ({
    default: m.ConstraintsDrawer,
  }));
const loadSettingsView = () =>
  import('@/ui/settings/SettingsView').then((m) => ({
    default: m.SettingsView,
  }));
const loadStudyCardsView = () =>
  import('@/ui/study/StudyCardsView').then((m) => ({
    default: m.StudyCardsView,
  }));
const loadTaskPanel = () =>
  import('@/ui/tasks/TaskPanel').then((m) => ({
    default: m.TaskPanel,
  }));
const loadUpdatePromptModal = () =>
  import('@/ui/components/UpdatePromptModal').then((m) => ({
    default: m.UpdatePromptModal,
  }));

const PendingPlanModal = lazy(loadPendingPlanModal);
const ImportWizardModal = lazy(loadImportWizardModal);
const ConstraintsDrawer = lazy(loadConstraintsDrawer);
const SettingsView = lazy(loadSettingsView);
const StudyCardsView = lazy(loadStudyCardsView);
const TaskPanel = lazy(loadTaskPanel);
const UpdatePromptModal = lazy(loadUpdatePromptModal);

type ActiveTab = 'calendar' | 'tasks' | 'study' | 'settings';

function prefetchTabChunk(tab: ActiveTab): void {
  if (tab === 'tasks') void loadTaskPanel();
  else if (tab === 'study') void loadStudyCardsView();
  else if (tab === 'settings') void loadSettingsView();
}

function TabLoadingFallback(): React.JSX.Element {
  return (
    <div className="flex min-h-[240px] w-full items-center justify-center py-16">
      <div className="lg-tile flex items-center gap-2.5 rounded-full px-4 py-2 text-xs font-medium lg-text-secondary">
        <span className="h-2 w-2 animate-pulse rounded-full bg-[#007AFF] dark:bg-[#0A84FF]" />
        <span>加载视图中…</span>
      </div>
    </div>
  );
}

const TAB_ORDER: readonly ActiveTab[] = ['calendar', 'tasks', 'study', 'settings'];

function formatShortMonthDay(d: Date): string {
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

export function AppShell() {
  const hydrated = useAppStore((s) => s.hydrated);
  const settings = useAppStore((s) => s.settings);
  const tasks = useAppStore((s) => s.tasks);
  const snapshots = useAppStore((s) => s.snapshots);
  const pendingPlan = useAppStore((s) => s.pendingPlan);
  const hasPendingAiPlan = useAppStore((s) => s.pendingAiPlan !== null);
  const llmConfig = useAppStore((s) => s.llmConfig);
  const uiPreferences = useAppStore((s) => s.uiPreferences);
  const corruptBackupRaw = useAppStore((s) => s.corruptBackupRaw);
  const storageQuotaWarning = useAppStore((s) => s.storageQuotaWarning);

  const aiBrand = useMemo(() => resolveAiBrand(llmConfig), [llmConfig]);
  const [hasParkedAiDraft, setHasParkedAiDraft] = useState(false);
  const [availableUpdate, setAvailableUpdate] = useState<AppUpdateInfo | null>(
    null,
  );
  const autoUpdateCheckedRef = useRef(false);

  useEffect(() => {
    const onOpenUpdate = (ev: Event) => {
      const detail = (ev as CustomEvent<AppUpdateInfo>).detail;
      if (detail) {
        setAvailableUpdate(detail);
      }
    };
    const onDraftStatus = (ev: Event) => {
      const detail = (ev as CustomEvent<{ hasDraft?: boolean }>).detail;
      setHasParkedAiDraft(Boolean(detail?.hasDraft));
    };
    window.addEventListener('smart-schedule:open-update-modal', onOpenUpdate);
    window.addEventListener('smart-schedule:ai-draft-status', onDraftStatus);
    return () => {
      window.removeEventListener(
        'smart-schedule:open-update-modal',
        onOpenUpdate,
      );
      window.removeEventListener(
        'smart-schedule:ai-draft-status',
        onDraftStatus,
      );
    };
  }, []);

  // Silent startup update check for native Desktop / Android clients (delayed 3.5s, zero cold-boot overhead)
  useEffect(() => {
    if (
      !hydrated ||
      autoUpdateCheckedRef.current ||
      !isTauriRuntime() ||
      uiPreferences.autoCheckUpdates === false
    ) {
      return;
    }
    autoUpdateCheckedRef.current = true;
    const skippedVersion = uiPreferences.skippedUpdateVersion;
    const timer = window.setTimeout(() => {
      void import('@/services/updater')
        .then(({ checkForAppUpdate }) => checkForAppUpdate())
        .then((res) => {
          if (
            res.ok &&
            res.info.hasUpdate &&
            res.info.latestVersion !== skippedVersion
          ) {
            setAvailableUpdate(res.info);
          }
        })
        .catch(() => {
          // Silent background check never surfaces errors to user
        });
    }, 3500);
    return () => window.clearTimeout(timer);
  }, [
    hydrated,
    uiPreferences.autoCheckUpdates,
    uiPreferences.skippedUpdateVersion,
  ]);

  const generatePlan = useAppStore((s) => s.generatePlan);
  const previewFullWeekReschedule = useAppStore((s) => s.previewFullWeekReschedule);
  const undoLastSnapshot = useAppStore((s) => s.undoLastSnapshot);
  const loadDemoData = useAppStore((s) => s.loadDemoData);
  const updateLlmConfig = useAppStore((s) => s.updateLlmConfig);
  const setUiPreferences = useAppStore((s) => s.setUiPreferences);
  const dismissCorruptBackupNotice = useAppStore((s) => s.dismissCorruptBackupNotice);
  const dismissStorageQuotaWarning = useAppStore((s) => s.dismissStorageQuotaWarning);

  const derivedCurrentWeek = useMemo(() => {
    if (settings.currentWeekOverride != null && settings.currentWeekOverride > 0) {
      return settings.currentWeekOverride;
    }
    try {
      const w = getWeekNumberForDate(new Date(), settings.termStartDate);
      return w >= 1 && w <= 30 ? w : Math.max(1, settings.currentWeek);
    } catch {
      return Math.max(1, settings.currentWeek);
    }
  }, [settings.currentWeekOverride, settings.termStartDate, settings.currentWeek]);

  const [tabState, setTabState] = useState<{
    tab: ActiveTab;
    dir: -1 | 0 | 1;
  }>({ tab: 'calendar', dir: 0 });
  const activeTab = tabState.tab;
  const tabTransitionDir = tabState.dir;

  const setActiveTab = useCallback((nextTab: ActiveTab) => {
    setTabState((prev) => {
      if (prev.tab === nextTab) return prev;
      const prevIdx = TAB_ORDER.indexOf(prev.tab);
      const nextIdx = TAB_ORDER.indexOf(nextTab);
      return {
        tab: nextTab,
        dir: nextIdx > prevIdx ? 1 : -1,
      };
    });
  }, []);
  const [requestedSettingsSection, setRequestedSettingsSection] = useState<{
    section: SettingsSection;
    nonce: number;
  } | null>(null);
  const [selectedWeek, setSelectedWeek] = useState<number>(derivedCurrentWeek);
  const [importOpen, setImportOpen] = useState(false);
  const [constraintsOpen, setConstraintsOpen] = useState(false);
  const [taskDrawerOpen, setTaskDrawerOpen] = useState(false);
  const [tabletSidebarOpen, setTabletSidebarOpen] = useState(false);
  const [demoConfirmOpen, setDemoConfirmOpen] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [weekPickerOpen, setWeekPickerOpen] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth >= 1280 : true,
  );
  const [hiddenCourseIds, setHiddenCourseIds] = useState<string[]>([]);

  const handleToggleCourseVisibility = useCallback((courseId: string) => {
    setHiddenCourseIds((prev) =>
      prev.includes(courseId)
        ? prev.filter((id) => id !== courseId)
        : [...prev, courseId],
    );
  }, []);

  const handleResetCourseVisibility = useCallback(() => {
    setHiddenCourseIds([]);
  }, []);

  const handleOpenImport = useCallback(() => setImportOpen(true), []);
  const handleCloseImport = useCallback(() => setImportOpen(false), []);
  const handleOpenConstraints = useCallback(() => setConstraintsOpen(true), []);
  const handleCloseConstraints = useCallback(() => setConstraintsOpen(false), []);
  const handleOpenTasksDrawer = useCallback(() => setTaskDrawerOpen(true), []);
  const handleNavigateToCalendar = useCallback(() => setActiveTab('calendar'), [setActiveTab]);

  const handleToggleWorkbenchSidebar = useCallback(() => {
    if (typeof window !== 'undefined' && window.innerWidth < 1024) {
      setTabletSidebarOpen((v) => !v);
      return;
    }
    setSidebarOpen((v) => !v);
  }, []);

  const desktopMoreMenuRef = useRef<HTMLDivElement>(null);
  const mobileMoreMenuRef = useRef<HTMLDivElement>(null);
  const mobileWeekPickerRef = useRef<HTMLDivElement>(null);
  const navTrackRef = useRef<HTMLDivElement>(null);
  const navThumbRef = useRef<HTMLSpanElement>(null);
  const tabButtonRefs = useRef<Record<ActiveTab, HTMLButtonElement | null>>({
    calendar: null,
    tasks: null,
    study: null,
    settings: null,
  });
  const activeTabRef = useRef<ActiveTab>(activeTab);
  activeTabRef.current = activeTab;
  const prevTrackWidthRef = useRef<number | null>(null);
  const navThumbSpringRef = useRef({
    left: createSpringState(0),
    right: createSpringState(0),
    direction: 'right' as 'left' | 'right',
    initialized: false,
    rafId: null as number | null,
    lastMs: 0,
  });
  const [webglFallback, setWebglFallback] = useState(false);

  const wallpaperMode = uiPreferences.wallpaperMode ?? 'clean';
  const customWallpaperSrc =
    uiPreferences.customWallpaperDataUrl ||
    uiPreferences.customWallpaperUrl ||
    null;
  const wallpaperBlur = Math.max(
    0,
    Math.min(20, Math.round(uiPreferences.wallpaperBlur ?? 0)),
  );
  const wallpaperDim = Math.max(
    0,
    Math.min(60, Math.round(uiPreferences.wallpaperDim ?? 10)),
  );
  const showCustomWallpaper =
    uiPreferences.visualStyle !== 'high-contrast' &&
    wallpaperMode === 'custom' &&
    Boolean(customWallpaperSrc);

  // Sync data-wallpaper attribute on <html>
  useEffect(() => {
    document.documentElement.dataset.wallpaper = wallpaperMode;
  }, [wallpaperMode]);

  useEffect(() => {
    setSelectedWeek(derivedCurrentWeek);
  }, [derivedCurrentWeek]);

  // Close "more" popover and mobile week picker on outside click or Escape
  useEffect(() => {
    if (!moreMenuOpen && !weekPickerOpen) return;
    const handlePointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (moreMenuOpen) {
        const inDesktop = desktopMoreMenuRef.current?.contains(target) ?? false;
        const inMobile = mobileMoreMenuRef.current?.contains(target) ?? false;
        if (!inDesktop && !inMobile) {
          setMoreMenuOpen(false);
        }
      }
      if (weekPickerOpen) {
        const inWeekPicker =
          mobileWeekPickerRef.current?.contains(target) ?? false;
        if (!inWeekPicker) {
          setWeekPickerOpen(false);
        }
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setMoreMenuOpen(false);
        setWeekPickerOpen(false);
      }
    };
    window.addEventListener('mousedown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('mousedown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [moreMenuOpen, weekPickerOpen]);

  const { weekMonthLabel, weekRangeLabel } = useMemo(() => {
    try {
      const mon = getDateForWeekAndDay(settings.termStartDate, selectedWeek, 1);
      const sun = getDateForWeekAndDay(settings.termStartDate, selectedWeek, 7);
      const mMon = mon.getMonth() + 1;
      const mSun = sun.getMonth() + 1;
      return {
        weekMonthLabel: mMon === mSun ? `${mMon}月` : `${mMon}–${mSun}月`,
        weekRangeLabel: `${formatShortMonthDay(mon)}–${formatShortMonthDay(sun)}`,
      };
    } catch {
      return { weekMonthLabel: '', weekRangeLabel: '' };
    }
  }, [settings.termStartDate, selectedWeek]);

  const activeTaskCount = useMemo(
    () =>
      tasks.filter(
        (t) =>
          !t.isContainer &&
          t.status !== 'completed' &&
          t.status !== 'abandoned',
      ).length,
    [tasks],
  );

  const overdueCount = useMemo(
    () => tasks.filter((t) => !t.isContainer && t.status === 'overdue').length,
    [tasks],
  );

  // Dual-Edge Hooke Spring-Damper Liquid-Bridge Nav Thumb (60-240Hz, ZERO React setState!)
  // Leading edge races ahead while trailing edge stretches organically like a water bridge,
  // preserving 100% undistorted height, crisp circular ends, and zero capsule overshoot.
  const syncNavThumbTarget = useCallback((animate: boolean) => {
    const spring = navThumbSpringRef.current;
    const btn = tabButtonRefs.current[activeTabRef.current];
    if (!btn) return;

    const applyThumbDom = (
      leftEdge: number,
      rightEdge: number,
      speedPxPerSec: number,
      visible: boolean,
    ) => {
      const thumbEl = navThumbRef.current;
      if (!thumbEl) return;
      const trackWidth = navTrackRef.current?.offsetWidth ?? 0;
      const clampedLeft = Math.max(0, leftEdge);
      const clampedRight =
        trackWidth > 0 ? Math.min(trackWidth, rightEdge) : rightEdge;
      const width = Math.max(24, clampedRight - clampedLeft);
      const left =
        trackWidth > 0
          ? Math.min(clampedLeft, Math.max(0, trackWidth - width))
          : clampedLeft;
      const moving = Math.min(1, speedPxPerSec / 900);

      thumbEl.style.transform = `translate3d(${left.toFixed(2)}px, 0, 0)`;
      thumbEl.style.width = `${width.toFixed(2)}px`;
      thumbEl.style.setProperty('--lg-thumb-moving', moving.toFixed(3));
      thumbEl.style.opacity = visible ? '1' : '0';
    };

    const startThumbLoop = () => {
      if (spring.rafId !== null) return;
      spring.lastMs = performance.now();

      const tick = (now: number) => {
        spring.rafId = null;
        const dt = (now - spring.lastMs) / 1000;
        spring.lastMs = now;

        const leftConfig =
          spring.direction === 'left'
            ? SPRING_LIQUID_EDGE_LEAD
            : SPRING_LIQUID_EDGE_TRAIL;
        const rightConfig =
          spring.direction === 'right'
            ? SPRING_LIQUID_EDGE_LEAD
            : SPRING_LIQUID_EDGE_TRAIL;

        const ml = stepSpring(spring.left, dt, leftConfig);
        const mr = stepSpring(spring.right, dt, rightConfig);
        const speed =
          ml || mr
            ? Math.max(
                Math.abs(spring.left.velocity),
                Math.abs(spring.right.velocity),
              )
            : 0;

        applyThumbDom(spring.left.value, spring.right.value, speed, true);

        if (ml || mr) {
          spring.rafId = requestAnimationFrame(tick);
        }
      };

      spring.rafId = requestAnimationFrame(tick);
    };

    const targetLeft = btn.offsetLeft;
    const targetRight = targetLeft + btn.offsetWidth;

    if (!spring.initialized || !animate || prefersReducedMotion()) {
      if (spring.rafId !== null) {
        cancelAnimationFrame(spring.rafId);
        spring.rafId = null;
      }
      spring.initialized = true;
      spring.left.value = targetLeft;
      spring.left.target = targetLeft;
      spring.left.velocity = 0;
      spring.right.value = targetRight;
      spring.right.target = targetRight;
      spring.right.velocity = 0;
      applyThumbDom(targetLeft, targetRight, 0, true);
      return;
    }

    if (targetLeft > spring.left.value + 0.5) {
      spring.direction = 'right';
    } else if (targetLeft < spring.left.value - 0.5) {
      spring.direction = 'left';
    }
    spring.left.target = targetLeft;
    spring.right.target = targetRight;
    startThumbLoop();
  }, []);

  useLayoutEffect(() => {
    syncNavThumbTarget(navThumbSpringRef.current.initialized);
  }, [activeTab, overdueCount, syncNavThumbTarget]);

  // Observe nav track resize ONLY once on mount (never re-created on tab click,
  // avoiding Chromium's immediate Frame-1 ResizeObserver callback killing the spring!)
  useEffect(() => {
    const track = navTrackRef.current;
    if (!track || typeof ResizeObserver === 'undefined') return;
    prevTrackWidthRef.current = track.offsetWidth;

    const observer = new ResizeObserver(() => {
      const nextWidth = track.offsetWidth;
      const prevWidth = prevTrackWidthRef.current;
      if (prevWidth === null || Math.abs(nextWidth - prevWidth) < 2) {
        prevTrackWidthRef.current = nextWidth;
        return;
      }
      prevTrackWidthRef.current = nextWidth;
      // If currently mid-glide, update target smoothly; otherwise snap on layout resize
      syncNavThumbTarget(navThumbSpringRef.current.rafId !== null);
    });
    observer.observe(track);
    return () => {
      observer.disconnect();
    };
  }, [syncNavThumbTarget]);

  useEffect(() => {
    return () => {
      const spring = navThumbSpringRef.current;
      if (spring.rafId !== null) {
        cancelAnimationFrame(spring.rafId);
        spring.rafId = null;
      }
    };
  }, []);

  const handlePlanButtonClick = useCallback(() => {
    if (pendingPlan) {
      if (activeTab !== 'calendar') {
        setActiveTab('calendar');
      }
      window.dispatchEvent(new CustomEvent('smart-schedule:open-pending-plan'));
      toast.info('请在待确认方案栏中查看对比并确认生效');
      return;
    }

    const schedulable = tasks.filter(
      (t) =>
        !t.isContainer &&
        t.status !== 'completed' &&
        t.status !== 'abandoned' &&
        t.status !== 'overdue',
    );
    if (schedulable.length === 0) {
      toast.info('当前暂无待排程任务，请先添加任务或加载示例课表');
      return;
    }

    const result = generatePlan();
    if (result.infeasible.length > 0) {
      toast.warning(
        `方案已生成，有 ${result.infeasible.length} 项任务未能排入，请查看详情`,
      );
    } else {
      toast.success('排程方案已生成，请核对后确认生效');
    }
  }, [activeTab, generatePlan, pendingPlan, setActiveTab, tasks]);

  const handleFullWeekReschedule = () => {
    setMoreMenuOpen(false);
    try {
      const monday = getDateForWeekAndDay(settings.termStartDate, selectedWeek, 1);
      previewFullWeekReschedule(monday);
      setActiveTab('calendar');
      toast.info(`已生成第 ${selectedWeek} 周整周重排方案，请核对后确认`);
    } catch {
      toast.error('无法计算当前周起始日期');
    }
  };

  const handleUndo = () => {
    const res = undoLastSnapshot();
    if (res.ok) {
      toast.success(
        res.triggerAction ? `已撤销：${res.triggerAction}` : '已撤销上一步修改',
      );
    } else {
      toast.info(res.error ?? '暂无可撤销操作');
    }
  };

  const handleDownloadCorruptRaw = () => {
    if (!corruptBackupRaw) return;
    const blob = new Blob([corruptBackupRaw], {
      type: 'text/plain;charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'smart-schedule-corrupt-state.txt';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const toggleTheme = () => {
    const next = uiPreferences.theme === 'light' ? 'dark' : 'light';
    setUiPreferences({ theme: next });
    toast.info(next === 'dark' ? '已切换至深色外观' : '已切换至浅色外观');
  };

  const toggleVisualStyle = () => {
    const next =
      uiPreferences.visualStyle === 'liquid-glass'
        ? 'high-contrast'
        : 'liquid-glass';
    setUiPreferences({ visualStyle: next });
    toast.info(
      next === 'high-contrast'
        ? '已切换至清晰高对比模式（适配教室投影仪）'
        : '已切换至 Liquid Glass 液态玻璃风格',
    );
  };

  const toggleReplayMode = async () => {
    const next = !llmConfig.replayMode;
    await updateLlmConfig({ replayMode: next });
    toast.info(
      next
        ? '已开启回放模式（离线零网络请求）'
        : '已关闭回放模式（恢复真实接口）',
    );
  };

  const navItems: Array<{
    id: ActiveTab;
    label: string;
    icon: React.ReactNode;
    hasAlertDot?: boolean;
  }> = [
    { id: 'calendar', label: '日程', icon: <CalendarDays className="h-[18px] w-[18px]" /> },
    {
      id: 'tasks',
      label: '任务',
      icon: <ListTodo className="h-[18px] w-[18px]" />,
      hasAlertDot: overdueCount > 0,
    },
    { id: 'study', label: '学习', icon: <BookOpen className="h-[18px] w-[18px]" /> },
    { id: 'settings', label: '设置', icon: <Settings className="h-[18px] w-[18px]" /> },
  ];

  const activeTabIndex = Math.max(0, TAB_ORDER.indexOf(activeTab));

  const renderMoreMenuPopover = (isMobileMenu = false) => (
    <div
      role="menu"
      className="lg-popover lg-animate-popover absolute right-0 top-full z-50 mt-2.5 w-60 max-w-[calc(100vw-24px)] p-1.5"
    >
      {isMobileMenu && (
        <>
          <button
            type="button"
            role="menuitem"
            disabled={snapshots.length === 0}
            onClick={() => {
              setMoreMenuOpen(false);
              handleUndo();
            }}
            className="lg-menu-item disabled:cursor-not-allowed disabled:opacity-45"
          >
            <span className="flex items-center gap-2.5">
              <Undo2 className="h-4 w-4 text-[#007AFF] dark:text-[#0A84FF]" />
              <span>撤销上一步</span>
            </span>
            {snapshots.length > 0 ? (
              <span className="rounded-full bg-[#007AFF]/14 px-1.5 py-0.5 text-[10px] font-semibold tabular-nums text-[#0066D6] dark:bg-[#0A84FF]/24 dark:text-[#66B2FF]">
                {snapshots.length}
              </span>
            ) : (
              <span className="text-[11px] lg-text-muted">无记录</span>
            )}
          </button>

          <div className="lg-divider my-1.5 border-t" />
        </>
      )}

      <button
        type="button"
        role="menuitem"
        onMouseEnter={() => void loadImportWizardModal()}
        onFocus={() => void loadImportWizardModal()}
        onClick={() => {
          setMoreMenuOpen(false);
          setImportOpen(true);
        }}
        className="lg-menu-item"
      >
        <span className="flex items-center gap-2.5">
          <Import className="h-4 w-4 text-[#007AFF] dark:text-[#0A84FF]" />
          <span>导入课表</span>
        </span>
        <span className="text-[11px] lg-text-muted">ICS / Excel / CSV</span>
      </button>

      <button
        type="button"
        role="menuitem"
        onMouseEnter={() => void loadConstraintsDrawer()}
        onFocus={() => void loadConstraintsDrawer()}
        onClick={() => {
          setMoreMenuOpen(false);
          setConstraintsOpen(true);
        }}
        className="lg-menu-item"
      >
        <span className="flex items-center gap-2.5">
          <SlidersHorizontal className="h-4 w-4 text-[#5856D6] dark:text-[#7D7AFF]" />
          <span>排程约束</span>
        </span>
      </button>

      <button
        type="button"
        role="menuitem"
        onClick={() => {
          setMoreMenuOpen(false);
          setTaskDrawerOpen(true);
        }}
        className="lg-menu-item hidden md:flex"
      >
        <span className="flex items-center gap-2.5">
          <ListTodo className="h-4 w-4 text-[#34C759] dark:text-[#30D158]" />
          <span>任务侧栏</span>
        </span>
        {activeTaskCount > 0 && (
          <span className="rounded-full bg-[#007AFF]/12 px-1.5 py-0.5 text-[10px] font-semibold text-[#0066D6] dark:bg-[#0A84FF]/22 dark:text-[#66B2FF]">
            {activeTaskCount}
          </span>
        )}
      </button>

      <button
        type="button"
        role="menuitem"
        onClick={handleFullWeekReschedule}
        className="lg-menu-item"
      >
        <span className="flex items-center gap-2.5">
          <RefreshCw className="h-4 w-4 text-[#007AFF] dark:text-[#0A84FF]" />
          <span>整周重排</span>
        </span>
        <span className="text-[11px] lg-text-muted">第 {selectedWeek} 周</span>
      </button>

      <div className="lg-divider my-1.5 border-t" />

      <button
        type="button"
        role="menuitem"
        onClick={() => {
          toggleTheme();
        }}
        className="lg-menu-item"
      >
        <span className="flex items-center gap-2.5">
          {uiPreferences.theme === 'dark' ? (
            <Sun className="h-4 w-4 text-[#FF9F0A]" />
          ) : (
            <Moon className="h-4 w-4 text-[#6E6E73]" />
          )}
          <span>浅色 / 深色</span>
        </span>
        <span className="text-[11px] lg-text-muted">
          {uiPreferences.theme === 'dark' ? '深色' : '浅色'}
        </span>
      </button>

      <button
        type="button"
        role="menuitem"
        onClick={() => {
          toggleVisualStyle();
        }}
        className="lg-menu-item"
      >
        <span className="flex items-center gap-2.5">
          <Contrast className="h-4 w-4 text-[#AF52DE]" />
          <span>液态玻璃 / 高对比</span>
        </span>
        <span className="text-[11px] lg-text-muted">
          {uiPreferences.visualStyle === 'high-contrast' ? '高对比' : '玻璃'}
        </span>
      </button>

      <button
        type="button"
        role="menuitem"
        onClick={() => {
          setMoreMenuOpen(false);
          setRequestedSettingsSection({
            section: 'appearance',
            nonce: Date.now(),
          });
          setActiveTab('settings');
        }}
        className="lg-menu-item"
      >
        <span className="flex items-center gap-2.5">
          <ImageIcon className="h-4 w-4 text-[#007AFF] dark:text-[#0A84FF]" />
          <span>切换/自定义背景…</span>
        </span>
        <span className="text-[11px] lg-text-muted">
          {wallpaperMode === 'custom'
            ? '自定义'
            : wallpaperMode === 'tahoe'
              ? '山脊'
              : '纯净'}
        </span>
      </button>

      {/* Quiet Demo Tools Section */}
      <div className="lg-divider my-1.5 border-t" />
      <div className="px-3 pt-1 pb-0.5 text-[10px] font-medium tracking-wide lg-text-muted">
        演示工具
      </div>

      <button
        type="button"
        role="menuitem"
        onClick={() => {
          setMoreMenuOpen(false);
          setDemoConfirmOpen(true);
        }}
        className="lg-menu-item"
      >
        <span className="flex items-center gap-2.5">
          <Sparkles className="h-4 w-4 text-[#007AFF] dark:text-[#0A84FF]" />
          <span>加载示例课表</span>
        </span>
      </button>

      <button
        type="button"
        role="menuitem"
        onClick={() => void toggleReplayMode()}
        className="lg-menu-item"
      >
        <span className="flex items-center gap-2.5">
          <Radio className="h-4 w-4 text-[#FF9500]" />
          <span>回放模式开关</span>
        </span>
        <span
          className={`inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] font-semibold ${
            llmConfig.replayMode
              ? 'bg-[#34C759]/18 text-[#1C7C34] dark:text-[#6DE28A]'
              : 'bg-black/[0.06] lg-text-muted dark:bg-white/[0.08]'
          }`}
        >
          {llmConfig.replayMode && <Check className="h-2.5 w-2.5" />}
          {llmConfig.replayMode ? '开启' : '关闭'}
        </span>
      </button>
    </div>
  );

  const isCalendarTab = activeTab === 'calendar';
  const hasNoticeBanner = Boolean(corruptBackupRaw || storageQuotaWarning);
  const tabEnterClass =
    tabTransitionDir > 0
      ? 'lg-tab-enter-right'
      : tabTransitionDir < 0
        ? 'lg-tab-enter-left'
        : '';

  return (
    <div className="lg-app-viewport relative flex w-full max-w-[100vw] flex-col overflow-hidden">
      {/* True GPU-Accelerated WebGL2 Liquid Glass & Dynamic Wallpaper Canvas */}
      <WebGLLiquidGlassCanvas onFallbackChange={setWebglFallback} />

      {/* Graceful DOM Fallback for Custom Wallpaper ONLY if WebGL2 unavailable or CORS-tainted */}
      {webglFallback && showCustomWallpaper && customWallpaperSrc && (
        <div
          aria-hidden="true"
          className="pointer-events-none fixed inset-0 z-0 overflow-hidden"
        >
          <div
            className="absolute bg-cover bg-center bg-no-repeat transition-[filter] duration-200"
            style={{
              inset: wallpaperBlur > 0 ? `-${wallpaperBlur + 8}px` : '0px',
              backgroundImage: `url("${customWallpaperSrc.replace(/["\\]/g, '\\$&')}")`,
              filter: wallpaperBlur > 0 ? `blur(${wallpaperBlur}px)` : undefined,
            }}
          />
          {wallpaperDim > 0 && (
            <div
              className="absolute inset-0 transition-colors duration-200"
              style={{
                backgroundColor: `rgba(0, 0, 0, ${(wallpaperDim / 100).toFixed(2)})`,
              }}
            />
          )}
        </div>
      )}

      {/* iOS 26 Mobile Top Floating Liquid Glass Bar (< 768px): 4 Large h-8 Touch Controls */}
      <header className="lg-mobile-header pointer-events-none fixed inset-x-0 z-30 md:hidden">
        <LiquidGlassSurface
          radius="pill"
          className="pointer-events-auto h-[46px] w-full"
          contentClassName="justify-between gap-2 px-2.5"
        >
          {/* Left: Week Selector Popover (第X周 ▾) + 今 on Calendar, or Brand on other tabs */}
          {isCalendarTab ? (
            <div className="flex min-w-0 items-center gap-1.5">
              <div ref={mobileWeekPickerRef} className="relative">
                <button
                  type="button"
                  aria-label="选择周次"
                  aria-expanded={weekPickerOpen}
                  onClick={() => {
                    setMoreMenuOpen(false);
                    setWeekPickerOpen((v) => !v);
                  }}
                  className="lg-btn lg-btn-ghost h-8 shrink-0 gap-1 px-2.5 text-[13px] font-semibold tracking-tight whitespace-nowrap tabular-nums lg-text-primary"
                >
                  <span>第{selectedWeek}周</span>
                  <ChevronDown
                    className={`h-3.5 w-3.5 opacity-75 transition-transform duration-150 ${
                      weekPickerOpen ? 'rotate-180' : ''
                    }`}
                  />
                </button>

                {weekPickerOpen && (
                  <div
                    role="dialog"
                    aria-label="选择周次"
                    className="lg-popover lg-animate-scale absolute left-0 top-full z-50 mt-2.5 w-[264px] max-w-[calc(100vw-24px)] p-3"
                  >
                    <div className="mb-2 flex items-center justify-between px-0.5">
                      <span className="text-xs font-semibold lg-text-primary">
                        切换周次
                      </span>
                      <span className="text-[11px] tabular-nums lg-text-muted">
                        当前第 {derivedCurrentWeek} 周
                      </span>
                    </div>
                    <div className="grid grid-cols-5 gap-1.5">
                      {Array.from({ length: 20 }, (_, i) => i + 1).map((w) => {
                        const isSelected = w === selectedWeek;
                        const isCurrent = w === derivedCurrentWeek;
                        return (
                          <button
                            key={w}
                            type="button"
                            onClick={() => {
                              setSelectedWeek(w);
                              setWeekPickerOpen(false);
                            }}
                            aria-label={`第 ${w} 周`}
                            aria-pressed={isSelected}
                            className={`relative flex h-8 cursor-pointer items-center justify-center rounded-xl text-xs font-semibold tabular-nums transition-all ${
                              isSelected
                                ? 'bg-[#007AFF] text-white shadow-[0_2px_8px_rgba(0,122,255,0.4)] dark:bg-[#0A84FF]'
                                : isCurrent
                                  ? 'border border-[#007AFF]/45 bg-[#007AFF]/10 text-[#0066D6] dark:border-[#0A84FF]/50 dark:bg-[#0A84FF]/18 dark:text-[#66B2FF]'
                                  : 'bg-black/[0.04] lg-text-primary hover:bg-black/[0.08] dark:bg-white/[0.06] dark:hover:bg-white/[0.12]'
                            }`}
                          >
                            {w}
                            {isCurrent && !isSelected && (
                              <span
                                aria-hidden="true"
                                className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-[#FF3B30] dark:bg-[#FF453A]"
                              />
                            )}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>

              <button
                type="button"
                onClick={() => {
                  setWeekPickerOpen(false);
                  setSelectedWeek(derivedCurrentWeek);
                  window.dispatchEvent(new CustomEvent('smart-schedule:jump-today'));
                }}
                aria-label="回到今天"
                className={`lg-btn h-8 shrink-0 px-3 text-[12px] font-semibold ${
                  selectedWeek === derivedCurrentWeek
                    ? 'lg-btn-ghost lg-text-secondary'
                    : 'lg-btn-secondary'
                }`}
              >
                今
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setActiveTab('calendar')}
              className="flex min-w-0 cursor-pointer items-center gap-2 pl-0.5"
            >
              <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[#007AFF] text-white shadow-[inset_0_1px_0.5px_rgba(255,255,255,0.5),0_2px_8px_rgba(0,122,255,0.4)] dark:bg-[#0A84FF]">
                <CalendarDays className="h-3.5 w-3.5" />
              </span>
              <span className="truncate text-[13px] font-semibold tracking-tight lg-text-primary">
                智能课表
              </span>
            </button>
          )}

          {/* Right: Compact h-8 Touch Targets (AI + 排程 + ···) */}
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() =>
                window.dispatchEvent(
                  new CustomEvent('smart-schedule:open-ai-copilot'),
                )
              }
              aria-label={`打开统一 AI 助手（${aiBrand.label}）`}
              title={`AI 助手 · ${aiBrand.label}`}
              className="lg-btn lg-btn-secondary relative h-8 shrink-0 gap-1 px-2.5 text-[12px] font-semibold"
            >
              <ProviderBrandIcon brand={aiBrand.id} size={14} />
              <span>AI</span>
              {hasParkedAiDraft && (
                <span
                  aria-label="有未完成的 AI 追问草稿"
                  className="absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full bg-[#FF9500] ring-2 ring-white/80 dark:ring-[#1c1c1e]"
                />
              )}
            </button>

            <GlassButton
              size="sm"
              variant="primary"
              icon={
                pendingPlan ? (
                  <span className="relative flex h-2 w-2">
                    <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-white opacity-80" />
                    <span className="relative inline-flex h-2 w-2 rounded-full bg-white" />
                  </span>
                ) : (
                  <Wand2 className="h-3.5 w-3.5" />
                )
              }
              onClick={handlePlanButtonClick}
              className={`h-8 px-2.5 text-[12px] ${
                pendingPlan
                  ? 'shadow-[0_0_16px_-2px_rgba(0,122,255,0.65)]'
                  : ''
              }`}
            >
              {pendingPlan ? '待确认' : '排程'}
            </GlassButton>

            <div ref={mobileMoreMenuRef} className="relative">
              <button
                type="button"
                aria-label="更多操作"
                aria-expanded={moreMenuOpen}
                aria-haspopup="menu"
                onClick={() => {
                  setWeekPickerOpen(false);
                  setMoreMenuOpen((v) => !v);
                }}
                className="lg-btn lg-btn-ghost relative h-8 w-8 shrink-0 p-0"
              >
                <MoreHorizontal className="h-4 w-4" />
                {llmConfig.replayMode && (
                  <span
                    aria-hidden="true"
                    className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-[#FF9500]"
                  />
                )}
              </button>
              {moreMenuOpen && renderMoreMenuPopover(true)}
            </div>
          </div>
        </LiquidGlassSurface>
      </header>

      {/* Floating Apple macOS Tahoe Liquid Glass Top Navigation Islands (Desktop >= 768px) */}
      <header className="pointer-events-none fixed inset-x-0 top-3 z-30 hidden px-4 md:block">
        <div className="mx-auto grid max-w-[1880px] grid-cols-[1fr_auto_1fr] items-center gap-3">
          {/* Left Floating Liquid Glass Island: Brand Mark + Sidebar Toggle + Inline Week Navigator */}
          <LiquidGlassSurface
            radius="pill"
            className="pointer-events-auto h-[44px] min-w-0 max-w-full shrink-0 justify-self-start"
            contentClassName="gap-1.5 px-2"
          >
            <button
              type="button"
              onClick={() => setActiveTab('calendar')}
              title="智能课表 · Smart Schedule"
              className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-full bg-[#007AFF] text-white shadow-[inset_0_1px_0.5px_rgba(255,255,255,0.5),0_2px_8px_rgba(0,122,255,0.4)] transition-transform active:scale-95 dark:bg-[#0A84FF]"
            >
              <CalendarDays className="h-3.5 w-3.5" />
            </button>

            {isCalendarTab && (
              <button
                type="button"
                aria-label={
                  sidebarOpen || tabletSidebarOpen
                    ? '收起工作台侧栏'
                    : '展开工作台侧栏'
                }
                aria-pressed={sidebarOpen || tabletSidebarOpen}
                title={
                  sidebarOpen || tabletSidebarOpen
                    ? '收起工作台侧栏'
                    : '展开工作台侧栏'
                }
                onClick={handleToggleWorkbenchSidebar}
                className={`lg-btn inline-flex h-7 w-7 shrink-0 p-0 ${
                  sidebarOpen || tabletSidebarOpen
                    ? 'lg-btn-secondary'
                    : 'lg-btn-ghost'
                }`}
              >
                <PanelLeft className="h-3.5 w-3.5" />
              </button>
            )}

            {isCalendarTab ? (
              <div className="flex min-w-0 items-center gap-0.5 pr-1">
                <button
                  type="button"
                  aria-label="上一周"
                  disabled={selectedWeek <= 1}
                  onClick={() => setSelectedWeek((w) => Math.max(1, w - 1))}
                  className="lg-btn lg-btn-ghost h-7 w-7 shrink-0 p-0"
                >
                  <ChevronLeft className="h-4 w-4" />
                </button>
                <span
                  title={weekRangeLabel ? `第 ${selectedWeek} 周 (${weekRangeLabel})` : undefined}
                  className="truncate px-0.5 text-[13px] font-semibold tracking-tight tabular-nums lg-text-primary"
                >
                  第 {selectedWeek} 周
                  {weekMonthLabel && (
                    <span className="ml-1 hidden font-medium lg-text-secondary lg:inline">
                      · {weekMonthLabel}
                    </span>
                  )}
                </span>
                <button
                  type="button"
                  aria-label="下一周"
                  disabled={selectedWeek >= 30}
                  onClick={() => setSelectedWeek((w) => Math.min(30, w + 1))}
                  className="lg-btn lg-btn-ghost h-7 w-7 shrink-0 p-0"
                >
                  <ChevronRight className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  onClick={() => setSelectedWeek(derivedCurrentWeek)}
                  className={`lg-btn ml-0.5 h-6 shrink-0 px-2.5 text-[11px] font-medium transition-opacity ${
                    selectedWeek === derivedCurrentWeek
                      ? 'lg-btn-ghost lg-text-secondary opacity-90 hover:opacity-100'
                      : 'lg-btn-secondary'
                  }`}
                >
                  今天
                </button>
              </div>
            ) : (
              <span className="truncate pr-2.5 text-[13px] font-semibold tracking-tight lg-text-primary">
                智能课表
              </span>
            )}
          </LiquidGlassSurface>

          {/* Center Floating Liquid Glass Segmented Pill: 日程 · 任务 · 学习 · 设置 */}
          <LiquidGlassSurface
            as="nav"
            aria-label="主导航"
            radius="pill"
            className="pointer-events-auto h-[44px] shrink-0 justify-self-center"
            contentClassName="p-1"
          >
            <div
              ref={navTrackRef}
              className="relative flex h-full items-center gap-0.5 overflow-hidden rounded-full"
            >
              {/* Dual-Edge Hooke Spring-Damper Liquid-Bridge Active Thumb */}
              <span
                ref={navThumbRef}
                aria-hidden="true"
                className="lg-nav-sliding-thumb"
                style={{ opacity: 0 }}
              >
                <span className="lg-nav-sliding-thumb-lens lg-nav-pill-active" />
              </span>

              {navItems.map((item) => {
                const active = activeTab === item.id;
                return (
                  <button
                    key={item.id}
                    ref={(node) => {
                      tabButtonRefs.current[item.id] = node;
                    }}
                    type="button"
                    aria-current={active ? 'page' : undefined}
                    onMouseEnter={() => prefetchTabChunk(item.id)}
                    onFocus={() => prefetchTabChunk(item.id)}
                    onClick={() => setActiveTab(item.id)}
                    className={`relative z-10 flex h-full cursor-pointer items-center gap-1.5 rounded-full px-3.5 text-[13px] transition-colors duration-150 sm:px-4 ${
                      active
                        ? 'lg-nav-tab-active-text font-semibold'
                        : 'font-medium lg-text-secondary hover:bg-black/[0.04] dark:hover:bg-white/[0.08]'
                    }`}
                  >
                    <span>{item.label}</span>
                    {item.hasAlertDot && (
                      <span
                        className="h-1.5 w-1.5 rounded-full bg-[#FF3B30] dark:bg-[#FF453A]"
                        aria-label="存在已延期任务"
                      />
                    )}
                  </button>
                );
              })}
            </div>
          </LiquidGlassSurface>

          {/* Right Floating Liquid Glass Island: AI · ⌘K + 排程 + 撤销 + ··· */}
          <LiquidGlassSurface
            radius="pill"
            className="pointer-events-auto h-[44px] shrink-0 justify-self-end"
            contentClassName="gap-1.5 px-2"
          >
            {/* 0. Unified AI Copilot Trigger (AI · ⌘K) */}
            <button
              type="button"
              onClick={() =>
                window.dispatchEvent(
                  new CustomEvent('smart-schedule:open-ai-copilot'),
                )
              }
              title={`打开统一 AI Copilot · ${aiBrand.label}（⌘K / Ctrl+K）`}
              aria-label={`打开统一 AI Copilot（${aiBrand.label}）`}
              className="lg-btn lg-btn-secondary relative h-8 shrink-0 gap-1.5 px-2.5 text-xs font-semibold"
            >
              <ProviderBrandIcon brand={aiBrand.id} size={14} />
              <span>AI</span>
              <kbd className="hidden rounded border border-black/10 bg-black/[0.05] px-1 py-0.2 font-sans text-[10px] font-semibold lg-text-muted lg:inline dark:border-white/15 dark:bg-white/[0.10]">
                ⌘K
              </kbd>
              {hasParkedAiDraft && (
                <span
                  aria-label="有未完成的 AI 追问草稿"
                  className="absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full bg-[#FF9500] ring-2 ring-white/80 dark:ring-[#1c1c1e]"
                />
              )}
            </button>

            {/* 1. Crisp Apple Blue Primary Button: 排程 / 待确认方案 */}
            <GlassButton
              size="sm"
              variant="primary"
              icon={
                pendingPlan ? (
                  <span className="relative flex h-2 w-2">
                    <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-white opacity-80" />
                    <span className="relative inline-flex h-2 w-2 rounded-full bg-white" />
                  </span>
                ) : (
                  <Wand2 className="h-3.5 w-3.5" />
                )
              }
              onClick={handlePlanButtonClick}
              className={
                pendingPlan
                  ? 'shadow-[0_0_16px_-2px_rgba(0,122,255,0.65)]'
                  : undefined
              }
            >
              {pendingPlan ? '待确认方案' : '排程'}
            </GlassButton>

            {/* 2. Undo Icon Button */}
            <button
              type="button"
              disabled={snapshots.length === 0}
              onClick={handleUndo}
              title={
                snapshots.length > 0
                  ? `撤销上一步（可撤销 ${snapshots.length} 步）`
                  : '撤销上一步'
              }
              aria-label="撤销上一步"
              className="lg-btn lg-btn-ghost relative h-8 w-8 shrink-0 p-0"
            >
              <Undo2 className="h-3.5 w-3.5" />
              {snapshots.length > 0 && (
                <span className="absolute -top-0.5 -right-0.5 flex h-4 min-w-[16px] items-center justify-center rounded-full bg-[#007AFF] px-1 text-[9px] font-bold text-white shadow-xs dark:bg-[#0A84FF]">
                  {snapshots.length}
                </span>
              )}
            </button>

            {/* Quiet Replay dot badge tucked gently beside ··· ONLY when ON */}
            {llmConfig.replayMode && (
              <button
                type="button"
                onClick={() => setActiveTab('settings')}
                title="回放模式已开启（离线零网络请求），点击查看设置"
                className="lg-badge lg-badge-default hidden h-6 cursor-pointer items-center gap-1.5 px-2 text-[11px] xl:inline-flex"
              >
                <span className="h-1.5 w-1.5 rounded-full bg-[#FF9500]" />
                <span>回放</span>
              </button>
            )}

            {/* 3. More Menu Trigger & macOS Popover */}
            <div ref={desktopMoreMenuRef} className="relative">
              <button
                type="button"
                aria-label="更多操作"
                aria-expanded={moreMenuOpen}
                aria-haspopup="menu"
                onClick={() => setMoreMenuOpen((v) => !v)}
                className="lg-btn lg-btn-ghost h-8 w-8 shrink-0 p-0"
              >
                <MoreHorizontal className="h-4 w-4" />
              </button>

              {moreMenuOpen && renderMoreMenuPopover()}
            </div>
          </LiquidGlassSurface>
        </div>
      </header>

      {/* Corrupt Storage or Quota Alert Notices (FR-601, NFR-6) */}
      {hasNoticeBanner && (
        <div className="lg-mobile-notice-offset pointer-events-none fixed inset-x-0 z-25 mx-auto flex w-full max-w-[1440px] flex-col gap-2 px-3 md:top-[68px] md:px-4">
          {corruptBackupRaw && (
            <div className="lg-glass pointer-events-auto flex flex-wrap items-center justify-between gap-2 rounded-2xl border-rose-500/45 px-4 py-2 text-xs text-rose-800 dark:text-rose-200">
              <div className="flex items-center gap-2">
                <AlertTriangle className="h-4 w-4 shrink-0 text-rose-600 dark:text-rose-400" />
                <span>
                  检测到上次本地保存的 JSON 数据已损坏，系统已以空状态安全启动并保留原始损坏快照供排查。
                </span>
              </div>
              <div className="flex items-center gap-2">
                <GlassButton
                  size="xs"
                  variant="secondary"
                  icon={<Download className="h-3 w-3" />}
                  onClick={handleDownloadCorruptRaw}
                >
                  下载原始损坏文件
                </GlassButton>
                <GlassButton
                  size="xs"
                  variant="ghost"
                  onClick={dismissCorruptBackupNotice}
                >
                  忽略
                </GlassButton>
              </div>
            </div>
          )}

          {storageQuotaWarning && (
            <div className="lg-glass pointer-events-auto flex flex-wrap items-center justify-between gap-2 rounded-2xl border-amber-500/45 px-4 py-2 text-xs text-amber-900 dark:text-amber-200">
              <div className="flex items-center gap-2">
                <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
                <span>{storageQuotaWarning}</span>
              </div>
              <GlassButton
                size="xs"
                variant="ghost"
                onClick={dismissStorageQuotaWarning}
              >
                知道了
              </GlassButton>
            </div>
          )}
        </div>
      )}

      {/* Main Content Area — Full-Bleed Edge-to-Edge Passing Underneath Floating Glass */}
      <main
        className={
          isCalendarTab
            ? 'relative z-10 min-h-0 flex-1 w-full overflow-hidden'
            : 'lg-scroll relative z-10 min-h-0 flex-1 w-full overflow-y-auto overflow-x-hidden'
        }
      >
        {isCalendarTab && (
          <div key="calendar" className={`relative h-full w-full ${tabEnterClass}`}>
            {sidebarOpen && (
              <CalendarSidebar
                selectedWeek={selectedWeek}
                onSelectWeek={setSelectedWeek}
                hiddenCourseIds={hiddenCourseIds}
                onToggleCourseVisibility={handleToggleCourseVisibility}
                onResetCourseVisibility={handleResetCourseVisibility}
                onOpenTasksDrawer={handleOpenTasksDrawer}
                onTriggerSchedule={handlePlanButtonClick}
              />
            )}

            <WeekCalendarView
              selectedWeek={selectedWeek}
              onChangeWeek={setSelectedWeek}
              onOpenImport={handleOpenImport}
              onOpenConstraints={handleOpenConstraints}
              onOpenTasksDrawer={handleOpenTasksDrawer}
              sidebarOpen={sidebarOpen}
              hiddenCourseIds={hiddenCourseIds}
            />
          </div>
        )}

        {activeTab === 'tasks' && (
          <div
            key="tasks"
            className={`lg-mobile-tab-content mx-auto flex w-full max-w-[1680px] flex-col px-3 sm:px-6 md:pt-[76px] md:pb-12 ${tabEnterClass}`}
          >
            <div className="mx-auto w-full max-w-[1200px]">
              <Suspense fallback={<TabLoadingFallback />}>
                <TaskPanel onNavigateToCalendar={handleNavigateToCalendar} />
              </Suspense>
            </div>
          </div>
        )}

        {activeTab === 'study' && (
          <div
            key="study"
            className={`lg-mobile-tab-content mx-auto flex w-full max-w-[1680px] flex-col px-3 sm:px-6 md:pt-[76px] md:pb-12 ${tabEnterClass}`}
          >
            <Suspense fallback={<TabLoadingFallback />}>
              <StudyCardsView onNavigateToCalendar={handleNavigateToCalendar} />
            </Suspense>
          </div>
        )}

        {activeTab === 'settings' && (
          <div
            key="settings"
            className={`lg-mobile-tab-content mx-auto flex w-full max-w-[1680px] flex-col px-3 sm:px-6 md:pt-[76px] md:pb-12 ${tabEnterClass}`}
          >
            <Suspense fallback={<TabLoadingFallback />}>
              <SettingsView requestedSection={requestedSettingsSection} />
            </Suspense>
          </div>
        )}
      </main>

      {/* iOS 26 Floating Liquid Glass Bottom Tab Bar (< 768px) */}
      <div className="lg-mobile-tabbar pointer-events-none fixed z-40 h-[56px] md:hidden">
        <LiquidGlassSurface
          as="nav"
          aria-label="底部导航"
          variant="spotlight"
          radius="pill"
          className="lg-mobile-tabbar-surface pointer-events-auto h-full w-full"
          contentClassName="p-1"
        >
          <div className="relative grid h-full w-full grid-cols-4 items-center">
            {/* Smooth Sliding Active Glass Indicator */}
            <span
              aria-hidden="true"
              className="pointer-events-none absolute inset-y-0 left-0 w-1/4 p-0.5 transition-transform duration-300 ease-[cubic-bezier(0.22,1.12,0.36,1)]"
              style={{
                transform: `translate3d(${activeTabIndex * 100}%, 0, 0)`,
              }}
            >
              <span className="lg-nav-pill-active block h-full w-full rounded-full" />
            </span>

            {navItems.map((item) => {
              const active = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  aria-current={active ? 'page' : undefined}
                  onClick={() => setActiveTab(item.id)}
                  className={`relative z-10 flex h-full cursor-pointer flex-col items-center justify-center gap-0.5 rounded-full transition-colors duration-150 ${
                    active
                      ? 'lg-mobile-tab-active font-semibold'
                      : 'font-medium lg-text-secondary'
                  }`}
                >
                  <span className="relative inline-flex items-center justify-center">
                    {item.icon}
                    {item.hasAlertDot && (
                      <span
                        className="absolute -top-0.5 -right-1.5 h-2 w-2 rounded-full bg-[#FF3B30] ring-2 ring-white/80 dark:bg-[#FF453A] dark:ring-[#1c1c1e]"
                        aria-label="存在已延期任务"
                      />
                    )}
                    {!item.hasAlertDot &&
                      item.id === 'tasks' &&
                      activeTaskCount > 0 && (
                        <span className="absolute -top-1 -right-2.5 flex h-3.5 min-w-[14px] items-center justify-center rounded-full bg-[#007AFF] px-0.5 text-[8.5px] font-bold text-white dark:bg-[#0A84FF]">
                          {activeTaskCount > 9 ? '9+' : activeTaskCount}
                        </span>
                      )}
                  </span>
                  <span className="text-[10px] leading-none">{item.label}</span>
                </button>
              );
            })}
          </div>
        </LiquidGlassSurface>
      </div>

      {/* Tablet Dual-Mode Workbench Drawer (768~1023px via PanelLeft) */}
      <GlassDrawer
        open={tabletSidebarOpen}
        onClose={() => setTabletSidebarOpen(false)}
        side="left"
        widthClass="w-full max-w-[340px]"
        title="工作台侧栏"
        subtitle="待排任务队列、迷你月历与课程显示过滤"
      >
        {tabletSidebarOpen && (
          <CalendarSidebar
            embedded
            selectedWeek={selectedWeek}
            onSelectWeek={(w) => {
              setSelectedWeek(w);
              setTabletSidebarOpen(false);
            }}
            hiddenCourseIds={hiddenCourseIds}
            onToggleCourseVisibility={handleToggleCourseVisibility}
            onResetCourseVisibility={handleResetCourseVisibility}
            onOpenTasksDrawer={() => {
              setTabletSidebarOpen(false);
              setTaskDrawerOpen(true);
            }}
            onTriggerSchedule={() => {
              setTabletSidebarOpen(false);
              handlePlanButtonClick();
            }}
          />
        )}
      </GlassDrawer>

      {/* Spacious On-Demand Task Drawer (440px) */}
      <GlassDrawer
        open={taskDrawerOpen}
        onClose={() => setTaskDrawerOpen(false)}
        side="right"
        widthClass="w-full max-w-[440px]"
        title="任务池"
        subtitle="快速新建任务、AI 拆解或查看待排与已延期事项"
      >
        {taskDrawerOpen && (
          <Suspense fallback={<TabLoadingFallback />}>
            <TaskPanel
              compact
              onNavigateToCalendar={() => {
                setTaskDrawerOpen(false);
                setActiveTab('calendar');
              }}
            />
          </Suspense>
        )}
      </GlassDrawer>

      {/* Global Overlays */}
      <AiAdjustmentBar onApplied={handleNavigateToCalendar} />
      {(pendingPlan !== null || hasPendingAiPlan) && (
        <Suspense fallback={null}>
          <PendingPlanModal onOpenConstraints={handleOpenConstraints} />
        </Suspense>
      )}
      {importOpen && (
        <Suspense fallback={null}>
          <ImportWizardModal
            open={importOpen}
            onClose={handleCloseImport}
          />
        </Suspense>
      )}
      {constraintsOpen && (
        <Suspense fallback={null}>
          <ConstraintsDrawer
            open={constraintsOpen}
            onClose={handleCloseConstraints}
          />
        </Suspense>
      )}
      {availableUpdate && (
        <Suspense fallback={null}>
          <UpdatePromptModal
            update={availableUpdate}
            onClose={() => setAvailableUpdate(null)}
          />
        </Suspense>
      )}
      <ConfirmDialog
        open={demoConfirmOpen}
        onClose={() => setDemoConfirmOpen(false)}
        onConfirm={() => {
          loadDemoData();
          setDemoConfirmOpen(false);
          setActiveTab('calendar');
          toast.success('示例课表已加载：含 6 门课、日程块与学习规划档案');
        }}
        title="加载示例课表与演示数据？"
        description="将使用相对今日生成的 6 门课程、示例任务、已确认日程块及《数据结构》学习档案覆盖当前数据。"
        confirmText="确认加载"
        variant="warning"
      />
      <ToastContainer />
    </div>
  );
}
