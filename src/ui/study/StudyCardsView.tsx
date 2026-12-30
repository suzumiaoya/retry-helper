import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  CalendarClock,
  CheckCircle2,
  ChevronDown,
  HelpCircle,
  Layers,
  Merge,
  Palette,
  Plus,
  Settings2,
  Sparkles,
  Trash2,
  TrendingUp,
} from 'lucide-react';
import {
  COURSE_COLOR_PALETTE,
  FAMILIARITY_COEFFICIENTS,
  type Course,
  type FamiliarityLevel,
  type StudyBlockType,
  type StudyProfile,
  type Task,
} from '@/core/types';
import {
  computeCourseGapReport,
  getSuggestedTargetMinutes,
} from '@/core/study/estimator';
import { STUDY_BLOCK_TYPE_LABELS } from '@/core/study/planGenerator';
import { useAppStore } from '@/store/useAppStore';
import {
  ConfirmDialog,
  GlassBadge,
  GlassButton,
  GlassCard,
  GlassInput,
  GlassModal,
  GlassSelect,
  GlassSwitch,
  toast,
  type GlassBadgeVariant,
} from '@/ui/components/GlassPrimitives';

export interface StudyCardsViewProps {
  onNavigateToCalendar?: () => void;
}

const FAMILIARITY_OPTIONS: Array<{
  value: FamiliarityLevel;
  label: string;
}> = [
  { value: 'unfamiliar', label: '生疏（已掌握折抵 20%）' },
  { value: 'normal', label: '一般（已掌握折抵 50%）' },
  { value: 'proficient', label: '熟练（已掌握折抵 80%）' },
];

const STUDY_TYPE_BADGE: Record<StudyBlockType, GlassBadgeVariant> = {
  preview: 'info',
  review: 'purple',
  homework: 'default',
  sprint: 'danger',
};

function formatHours(minutes: number): string {
  const hours = minutes / 60;
  return Number.isInteger(hours) ? `${hours}` : hours.toFixed(1);
}

interface PlanPreviewModalState {
  course: Course;
  remainingMinutes: number;
  tasksToCreate: Task[];
  taskIdsToReplace: string[];
}

export function StudyCardsView({
  onNavigateToCalendar,
}: StudyCardsViewProps = {}) {
  const courses = useAppStore((s) => s.courses);
  const courseSlots = useAppStore((s) => s.courseSlots);
  const fixedEvents = useAppStore((s) => s.fixedEvents);
  const tasks = useAppStore((s) => s.tasks);
  const blocks = useAppStore((s) => s.blocks);
  const settings = useAppStore((s) => s.settings);
  const constraints = useAppStore((s) => s.constraints);
  const studyProfiles = useAppStore((s) => s.studyProfiles);

  const upsertStudyProfile = useAppStore((s) => s.upsertStudyProfile);
  const previewStudyTasks = useAppStore((s) => s.previewStudyTasks);
  const confirmStudyTasks = useAppStore((s) => s.confirmStudyTasks);
  const remediateIncreaseDailyLimit = useAppStore(
    (s) => s.remediateIncreaseDailyLimit,
  );
  const remediateReduceTargetHours = useAppStore(
    (s) => s.remediateReduceTargetHours,
  );
  const remediateStartEarlier = useAppStore((s) => s.remediateStartEarlier);
  const undoLastSnapshot = useAppStore((s) => s.undoLastSnapshot);

  const addCourse = useAppStore((s) => s.addCourse);
  const updateCourse = useAppStore((s) => s.updateCourse);
  const mergeCourses = useAppStore((s) => s.mergeCourses);
  const deleteCourse = useAppStore((s) => s.deleteCourse);

  const [showEstimateHelp, setShowEstimateHelp] = useState(false);
  const [configCourseId, setConfigCourseId] = useState<string | null>(null);
  const [expandedMobileIds, setExpandedMobileIds] = useState<string[]>([]);
  const [planPreview, setPlanPreview] = useState<PlanPreviewModalState | null>(
    null,
  );
  const [manageCoursesOpen, setManageCoursesOpen] = useState(false);
  const [newCourseName, setNewCourseName] = useState('');
  const [newCourseColor, setNewCourseColor] = useState<string>(
    COURSE_COLOR_PALETTE[0],
  );
  const [newCourseWeeklyHours, setNewCourseWeeklyHours] = useState('2');
  const [mergeSourceId, setMergeSourceId] = useState('');
  const [mergeTargetId, setMergeTargetId] = useState('');
  const [deleteTargetCourse, setDeleteTargetCourse] = useState<Course | null>(
    null,
  );

  const toggleMobileAccordion = (courseId: string) => {
    setExpandedMobileIds((prev) =>
      prev.includes(courseId)
        ? prev.filter((id) => id !== courseId)
        : [...prev, courseId],
    );
  };

  // Compute gap reports and default sort: Has Gap first -> Days Until Exam ascending
  const courseReports = useMemo(() => {
    const now = new Date();
    const list = courses.map((course, originalIndex) => {
      const suggestedMinutes = getSuggestedTargetMinutes(
        course,
        courseSlots,
        settings,
      );
      const existingProfile = studyProfiles[course.id];
      const effectiveProfile: StudyProfile = existingProfile ?? {
        courseId: course.id,
        examDate: null,
        targetMinutes: suggestedMinutes,
        familiarity: 'normal',
        maxWeeklyBlocks: 4,
        enabled: false,
        weeksBeforeExam: 4,
      };
      const report = computeCourseGapReport({
        course,
        profile: effectiveProfile,
        courses,
        courseSlots,
        fixedEvents,
        tasks,
        blocks,
        settings,
        constraints,
        now,
      });
      return {
        course,
        profile: effectiveProfile,
        hasProfile: Boolean(existingProfile),
        suggestedMinutes,
        report,
        originalIndex,
      };
    });

    list.sort((a, b) => {
      const aGap = Boolean(a.report.examDate && a.report.gapMinutes > 0);
      const bGap = Boolean(b.report.examDate && b.report.gapMinutes > 0);
      if (aGap !== bGap) return aGap ? -1 : 1;

      const aDays =
        a.report.examDate &&
        a.report.daysUntilExam !== null &&
        a.report.daysUntilExam >= 0
          ? a.report.daysUntilExam
          : Number.POSITIVE_INFINITY;
      const bDays =
        b.report.examDate &&
        b.report.daysUntilExam !== null &&
        b.report.daysUntilExam >= 0
          ? b.report.daysUntilExam
          : Number.POSITIVE_INFINITY;
      if (aDays !== bDays) return aDays - bDays;

      if (aGap && bGap && a.report.gapMinutes !== b.report.gapMinutes) {
        return b.report.gapMinutes - a.report.gapMinutes;
      }
      return a.originalIndex - b.originalIndex;
    });

    return list;
  }, [
    courses,
    courseSlots,
    fixedEvents,
    tasks,
    blocks,
    settings,
    constraints,
    studyProfiles,
  ]);

  const activeConfigItem = useMemo(
    () => courseReports.find((item) => item.course.id === configCourseId) ?? null,
    [courseReports, configCourseId],
  );

  // Semester Study Overview KPI metrics (excludes disabled unconfigured courses from remaining demand)
  const overviewKpi = useMemo(() => {
    let totalInvested = 0;
    let totalRemaining = 0;
    let gapCourses = 0;
    let healthyExamCourses = 0;
    let examCourses = 0;
    let nearestExam: { courseName: string; days: number } | null = null;

    for (const { course, profile, report } of courseReports) {
      const isUnconfigured =
        !profile.enabled && report.investedMinutes === 0 && !profile.examDate;
      totalInvested += report.investedMinutes;
      if (!isUnconfigured) {
        totalRemaining += report.remainingMinutes;
      }
      if (report.examDate) {
        examCourses += 1;
        if (report.gapMinutes > 0) {
          gapCourses += 1;
        } else {
          healthyExamCourses += 1;
        }
        if (report.daysUntilExam !== null && report.daysUntilExam >= 0) {
          if (!nearestExam || report.daysUntilExam < nearestExam.days) {
            nearestExam = {
              courseName: course.name,
              days: report.daysUntilExam,
            };
          }
        }
      }
    }

    return {
      totalInvested,
      totalRemaining,
      gapCourses,
      healthyExamCourses,
      examCourses,
      totalCourses: courseReports.length,
      nearestExam,
    };
  }, [courseReports]);

  const handleOpenGeneratePlan = (course: Course) => {
    const preview = previewStudyTasks(course.id);
    setPlanPreview({
      course,
      remainingMinutes: preview.remainingMinutes,
      tasksToCreate: preview.tasksToCreate,
      taskIdsToReplace: preview.taskIdsToReplace,
    });
  };

  const handleConfirmGeneratePlan = () => {
    if (!planPreview) return;
    confirmStudyTasks(
      planPreview.course.id,
      planPreview.tasksToCreate,
      planPreview.taskIdsToReplace,
    );
    toast.withUndo(
      `已将《${planPreview.course.name}》的 ${planPreview.tasksToCreate.length} 个复习块加入任务池`,
      () => {
        const res = undoLastSnapshot();
        if (res.ok) toast.info('已撤销复习计划生成');
      },
    );
    setPlanPreview(null);
  };

  const handleRemediateDailyLimit = () => {
    remediateIncreaseDailyLimit(60);
    toast.withUndo('每日可用上限已提高 +1h，缺口已重算', () => {
      const res = undoLastSnapshot();
      if (res.ok) toast.info('已恢复每日可用上限');
    });
  };

  const handleRemediateReduceTarget = (course: Course) => {
    remediateReduceTargetHours(course.id, 4);
    toast.withUndo(`《${course.name}》目标投入已下调 -4h`, () => {
      const res = undoLastSnapshot();
      if (res.ok) toast.info('已恢复目标投入');
    });
  };

  const handleRemediateStartEarlier = (course: Course) => {
    remediateStartEarlier(course.id, 2);
    toast.withUndo(`《${course.name}》考前启动窗口已提前 2 周`, () => {
      const res = undoLastSnapshot();
      if (res.ok) toast.info('已恢复考前窗口');
    });
  };

  const handleCreateCourse = () => {
    const name = newCourseName.trim();
    if (!name) {
      toast.warning('请输入课程名称');
      return;
    }
    const weeklyHours = Math.max(0, Number(newCourseWeeklyHours) || 0);
    addCourse({ name, color: newCourseColor, weeklyHours });
    setNewCourseName('');
    setNewCourseWeeklyHours('2');
    toast.success(`已新增课程《${name}》`);
  };

  const handleMergeCourses = () => {
    if (!mergeSourceId || !mergeTargetId) {
      toast.warning('请选择要合并的源课程与目标课程');
      return;
    }
    if (mergeSourceId === mergeTargetId) {
      toast.warning('源课程与目标课程不能相同');
      return;
    }
    const res = mergeCourses(mergeSourceId, mergeTargetId);
    if (res.ok) {
      toast.success('已完成课程合并，课表时段与任务已迁移');
      setMergeSourceId('');
      setMergeTargetId('');
    } else {
      toast.error(res.error ?? '合并课程失败');
    }
  };

  const renderRiskBadge = (
    report: (typeof courseReports)[number]['report'],
    compact = false,
    isUnconfigured = false,
  ) => {
    if (isUnconfigured) {
      return <GlassBadge variant="default">未开启规划</GlassBadge>;
    }
    const hasGap = Boolean(report.examDate && report.gapMinutes > 0);
    if (hasGap) {
      const examText =
        report.daysUntilExam !== null && report.daysUntilExam > 0
          ? `距考${report.daysUntilExam}天`
          : report.daysUntilExam === 0
            ? '今日考'
            : '已逾期';
      return (
        <GlassBadge variant="danger" dot={!compact}>
          {examText} · 缺口 {formatHours(report.gapMinutes)}h
        </GlassBadge>
      );
    }
    if (report.examDate) {
      if (report.daysUntilExam !== null && report.daysUntilExam >= 0) {
        const examText =
          report.daysUntilExam === 0
            ? '今日考'
            : `距考${report.daysUntilExam}天`;
        return (
          <GlassBadge variant="success">
            {compact ? `${examText} · 健康` : `${examText} · 健康`}
          </GlassBadge>
        );
      }
      return <GlassBadge variant="default">考试已过</GlassBadge>;
    }
    return <GlassBadge variant="default">未设考试日</GlassBadge>;
  };

  return (
    <div className="mx-auto flex w-full max-w-[1600px] flex-col gap-4 pb-24 md:gap-5 md:pb-8">
      {/* Clean Compact Header Row */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 px-0.5 pt-1">
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="text-lg font-bold tracking-tight lg-text-primary md:text-xl">
            学习规划
          </h1>

          {/* Quiet Estimate Info Tooltip */}
          <div className="relative">
            <button
              type="button"
              onClick={() => setShowEstimateHelp((v) => !v)}
              onBlur={() => setTimeout(() => setShowEstimateHelp(false), 180)}
              className="lg-btn lg-btn-ghost h-7 gap-1 px-2 text-xs lg-text-muted"
            >
              <HelpCircle className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">估算值说明</span>
              <span className="sm:hidden">说明</span>
            </button>
            {showEstimateHelp && (
              <div className="lg-popover lg-animate-scale absolute left-0 z-30 mt-1.5 w-80 max-w-[calc(100vw-32px)] p-3.5 text-xs leading-relaxed lg-text-secondary">
                <div className="font-semibold lg-text-primary">
                  宏观覆盖与缺口估算规则
                </div>
                <p className="mt-1">
                  剩余需求 = max(0, 目标投入 × (1 − 熟悉度已掌握折抵比例) − 已投入)。
                </p>
                <p className="mt-1 lg-text-muted">
                  「考前可用」与「缺口」均为基于当前每日上限与可用系数（
                  {Math.round(constraints.availabilityRatio * 100)}%）的宏观估算值；处置操作均支持一键撤销。
                </p>
              </div>
            )}
          </div>
        </div>

        <div className="flex items-center gap-2">
          <GlassButton
            variant="secondary"
            size="sm"
            icon={<Palette className="h-3.5 w-3.5" />}
            onClick={() => setManageCoursesOpen(true)}
          >
            管理课程
          </GlassButton>
          {onNavigateToCalendar && (
            <GlassButton
              variant="secondary"
              size="sm"
              icon={<CalendarClock className="h-3.5 w-3.5" />}
              onClick={onNavigateToCalendar}
              className="hidden sm:inline-flex"
            >
              前往日程排程
            </GlassButton>
          )}
        </div>
      </div>

      {/* Semester Study Overview KPI Strip */}
      {courseReports.length > 0 && (
        <div
          aria-label="学期学习总览"
          className="grid grid-cols-2 gap-2.5 md:grid-cols-4 md:gap-3"
        >
          <GlassCard padding="sm" className="flex flex-col justify-between">
            <span className="text-[11px] font-medium lg-text-muted">
              总已投入
            </span>
            <div className="mt-1 flex items-baseline gap-1">
              <span className="text-lg font-bold tracking-tight tabular-nums text-emerald-600 md:text-xl dark:text-emerald-400">
                {formatHours(overviewKpi.totalInvested)}
              </span>
              <span className="text-xs lg-text-muted">h</span>
            </div>
          </GlassCard>

          <GlassCard padding="sm" className="flex flex-col justify-between">
            <span className="text-[11px] font-medium lg-text-muted">
              总剩余需求
            </span>
            <div className="mt-1 flex items-baseline gap-1">
              <span className="text-lg font-bold tracking-tight tabular-nums text-indigo-600 md:text-xl dark:text-indigo-400">
                {formatHours(overviewKpi.totalRemaining)}
              </span>
              <span className="text-xs lg-text-muted">h</span>
            </div>
          </GlassCard>

          <GlassCard padding="sm" className="flex flex-col justify-between">
            <span className="text-[11px] font-medium lg-text-muted">
              最近考试
            </span>
            <div className="mt-1 truncate">
              {overviewKpi.nearestExam ? (
                <div className="flex items-baseline gap-1.5">
                  <span
                    className={`text-lg font-bold tracking-tight tabular-nums md:text-xl ${
                      overviewKpi.nearestExam.days <= 7
                        ? 'text-rose-600 dark:text-rose-400'
                        : 'lg-text-primary'
                    }`}
                  >
                    {overviewKpi.nearestExam.days === 0
                      ? '今天'
                      : `${overviewKpi.nearestExam.days}天`}
                  </span>
                  <span className="truncate text-xs font-medium lg-text-secondary">
                    {overviewKpi.nearestExam.courseName}
                  </span>
                </div>
              ) : (
                <span className="text-sm font-medium lg-text-muted">
                  暂未设定
                </span>
              )}
            </div>
          </GlassCard>

          <GlassCard padding="sm" className="flex flex-col justify-between">
            <span className="text-[11px] font-medium lg-text-muted">
              覆盖健康度
            </span>
            <div className="mt-1 flex items-center gap-1.5">
              {overviewKpi.gapCourses > 0 ? (
                <>
                  <AlertTriangle className="h-4 w-4 shrink-0 text-rose-500" />
                  <span className="truncate text-sm font-bold text-rose-600 md:text-base dark:text-rose-400">
                    {overviewKpi.gapCourses} 门存在缺口
                  </span>
                </>
              ) : (
                <>
                  <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-500" />
                  <span className="truncate text-sm font-bold text-emerald-600 md:text-base dark:text-emerald-400">
                    {overviewKpi.examCourses > 0
                      ? `${overviewKpi.healthyExamCourses}/${overviewKpi.examCourses} 门健康`
                      : `${overviewKpi.totalCourses} 门平稳`}
                  </span>
                </>
              )}
            </div>
          </GlassCard>
        </div>
      )}

      {/* Course Study Cards (Desktop xl:grid-cols-3) & Compact Accordion Rows (Mobile < 768px) */}
      {courseReports.length === 0 ? (
        <GlassCard padding="lg" className="mx-auto max-w-lg text-center">
          <div className="flex flex-col items-center gap-3 py-8">
            <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-sky-500/15 text-sky-600 dark:text-sky-400">
              <BookOpen className="h-6 w-6" />
            </div>
            <h2 className="text-base font-semibold lg-text-primary">
              暂无课程学习档案
            </h2>
            <p className="text-xs leading-relaxed lg-text-muted">
              通过顶栏「···」菜单导入 WakeUp 课表或加载示例课表，也可以手动添加课程开始规划复习进度。
            </p>
            <GlassButton
              variant="primary"
              size="sm"
              icon={<Plus className="h-4 w-4" />}
              onClick={() => setManageCoursesOpen(true)}
            >
              新增课程
            </GlassButton>
          </div>
        </GlassCard>
      ) : (
        <>
          {/* Mobile (< 768px): 78~84px Compact Accordion Progress Rows (5 courses fit in 1 viewport) */}
          <section
            aria-label="课程学习进度列表"
            className="flex flex-col gap-2 md:hidden"
          >
            {courseReports.map(({ course, profile, report }) => {
              const isUnconfigured =
                !profile.enabled &&
                report.investedMinutes === 0 &&
                !profile.examDate;
              const startEarlierIneffective =
                report.daysUntilExam !== null &&
                report.daysUntilExam <= profile.weeksBeforeExam * 7;
              const masteryMinutes = isUnconfigured
                ? 0
                : report.targetMinutes * report.familiarityCoeff;
              const totalTarget = Math.max(report.targetMinutes, 1);
              const masteryPct = isUnconfigured
                ? 0
                : Math.min(100, Math.round((masteryMinutes / totalTarget) * 100));
              const investedPct = isUnconfigured
                ? 0
                : Math.min(
                    Math.max(0, 100 - masteryPct),
                    Math.round((report.investedMinutes / totalTarget) * 100),
                  );
              const totalProgressPct = isUnconfigured
                ? 0
                : Math.min(100, masteryPct + investedPct);
              const hasGap = Boolean(report.examDate && report.gapMinutes > 0);
              const expanded = expandedMobileIds.includes(course.id);

              return (
                <GlassCard
                  key={course.id}
                  padding="none"
                  className={`overflow-hidden transition-colors ${
                    hasGap ? 'border-rose-400/45 dark:border-rose-400/35' : ''
                  }`}
                >
                  {/* 78~84px Compact Accordion Trigger Row */}
                  <button
                    type="button"
                    aria-expanded={expanded}
                    onClick={() => toggleMobileAccordion(course.id)}
                    className="flex min-h-[78px] w-full cursor-pointer flex-col justify-center gap-2 px-3.5 py-2.5 text-left"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-2">
                        <span
                          className="h-2.5 w-2.5 shrink-0 rounded-full"
                          style={{ backgroundColor: course.color }}
                        />
                        <span className="truncate text-[14px] font-semibold tracking-tight lg-text-primary">
                          {course.name}
                        </span>
                      </div>

                      <div className="flex shrink-0 items-center gap-1.5">
                        {renderRiskBadge(report, true, isUnconfigured)}
                        <ChevronDown
                          className={`h-4 w-4 lg-text-muted transition-transform duration-200 ${
                            expanded ? 'rotate-180' : ''
                          }`}
                        />
                      </div>
                    </div>

                    <div className="flex items-center gap-2.5">
                      <span className="shrink-0 text-[11.5px] font-semibold tabular-nums lg-text-secondary">
                        {isUnconfigured
                          ? '待配置'
                          : `剩 ${formatHours(report.remainingMinutes)}h`}
                      </span>
                      <div className="flex h-2 flex-1 overflow-hidden rounded-full bg-slate-900/10 p-[1px] dark:bg-white/10">
                        {masteryPct > 0 && (
                          <div
                            className="h-full rounded-l-full opacity-45"
                            style={{
                              width: `${masteryPct}%`,
                              backgroundColor: course.color,
                              borderTopRightRadius:
                                investedPct === 0 ? '9999px' : '2px',
                              borderBottomRightRadius:
                                investedPct === 0 ? '9999px' : '2px',
                            }}
                          />
                        )}
                        {investedPct > 0 && (
                          <div
                            className="h-full"
                            style={{
                              width: `${investedPct}%`,
                              backgroundColor: course.color,
                              marginLeft: masteryPct > 0 ? '1.5px' : '0',
                              borderTopLeftRadius:
                                masteryPct === 0 ? '9999px' : '2px',
                              borderBottomLeftRadius:
                                masteryPct === 0 ? '9999px' : '2px',
                              borderTopRightRadius: '9999px',
                              borderBottomRightRadius: '9999px',
                            }}
                          />
                        )}
                      </div>
                      <span className="w-8 shrink-0 text-right text-[11px] font-semibold tabular-nums lg-text-muted">
                        {isUnconfigured ? '0%' : `${totalProgressPct}%`}
                      </span>
                    </div>
                  </button>

                  {/* Expanded Drawer Content: Metrics + Remediation + Actions */}
                  {expanded && (
                    <div className="lg-divider space-y-3 border-t px-3.5 pt-3 pb-3.5">
                      <div className="grid grid-cols-3 gap-2">
                        <div className="lg-tile rounded-xl px-2.5 py-2">
                          <div className="text-[10.5px] lg-text-muted">已投入</div>
                          <div className="mt-0.5 text-sm font-bold tabular-nums text-emerald-600 dark:text-emerald-400">
                            {formatHours(report.investedMinutes)}h
                          </div>
                        </div>
                        <div className="lg-tile rounded-xl px-2.5 py-2">
                          <div className="text-[10.5px] lg-text-muted">剩余需求</div>
                          <div
                            className={`mt-0.5 text-sm font-bold tabular-nums ${
                              isUnconfigured
                                ? 'lg-text-muted'
                                : 'text-indigo-600 dark:text-indigo-400'
                            }`}
                          >
                            {isUnconfigured
                              ? '—'
                              : `${formatHours(report.remainingMinutes)}h`}
                          </div>
                        </div>
                        <div className="lg-tile rounded-xl px-2.5 py-2">
                          <div className="truncate text-[10.5px] lg-text-muted">
                            考前可用(估)
                          </div>
                          <div className="mt-0.5 text-sm font-bold tabular-nums lg-text-primary">
                            {report.examDate
                              ? `${formatHours(report.availableMinutes)}h`
                              : '—'}
                          </div>
                        </div>
                      </div>

                      {hasGap ? (
                        <div className="space-y-2 rounded-xl border border-rose-400/35 bg-rose-500/10 p-2.5">
                          <div className="flex items-center justify-between text-[11.5px] font-semibold text-rose-700 dark:text-rose-200">
                            <span>
                              缺口 {formatHours(report.gapMinutes)}h · 估算值
                            </span>
                            <span className="text-[10.5px] font-normal opacity-80">
                              日上限 {(constraints.maxDailyMinutes / 60).toFixed(1)}h
                            </span>
                          </div>
                          <div className="flex flex-wrap gap-1.5">
                            <GlassButton
                              size="xs"
                              variant="secondary"
                              icon={
                                <TrendingUp className="h-3 w-3 text-rose-600 dark:text-rose-300" />
                              }
                              onClick={handleRemediateDailyLimit}
                            >
                              每日+1h
                            </GlassButton>
                            <GlassButton
                              size="xs"
                              variant="secondary"
                              onClick={() => handleRemediateReduceTarget(course)}
                            >
                              目标-4h
                            </GlassButton>
                            <span
                              className="inline-flex"
                              title={
                                startEarlierIneffective
                                  ? '距考不足当前复习周期，建议优先提高每日上限或削减目标'
                                  : '将考前复习启动窗口提前 2 周'
                              }
                            >
                              <GlassButton
                                size="xs"
                                variant="secondary"
                                disabled={startEarlierIneffective}
                                onClick={() => handleRemediateStartEarlier(course)}
                              >
                                提前2周
                              </GlassButton>
                            </span>
                          </div>
                        </div>
                      ) : report.examDate ? (
                        <div className="flex items-center gap-1.5 text-xs text-emerald-700 dark:text-emerald-300">
                          <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                          <span>
                            考前可用 {formatHours(report.availableMinutes)}h，预计可覆盖剩余需求
                          </span>
                        </div>
                      ) : isUnconfigured ? (
                        <div className="text-xs lg-text-muted">
                          点击配置目标与考试日期，开启考前缺口预警与自动规划
                        </div>
                      ) : (
                        <div className="text-xs lg-text-muted">
                          目标 {formatHours(report.targetMinutes)}h · 已排{' '}
                          {report.scheduledStudyBlocksCount} 块（点击配置设置考试日期）
                        </div>
                      )}

                      <div className="flex items-center justify-between gap-2 pt-0.5">
                        {report.examDate ? (
                          <>
                            <GlassButton
                              variant="ghost"
                              size="sm"
                              icon={<Settings2 className="h-3.5 w-3.5" />}
                              onClick={() => setConfigCourseId(course.id)}
                            >
                              配置
                            </GlassButton>
                            <GlassButton
                              variant="primary"
                              size="sm"
                              icon={<Sparkles className="h-3.5 w-3.5" />}
                              onClick={() => handleOpenGeneratePlan(course)}
                            >
                              生成复习计划
                            </GlassButton>
                          </>
                        ) : (
                          <>
                            <GlassButton
                              variant="ghost"
                              size="sm"
                              icon={<Sparkles className="h-3.5 w-3.5" />}
                              onClick={() => handleOpenGeneratePlan(course)}
                            >
                              生成复习计划
                            </GlassButton>
                            <GlassButton
                              variant="secondary"
                              size="sm"
                              icon={<Settings2 className="h-3.5 w-3.5" />}
                              onClick={() => setConfigCourseId(course.id)}
                            >
                              开始配置
                            </GlassButton>
                          </>
                        )}
                      </div>
                    </div>
                  )}
                </GlassCard>
              );
            })}
          </section>

          {/* Desktop (>= 768px): xl:grid-cols-3 Three-Tier Hierarchy Cards */}
          <div className="hidden gap-4 md:grid md:grid-cols-2 xl:grid-cols-3">
            {courseReports.map(({ course, profile, report }) => {
              const isUnconfigured =
                !profile.enabled &&
                report.investedMinutes === 0 &&
                !profile.examDate;
              const startEarlierIneffective =
                report.daysUntilExam !== null &&
                report.daysUntilExam <= profile.weeksBeforeExam * 7;
              const masteryMinutes = isUnconfigured
                ? 0
                : report.targetMinutes * report.familiarityCoeff;
              const totalTarget = Math.max(report.targetMinutes, 1);
              const masteryPct = isUnconfigured
                ? 0
                : Math.min(100, Math.round((masteryMinutes / totalTarget) * 100));
              const investedPct = isUnconfigured
                ? 0
                : Math.min(
                    Math.max(0, 100 - masteryPct),
                    Math.round((report.investedMinutes / totalTarget) * 100),
                  );
              const totalProgressPct = isUnconfigured
                ? 0
                : Math.min(100, masteryPct + investedPct);
              const hasGap = Boolean(report.examDate && report.gapMinutes > 0);

              return (
                <GlassCard
                  key={course.id}
                  padding="lg"
                  className={`flex flex-col justify-between gap-4 ${
                    hasGap ? 'border-rose-400/40 dark:border-rose-400/35' : ''
                  }`}
                >
                  <div className="space-y-4">
                    {/* Tier 1: Course Dot + Name + Merged Risk/Health Badge */}
                    <div className="flex items-start justify-between gap-3">
                      <div className="flex min-w-0 items-center gap-2.5">
                        <span
                          className="h-3.5 w-3.5 shrink-0 rounded-full shadow-sm ring-2 ring-white/75 dark:ring-white/25"
                          style={{ backgroundColor: course.color }}
                        />
                        <div className="min-w-0">
                          <h2 className="truncate text-[16px] font-semibold tracking-tight lg-text-primary">
                            {course.name}
                          </h2>
                          <div className="mt-0.5 flex items-center gap-1.5 text-[11px] lg-text-muted">
                            {isUnconfigured ? (
                              <span>
                                未开启规划 · 建议目标 {formatHours(report.targetMinutes)}h
                              </span>
                            ) : (
                              <>
                                <span>目标 {formatHours(report.targetMinutes)}h</span>
                                <span>·</span>
                                <span>已排 {report.scheduledStudyBlocksCount} 块</span>
                                {!profile.enabled && (
                                  <>
                                    <span>·</span>
                                    <span>未启用</span>
                                  </>
                                )}
                              </>
                            )}
                          </div>
                        </div>
                      </div>

                      <div className="shrink-0">
                        {renderRiskBadge(report, false, isUnconfigured)}
                      </div>
                    </div>

                    {/* Tier 2: Large Remaining Hours + Bold Dual-Segment Progress Bar */}
                    <div className="space-y-2">
                      <div className="flex items-end justify-between gap-2">
                        <div>
                          <div className="text-[11px] font-medium lg-text-muted">
                            剩余学习需求
                          </div>
                          {isUnconfigured ? (
                            <div className="mt-1 text-base font-semibold tracking-tight lg-text-muted">
                              未开启规划
                            </div>
                          ) : (
                            <div className="mt-0.5 flex items-baseline gap-1">
                              <span className="text-2xl font-bold tracking-tight tabular-nums text-indigo-600 dark:text-indigo-400">
                                {formatHours(report.remainingMinutes)}
                              </span>
                              <span className="text-xs font-medium lg-text-muted">
                                h
                              </span>
                            </div>
                          )}
                        </div>

                        <div className="text-right tabular-nums">
                          <div className="text-[11px] lg-text-muted">
                            已投入{' '}
                            <span className="font-semibold text-emerald-600 dark:text-emerald-400">
                              {formatHours(report.investedMinutes)}h
                            </span>
                          </div>
                          <div
                            className={`mt-0.5 text-xs font-semibold ${
                              isUnconfigured ? 'lg-text-muted' : 'lg-text-primary'
                            }`}
                          >
                            {isUnconfigured
                              ? '覆盖进度 0%'
                              : `覆盖进度 ${totalProgressPct}%`}
                          </div>
                        </div>
                      </div>

                      <div className="flex h-3 w-full overflow-hidden rounded-full bg-slate-900/10 p-[2px] dark:bg-white/10">
                        {masteryPct > 0 && (
                          <div
                            className="h-full rounded-l-full opacity-45 transition-all duration-300"
                            style={{
                              width: `${masteryPct}%`,
                              backgroundColor: course.color,
                              borderTopRightRadius:
                                investedPct === 0 ? '9999px' : '2px',
                              borderBottomRightRadius:
                                investedPct === 0 ? '9999px' : '2px',
                            }}
                            title={`熟悉度折抵 ${masteryPct}%`}
                          />
                        )}
                        {investedPct > 0 && (
                          <div
                            className="h-full transition-all duration-300"
                            style={{
                              width: `${investedPct}%`,
                              backgroundColor: course.color,
                              marginLeft: masteryPct > 0 ? '2px' : '0',
                              borderTopLeftRadius:
                                masteryPct === 0 ? '9999px' : '2px',
                              borderBottomLeftRadius:
                                masteryPct === 0 ? '9999px' : '2px',
                              borderTopRightRadius: '9999px',
                              borderBottomRightRadius: '9999px',
                            }}
                            title={`已完成投入 ${investedPct}%`}
                          />
                        )}
                      </div>
                    </div>

                    {/* Tier 3: Single Summary Line (Calm Healthy Copy, Compact Remediation for Gaps) */}
                    {hasGap ? (
                      <div className="space-y-2 rounded-2xl border border-rose-400/35 bg-rose-500/10 px-3 py-2.5">
                        <div className="flex items-center justify-between gap-2 text-xs font-semibold text-rose-800 dark:text-rose-200">
                          <span className="flex items-center gap-1.5 truncate">
                            <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-rose-600 dark:text-rose-400" />
                            <span className="truncate">
                              考前可用 {formatHours(report.availableMinutes)}h · 缺口{' '}
                              {formatHours(report.gapMinutes)}h (估)
                            </span>
                          </span>
                        </div>

                        <div className="flex flex-wrap items-center gap-1.5">
                          <GlassButton
                            size="xs"
                            variant="secondary"
                            icon={
                              <TrendingUp className="h-3 w-3 text-rose-600 dark:text-rose-300" />
                            }
                            onClick={handleRemediateDailyLimit}
                          >
                            每日+1h
                          </GlassButton>
                          <GlassButton
                            size="xs"
                            variant="secondary"
                            onClick={() => handleRemediateReduceTarget(course)}
                          >
                            目标-4h
                          </GlassButton>
                          <span
                            className="inline-flex"
                            title={
                              startEarlierIneffective
                                ? '距考不足当前复习周期，建议优先提高每日上限或削减目标'
                                : '将考前复习启动窗口提前 2 周'
                            }
                          >
                            <GlassButton
                              size="xs"
                              variant="secondary"
                              disabled={startEarlierIneffective}
                              onClick={() => handleRemediateStartEarlier(course)}
                            >
                              提前2周
                            </GlassButton>
                          </span>
                        </div>
                      </div>
                    ) : report.examDate ? (
                      <div className="flex items-center gap-1.5 text-xs lg-text-secondary">
                        <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                        <span className="truncate">
                          考前可用 {formatHours(report.availableMinutes)}h (估) ·
                          熟悉度折抵 {Math.round(report.familiarityCoeff * 100)}%
                        </span>
                      </div>
                    ) : isUnconfigured ? (
                      <div className="truncate text-xs lg-text-muted">
                        点击配置目标与考试日期，开启考前缺口预警与自动规划
                      </div>
                    ) : (
                      <div className="truncate text-xs lg-text-muted">
                        熟悉度折抵 {Math.round(report.familiarityCoeff * 100)}% ·
                        点击配置设置考试日期开启预警
                      </div>
                    )}
                  </div>

                  {/* Calm Card Footer: Vibrant Primary CTA strictly for active/at-risk courses */}
                  <div className="lg-divider flex items-center justify-between gap-2 border-t pt-3">
                    {report.examDate ? (
                      <>
                        <GlassButton
                          variant="ghost"
                          size="sm"
                          icon={<Settings2 className="h-3.5 w-3.5" />}
                          onClick={() => setConfigCourseId(course.id)}
                        >
                          配置
                        </GlassButton>
                        <GlassButton
                          variant="primary"
                          size="sm"
                          icon={<Sparkles className="h-3.5 w-3.5" />}
                          onClick={() => handleOpenGeneratePlan(course)}
                        >
                          生成复习计划
                        </GlassButton>
                      </>
                    ) : (
                      <>
                        <GlassButton
                          variant="ghost"
                          size="sm"
                          icon={<Sparkles className="h-3.5 w-3.5" />}
                          onClick={() => handleOpenGeneratePlan(course)}
                        >
                          生成复习计划
                        </GlassButton>
                        <GlassButton
                          variant="secondary"
                          size="sm"
                          icon={<Settings2 className="h-3.5 w-3.5" />}
                          onClick={() => setConfigCourseId(course.id)}
                        >
                          开始配置
                        </GlassButton>
                      </>
                    )}
                  </div>
                </GlassCard>
              );
            })}
          </div>
        </>
      )}

      {/* Course Study Profile Config Modal (Clean On-Demand Sheet for the 5 Inputs) */}
      <GlassModal
        open={activeConfigItem !== null}
        onClose={() => setConfigCourseId(null)}
        size="md"
        title={
          activeConfigItem ? (
            <div className="flex items-center gap-2.5">
              <span
                className="h-3 w-3 rounded-full"
                style={{ backgroundColor: activeConfigItem.course.color }}
              />
              <span>《{activeConfigItem.course.name}》学习配置</span>
            </div>
          ) : (
            '学习配置'
          )
        }
        subtitle="调整考试日期、目标投入与熟悉度后，覆盖缺口估算值将实时更新"
        footer={
          <div className="flex w-full items-center justify-between gap-2">
            {activeConfigItem && (
              <GlassButton
                variant="secondary"
                size="sm"
                icon={<Sparkles className="h-3.5 w-3.5" />}
                onClick={() => {
                  const target = activeConfigItem.course;
                  setConfigCourseId(null);
                  handleOpenGeneratePlan(target);
                }}
              >
                生成复习计划
              </GlassButton>
            )}
            <GlassButton
              variant="primary"
              size="sm"
              onClick={() => setConfigCourseId(null)}
            >
              完成
            </GlassButton>
          </div>
        }
      >
        {activeConfigItem && (() => {
          const { course, profile, suggestedMinutes, report } = activeConfigItem;
          const targetHours = Math.round((profile.targetMinutes / 60) * 10) / 10;
          const suggestedHours = Math.round((suggestedMinutes / 60) * 10) / 10;
          const startEarlierIneffective =
            report.daysUntilExam !== null &&
            report.daysUntilExam <= profile.weeksBeforeExam * 7;

          return (
            <div className="space-y-4">
              <div className="lg-tile flex items-center justify-between rounded-2xl px-4 py-3">
                <GlassSwitch
                  checked={profile.enabled}
                  onChange={(checked) => {
                    upsertStudyProfile(course.id, {
                      enabled: checked,
                      targetMinutes: profile.targetMinutes,
                      familiarity: profile.familiarity,
                      maxWeeklyBlocks: profile.maxWeeklyBlocks,
                      weeksBeforeExam: profile.weeksBeforeExam,
                      examDate: profile.examDate ?? null,
                    });
                    toast.info(
                      checked
                        ? `已启用《${course.name}》学习规划`
                        : `已暂停《${course.name}》学习规划`,
                    );
                  }}
                  label="启用课程学习档案"
                  description={`周学时 ${course.weeklyHours} 节 · 考前 7 天自动冲刺${
                    constraints.enableExamBoost ? '并高优加权' : ''
                  }`}
                />
              </div>

              <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
                <GlassInput
                  label="考试日期（可留空）"
                  type="date"
                  value={profile.examDate ?? ''}
                  onChange={(e) =>
                    upsertStudyProfile(course.id, {
                      examDate: e.target.value ? e.target.value : null,
                      enabled: true,
                    })
                  }
                />

                <div className="flex flex-col gap-1">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-medium lg-text-secondary">
                      目标投入（小时）
                    </span>
                    <button
                      type="button"
                      className="cursor-pointer text-[11px] font-medium text-blue-600 hover:underline dark:text-sky-400"
                      onClick={() => {
                        upsertStudyProfile(course.id, {
                          targetMinutes: suggestedMinutes,
                          enabled: true,
                        });
                        toast.info(`已套用建议值 ${suggestedHours} 小时`);
                      }}
                    >
                      套用建议值 ({suggestedHours}h)
                    </button>
                  </div>
                  <GlassInput
                    type="number"
                    min={0}
                    max={300}
                    step={1}
                    value={targetHours}
                    onChange={(e) => {
                      const hrs = Math.max(0, Number(e.target.value) || 0);
                      upsertStudyProfile(course.id, {
                        targetMinutes: Math.round(hrs * 60),
                        enabled: true,
                      });
                    }}
                  />
                </div>
              </div>

              <GlassSelect
                label="熟悉度自评（Q4 已掌握折抵规则）"
                hint={`当前折抵比例 ${Math.round(
                  FAMILIARITY_COEFFICIENTS[profile.familiarity] * 100,
                )}% · 实时剩余需求 ${formatHours(report.remainingMinutes)} 小时`}
                value={profile.familiarity}
                onChange={(e) =>
                  upsertStudyProfile(course.id, {
                    familiarity: e.target.value as FamiliarityLevel,
                    enabled: true,
                  })
                }
                options={FAMILIARITY_OPTIONS}
              />

              <div className="grid grid-cols-2 gap-3.5">
                <GlassInput
                  label="每周块数上限"
                  type="number"
                  min={1}
                  max={14}
                  value={profile.maxWeeklyBlocks}
                  onChange={(e) =>
                    upsertStudyProfile(course.id, {
                      maxWeeklyBlocks: Math.max(
                        1,
                        Math.min(14, Number(e.target.value) || 1),
                      ),
                      enabled: true,
                    })
                  }
                />
                <GlassInput
                  label="考前复习周数 N"
                  type="number"
                  min={1}
                  max={16}
                  value={profile.weeksBeforeExam}
                  onChange={(e) =>
                    upsertStudyProfile(course.id, {
                      weeksBeforeExam: Math.max(
                        1,
                        Math.min(16, Number(e.target.value) || 1),
                      ),
                      enabled: true,
                    })
                  }
                />
              </div>

              {/* Quick Remediation Inside Config Sheet When Exam Date Is Set */}
              {report.examDate && (
                <div className="lg-tile space-y-2 rounded-2xl p-3.5 text-xs">
                  <div className="flex items-center justify-between">
                    <span className="font-medium lg-text-secondary">
                      实时覆盖估算
                    </span>
                    <GlassBadge variant={report.canCover ? 'success' : 'danger'}>
                      {report.canCover
                        ? `可覆盖 · 可用 ${formatHours(report.availableMinutes)}h`
                        : `缺口 ${formatHours(report.gapMinutes)}h · 估算值`}
                    </GlassBadge>
                  </div>
                  <div className="flex flex-wrap gap-1.5 pt-0.5">
                    <GlassButton
                      size="xs"
                      variant="secondary"
                      onClick={() => {
                        remediateIncreaseDailyLimit(60);
                        toast.success('每日可用上限已提高 +1h');
                      }}
                    >
                      每日+1h
                    </GlassButton>
                    <GlassButton
                      size="xs"
                      variant="secondary"
                      onClick={() => {
                        remediateReduceTargetHours(course.id, 4);
                        toast.success(`《${course.name}》目标投入已下调 -4h`);
                      }}
                    >
                      目标-4h
                    </GlassButton>
                    <span
                      className="inline-flex"
                      title={
                        startEarlierIneffective
                          ? '距考不足当前复习周期，建议优先提高每日上限或削减目标'
                          : '将考前复习启动窗口提前 2 周'
                      }
                    >
                      <GlassButton
                        size="xs"
                        variant="secondary"
                        disabled={startEarlierIneffective}
                        onClick={() => {
                          remediateStartEarlier(course.id, 2);
                          toast.success(`《${course.name}》考前周数已提前 2 周`);
                        }}
                      >
                        提前2周
                      </GlassButton>
                    </span>
                  </div>
                </div>
              )}
            </div>
          );
        })()}
      </GlassModal>

      {/* Study Plan Preview & Confirm Modal (FR-405, Q10) */}
      <GlassModal
        open={planPreview !== null}
        onClose={() => setPlanPreview(null)}
        size="lg"
        title={
          planPreview
            ? `《${planPreview.course.name}》复习计划预览`
            : '复习计划预览'
        }
        subtitle="确认后将作为学习任务写入统一任务池，随后可在日程顶栏点击「排程」自动落位"
        footer={
          <>
            <GlassButton
              variant="secondary"
              onClick={() => setPlanPreview(null)}
            >
              取消
            </GlassButton>
            <GlassButton
              variant="primary"
              disabled={!planPreview || planPreview.tasksToCreate.length === 0}
              onClick={handleConfirmGeneratePlan}
            >
              确认写入任务池 ({planPreview?.tasksToCreate.length ?? 0} 块)
            </GlassButton>
          </>
        }
      >
        {planPreview && (
          <div className="space-y-3.5">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <GlassBadge variant="info">
                当前剩余需求：{formatHours(planPreview.remainingMinutes)} 小时
              </GlassBadge>
              <GlassBadge variant="purple">
                本次生成：{planPreview.tasksToCreate.length} 个复习块
              </GlassBadge>
              {planPreview.taskIdsToReplace.length > 0 && (
                <GlassBadge variant="warning">
                  将替换 {planPreview.taskIdsToReplace.length} 条未完成旧复习块
                </GlassBadge>
              )}
            </div>

            {planPreview.tasksToCreate.length === 0 ? (
              <div className="lg-tile rounded-2xl p-6 text-center text-sm lg-text-muted">
                当前剩余需求为 0 小时（或考试日期已过），无需生成新的学习复习块。
              </div>
            ) : (
              <div className="space-y-2">
                {planPreview.tasksToCreate.map((task, idx) => {
                  const blockType = task.studyBlockType ?? 'review';
                  return (
                    <div
                      key={task.id}
                      className="lg-tile flex flex-wrap items-center justify-between gap-2 rounded-2xl px-3.5 py-2.5 text-sm"
                    >
                      <div className="flex items-center gap-2.5">
                        <span className="flex h-6 w-6 items-center justify-center rounded-full bg-indigo-500/15 text-xs font-semibold text-indigo-600 dark:text-indigo-400">
                          {idx + 1}
                        </span>
                        <div>
                          <div className="font-medium lg-text-primary">
                            {task.title}
                          </div>
                          <div className="text-[11px] lg-text-muted">
                            {task.targetWeek && task.targetWeek > 0
                              ? `目标第 ${task.targetWeek} 周`
                              : '常规周期'}
                            {task.deadline
                              ? ` · 截止 ${task.deadline.slice(0, 10)}`
                              : ''}
                          </div>
                        </div>
                      </div>
                      <div className="flex items-center gap-2">
                        <GlassBadge variant={STUDY_TYPE_BADGE[blockType]}>
                          {STUDY_BLOCK_TYPE_LABELS[blockType]}
                        </GlassBadge>
                        <GlassBadge variant="default">
                          {task.estimatedMinutes} 分钟
                        </GlassBadge>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </GlassModal>

      {/* Course Management Modal (FR-108: Add, Rename, Color, Merge, Delete) */}
      <GlassModal
        open={manageCoursesOpen}
        onClose={() => setManageCoursesOpen(false)}
        size="lg"
        title="课程管理"
        subtitle="支持新增课程、改名、调整颜色、合并重复课程或删除课程"
        footer={
          <GlassButton
            variant="primary"
            onClick={() => setManageCoursesOpen(false)}
          >
            完成
          </GlassButton>
        }
      >
        <div className="space-y-5">
          {/* Add Course */}
          <div className="lg-tile rounded-2xl p-4">
            <div className="mb-3 flex items-center gap-2 text-xs font-semibold lg-text-primary">
              <Plus className="h-3.5 w-3.5 text-blue-500" />
              新增课程
            </div>
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-12">
              <div className="sm:col-span-5">
                <GlassInput
                  placeholder="课程名称，如：计算机网络"
                  value={newCourseName}
                  onChange={(e) => setNewCourseName(e.target.value)}
                />
              </div>
              <div className="sm:col-span-3">
                <GlassInput
                  type="number"
                  min={0}
                  max={20}
                  placeholder="周学时"
                  value={newCourseWeeklyHours}
                  onChange={(e) => setNewCourseWeeklyHours(e.target.value)}
                />
              </div>
              <div className="flex items-center gap-1.5 sm:col-span-4">
                <div className="flex flex-wrap gap-1">
                  {COURSE_COLOR_PALETTE.slice(0, 6).map((c) => (
                    <button
                      key={c}
                      type="button"
                      aria-label={`选择颜色 ${c}`}
                      onClick={() => setNewCourseColor(c)}
                      className={`h-5 w-5 cursor-pointer rounded-full transition-transform ${
                        newCourseColor === c
                          ? 'scale-110 ring-2 ring-blue-500 ring-offset-1'
                          : ''
                      }`}
                      style={{ backgroundColor: c }}
                    />
                  ))}
                </div>
                <GlassButton
                  size="sm"
                  variant="primary"
                  onClick={handleCreateCourse}
                  className="ml-auto"
                >
                  添加
                </GlassButton>
              </div>
            </div>
          </div>

          {/* Existing Courses List */}
          <div className="space-y-2">
            <div className="flex items-center gap-2 text-xs font-semibold lg-text-secondary">
              <Layers className="h-3.5 w-3.5" />
              现有课程 ({courses.length})
            </div>
            {courses.length === 0 ? (
              <div className="lg-tile rounded-2xl p-4 text-center text-xs lg-text-muted">
                暂无课程
              </div>
            ) : (
              courses.map((course) => (
                <div
                  key={course.id}
                  className="lg-tile flex flex-wrap items-center gap-2.5 rounded-2xl px-3.5 py-2.5"
                >
                  <div className="flex items-center gap-1">
                    {COURSE_COLOR_PALETTE.slice(0, 8).map((color) => (
                      <button
                        key={color}
                        type="button"
                        aria-label={`更改 ${course.name} 颜色`}
                        onClick={() => updateCourse(course.id, { color })}
                        className={`h-4 w-4 cursor-pointer rounded-full transition-transform ${
                          course.color === color
                            ? 'scale-110 ring-2 ring-slate-900 ring-offset-1 dark:ring-white'
                            : 'opacity-55 hover:opacity-100'
                        }`}
                        style={{ backgroundColor: color }}
                      />
                    ))}
                  </div>
                  <div className="min-w-[160px] flex-1">
                    <GlassInput
                      value={course.name}
                      onChange={(e) =>
                        updateCourse(course.id, { name: e.target.value })
                      }
                      aria-label="课程名称"
                    />
                  </div>
                  <GlassBadge variant="default">
                    {course.weeklyHours} 学时/周
                  </GlassBadge>
                  <GlassButton
                    size="xs"
                    variant="ghost"
                    icon={<Trash2 className="h-3.5 w-3.5 text-rose-500" />}
                    onClick={() => setDeleteTargetCourse(course)}
                  >
                    删除
                  </GlassButton>
                </div>
              ))
            )}
          </div>

          {/* Merge Duplicate Courses */}
          {courses.length >= 2 && (
            <div className="lg-tile rounded-2xl p-4">
              <div className="mb-2.5 flex items-center gap-2 text-xs font-semibold lg-text-primary">
                <Merge className="h-3.5 w-3.5 text-indigo-500" />
                合并重复课程
              </div>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-12">
                <div className="sm:col-span-5">
                  <GlassSelect
                    placeholder="选择将被合并的源课程"
                    value={mergeSourceId}
                    onChange={(e) => setMergeSourceId(e.target.value)}
                    options={courses.map((c) => ({
                      value: c.id,
                      label: c.name,
                    }))}
                  />
                </div>
                <div className="sm:col-span-5">
                  <GlassSelect
                    placeholder="选择保留的目标课程"
                    value={mergeTargetId}
                    onChange={(e) => setMergeTargetId(e.target.value)}
                    options={courses.map((c) => ({
                      value: c.id,
                      label: c.name,
                    }))}
                  />
                </div>
                <div className="flex items-end sm:col-span-2">
                  <GlassButton
                    size="sm"
                    variant="secondary"
                    fullWidth
                    onClick={handleMergeCourses}
                  >
                    合并
                  </GlassButton>
                </div>
              </div>
            </div>
          )}
        </div>
      </GlassModal>

      {/* Delete Course Confirmation (NFR-9) */}
      <ConfirmDialog
        open={deleteTargetCourse !== null}
        onClose={() => setDeleteTargetCourse(null)}
        onConfirm={() => {
          if (deleteTargetCourse) {
            deleteCourse(deleteTargetCourse.id);
            toast.success(`已删除课程《${deleteTargetCourse.name}》`);
          }
          setDeleteTargetCourse(null);
        }}
        title="确认删除课程？"
        description={
          deleteTargetCourse
            ? `删除《${deleteTargetCourse.name}》将同时移除该课程的课表时段与学习档案，关联任务将转为无课程归属。此操作不可直接恢复。`
            : ''
        }
        confirmText="确认删除"
        variant="danger"
      />
    </div>
  );
}
