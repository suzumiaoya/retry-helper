import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  CalendarClock,
  CheckCircle2,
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

  const addCourse = useAppStore((s) => s.addCourse);
  const updateCourse = useAppStore((s) => s.updateCourse);
  const mergeCourses = useAppStore((s) => s.mergeCourses);
  const deleteCourse = useAppStore((s) => s.deleteCourse);

  const [showEstimateHelp, setShowEstimateHelp] = useState(false);
  const [configCourseId, setConfigCourseId] = useState<string | null>(null);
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

  const courseReports = useMemo(() => {
    const now = new Date();
    return courses.map((course) => {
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
      };
    });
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

  const gapCount = courseReports.filter(
    (item) => item.report.examDate && item.report.gapMinutes > 0,
  ).length;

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
    toast.success(
      `已将《${planPreview.course.name}》的 ${planPreview.tasksToCreate.length} 个复习块加入任务池`,
    );
    setPlanPreview(null);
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

  return (
    <div className="mx-auto flex w-full max-w-[1600px] flex-col gap-5 pb-24 md:pb-8">
      {/* Clean Compact Header Row */}
      <div className="flex flex-wrap items-center justify-between gap-3 px-1 pt-1">
        <div className="flex flex-wrap items-center gap-2.5">
          <h1 className="text-xl font-bold tracking-tight lg-text-primary">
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
              <span>估算值说明</span>
            </button>
            {showEstimateHelp && (
              <div className="lg-popover lg-animate-scale absolute left-0 z-30 mt-1.5 w-80 p-3.5 text-xs leading-relaxed lg-text-secondary">
                <div className="font-semibold lg-text-primary">
                  宏观覆盖与缺口估算规则
                </div>
                <p className="mt-1">
                  剩余需求 = max(0, 目标投入 × (1 − 熟悉度已掌握折抵比例) − 已投入)。
                </p>
                <p className="mt-1 lg-text-muted">
                  「考前可用」与「缺口」均为基于当前每日上限与可用系数（
                  {Math.round(constraints.availabilityRatio * 100)}%）的宏观估算值；处置操作均支持在顶栏一键撤销。
                </p>
              </div>
            )}
          </div>

          {gapCount > 0 && (
            <GlassBadge variant="danger" dot>
              {gapCount} 门存在缺口
            </GlassBadge>
          )}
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
            >
              前往日程排程
            </GlassButton>
          )}
        </div>
      </div>

      {/* Apple Health / macOS Tahoe Frosted Progress Cards */}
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
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2 2xl:grid-cols-3">
          {courseReports.map(({ course, profile, report }) => {
            const masteryMinutes = report.targetMinutes * report.familiarityCoeff;
            const totalTarget = Math.max(report.targetMinutes, 1);
            const masteryPct = Math.min(
              100,
              Math.round((masteryMinutes / totalTarget) * 100),
            );
            const investedPct = Math.min(
              Math.max(0, 100 - masteryPct),
              Math.round((report.investedMinutes / totalTarget) * 100),
            );
            const totalProgressPct = Math.min(100, masteryPct + investedPct);
            const hasGap = Boolean(report.examDate && report.gapMinutes > 0);

            return (
              <GlassCard
                key={course.id}
                padding="lg"
                className="flex flex-col justify-between gap-4"
              >
                <div className="space-y-4">
                  {/* Top Row: Course Dot + Name + Exam Countdown Pill */}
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
                        <div className="mt-0.5 flex items-center gap-2 text-[11px] lg-text-muted">
                          <span>目标 {formatHours(report.targetMinutes)}h</span>
                          <span>·</span>
                          <span>已排 {report.scheduledStudyBlocksCount} 块</span>
                          {!profile.enabled && (
                            <>
                              <span>·</span>
                              <span>未启用</span>
                            </>
                          )}
                        </div>
                      </div>
                    </div>

                    {report.examDate ? (
                      <GlassBadge
                        variant={
                          report.daysUntilExam !== null &&
                          report.daysUntilExam <= 7
                            ? 'danger'
                            : 'info'
                        }
                      >
                        {report.daysUntilExam !== null &&
                        report.daysUntilExam > 0
                          ? `距考试 ${report.daysUntilExam} 天`
                          : report.daysUntilExam === 0
                            ? '今天考试'
                            : '考试已过'}
                      </GlassBadge>
                    ) : (
                      <GlassBadge variant="default">未设考试日</GlassBadge>
                    )}
                  </div>

                  {/* Smooth Segmented Progress Bar (Mastery Offset + Completed Invested) */}
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between text-[11px] lg-text-muted">
                      <span>
                        掌握折抵 {Math.round(report.familiarityCoeff * 100)}% + 已投入
                      </span>
                      <span className="font-semibold tabular-nums lg-text-primary">
                        {totalProgressPct}%
                      </span>
                    </div>
                    <div className="flex h-2.5 w-full overflow-hidden rounded-full bg-slate-900/10 p-[1.5px] dark:bg-white/10">
                      {masteryPct > 0 && (
                        <div
                          className="h-full rounded-l-full opacity-45 transition-all duration-300"
                          style={{
                            width: `${masteryPct}%`,
                            backgroundColor: course.color,
                            borderTopRightRadius: investedPct === 0 ? '9999px' : '2px',
                            borderBottomRightRadius: investedPct === 0 ? '9999px' : '2px',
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
                            borderTopLeftRadius: masteryPct === 0 ? '9999px' : '2px',
                            borderBottomLeftRadius: masteryPct === 0 ? '9999px' : '2px',
                            borderTopRightRadius: '9999px',
                            borderBottomRightRadius: '9999px',
                          }}
                          title={`已完成投入 ${investedPct}%`}
                        />
                      )}
                    </div>
                  </div>

                  {/* 3 Crisp KPI Metrics */}
                  <div className="grid grid-cols-3 gap-2 sm:gap-2.5">
                    <div className="lg-tile rounded-2xl px-2.5 py-2 sm:px-3 sm:py-2.5">
                      <div className="text-[11px] lg-text-muted">已投入</div>
                      <div className="mt-0.5 text-base font-bold tracking-tight tabular-nums text-emerald-600 sm:text-lg dark:text-emerald-400">
                        {formatHours(report.investedMinutes)}
                        <span className="ml-0.5 text-xs font-normal lg-text-muted">
                          h
                        </span>
                      </div>
                    </div>

                    <div className="lg-tile rounded-2xl px-2.5 py-2 sm:px-3 sm:py-2.5">
                      <div className="text-[11px] lg-text-muted">剩余需求</div>
                      <div className="mt-0.5 text-base font-bold tracking-tight tabular-nums text-indigo-600 sm:text-lg dark:text-indigo-400">
                        {formatHours(report.remainingMinutes)}
                        <span className="ml-0.5 text-xs font-normal lg-text-muted">
                          h
                        </span>
                      </div>
                    </div>

                    <div className="lg-tile rounded-2xl px-2.5 py-2 sm:px-3 sm:py-2.5">
                      <div className="truncate text-[11px] lg-text-muted">
                        <span className="sm:hidden">考前可用(估)</span>
                        <span className="hidden sm:inline">考前可用 · 估算值</span>
                      </div>
                      <div className="mt-0.5 text-base font-bold tracking-tight tabular-nums lg-text-primary sm:text-lg">
                        {report.examDate ? (
                          <>
                            {formatHours(report.availableMinutes)}
                            <span className="ml-0.5 text-xs font-normal lg-text-muted">
                              h
                            </span>
                          </>
                        ) : (
                          <span className="text-sm font-medium lg-text-muted">
                            —
                          </span>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Tasteful Gap Remediation Strip OR Calm Coverage Status */}
                  {hasGap ? (
                    <div className="space-y-2.5 rounded-2xl border border-rose-400/40 bg-rose-500/12 px-3.5 py-3">
                      <div className="flex items-center justify-between gap-2 text-xs font-semibold text-rose-800 dark:text-rose-200">
                        <span className="flex items-center gap-1.5">
                          <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-rose-600 dark:text-rose-400" />
                          <span>
                            缺口 {formatHours(report.gapMinutes)}h · 估算值
                          </span>
                        </span>
                        <span className="text-[11px] font-normal opacity-80">
                          每日上限 {(constraints.maxDailyMinutes / 60).toFixed(1)}h
                        </span>
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5">
                        <GlassButton
                          size="xs"
                          variant="secondary"
                          icon={<TrendingUp className="h-3 w-3 text-rose-600 dark:text-rose-300" />}
                          onClick={() => {
                            remediateIncreaseDailyLimit(60);
                            toast.success('每日可用上限已提高 +1h，缺口已重算');
                          }}
                        >
                          每日+1h
                        </GlassButton>
                        <GlassButton
                          size="xs"
                          variant="secondary"
                          onClick={() => {
                            remediateReduceTargetHours(course.id, 4);
                            toast.success(
                              `《${course.name}》目标投入已下调 -4h`,
                            );
                          }}
                        >
                          目标-4h
                        </GlassButton>
                        <GlassButton
                          size="xs"
                          variant="secondary"
                          onClick={() => {
                            remediateStartEarlier(course.id, 2);
                            toast.success(
                              `《${course.name}》考前启动窗口已提前 2 周`,
                            );
                          }}
                        >
                          提前2周
                        </GlassButton>
                      </div>
                    </div>
                  ) : report.examDate ? (
                    <div className="flex items-center gap-2 rounded-2xl border border-emerald-400/35 bg-emerald-500/10 px-3.5 py-2 text-xs text-emerald-800 dark:text-emerald-200">
                      <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                      <span>考前空档预计可覆盖剩余需求（估算值）</span>
                    </div>
                  ) : null}
                </div>

                {/* Calm Card Footer: Primary CTA + Subtle Config Button */}
                <div className="lg-divider flex items-center justify-between gap-2 border-t pt-3.5">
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
                </div>
              </GlassCard>
            );
          })}
        </div>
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
                    <GlassButton
                      size="xs"
                      variant="secondary"
                      onClick={() => {
                        remediateStartEarlier(course.id, 2);
                        toast.success(`《${course.name}》考前周数已提前 2 周`);
                      }}
                    >
                      提前2周
                    </GlassButton>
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
