import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  Clock,
  Plus,
  RotateCcw,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import {
  DEFAULT_CONSTRAINTS,
  type Constraints,
  type DayOfWeek,
  type UnavailableSlot,
} from '@/core/types';
import { timeStrToMinutes } from '@/core/dateUtils';
import { useAppStore } from '@/store/useAppStore';
import {
  GlassBadge,
  GlassButton,
  GlassDrawer,
  GlassInput,
  GlassModal,
  GlassSelect,
  GlassSwitch,
  toast,
} from '@/ui/components/GlassPrimitives';

export interface ConstraintsDrawerProps {
  open: boolean;
  onClose: () => void;
}

const DAY_LABELS: Record<DayOfWeek, string> = {
  1: '每周一',
  2: '每周二',
  3: '每周三',
  4: '每周四',
  5: '每周五',
  6: '每周六',
  7: '每周日',
};

type SlotKind = 'daily' | 'weekly' | 'date';

function describeSlotScope(slot: UnavailableSlot): string {
  if (slot.date) return `单日 ${slot.date}`;
  if (slot.dayOfWeek != null) return DAY_LABELS[slot.dayOfWeek];
  return '每天';
}

export function ConstraintsDrawer({ open, onClose }: ConstraintsDrawerProps) {
  const constraints = useAppStore((s) => s.constraints);
  const updateConstraints = useAppStore((s) => s.updateConstraints);
  const resetConstraintsToDefault = useAppStore(
    (s) => s.resetConstraintsToDefault,
  );
  const findConflictsForState = useAppStore((s) => s.findConflictsForState);
  const previewLocalReschedule = useAppStore((s) => s.previewLocalReschedule);
  const markBlocksNeedsReview = useAppStore((s) => s.markBlocksNeedsReview);

  const [draft, setDraft] = useState<Constraints>(() => ({
    ...constraints,
    unavailableSlots: constraints.unavailableSlots.map((u) => ({ ...u })),
  }));

  // New unavailable slot form
  const [slotLabel, setSlotLabel] = useState('');
  const [slotKind, setSlotKind] = useState<SlotKind>('weekly');
  const [slotDayOfWeek, setSlotDayOfWeek] = useState<DayOfWeek>(3);
  const [slotDate, setSlotDate] = useState('');
  const [slotStart, setSlotStart] = useState('18:00');
  const [slotEnd, setSlotEnd] = useState('22:00');

  // FR-503 conflict prompt state
  const [conflictPrompt, setConflictPrompt] = useState<{
    nextConstraints: Constraints;
    conflictingBlockIds: string[];
    lockedConflictingBlockIds: string[];
    actionLabel: string;
  } | null>(null);

  useEffect(() => {
    if (open) {
      setDraft({
        ...constraints,
        unavailableSlots: constraints.unavailableSlots.map((u) => ({ ...u })),
      });
    }
  }, [open, constraints]);

  const effectiveDailyMinutes = Math.floor(
    draft.maxDailyMinutes * (1 - draft.bufferRatio),
  );

  const validateDraft = (c: Constraints): string | null => {
    try {
      if (
        timeStrToMinutes(c.dailyEndTime) <= timeStrToMinutes(c.dailyStartTime)
      ) {
        return '每日可用结束时间必须晚于开始时间';
      }
    } catch {
      return '每日可用时间格式无效';
    }
    if (c.minBlockMinutes < 15) {
      return '单块最短时长不能小于 15 分钟';
    }
    if (c.maxBlockMinutes < c.minBlockMinutes) {
      return '单块最长时长不能小于单块最短时长';
    }
    if (c.maxDailyMinutes < c.minBlockMinutes) {
      return '每日最长可用时长不能小于单块最短时长';
    }
    return null;
  };

  const commitOrPromptConflicts = (
    nextConstraints: Constraints,
    actionLabel: string,
    isReset = false,
  ) => {
    const err = validateDraft(nextConstraints);
    if (err) {
      toast.error(err);
      return;
    }

    const conflicts = findConflictsForState({ constraints: nextConstraints });
    const totalConflicts =
      conflicts.conflictingBlockIds.length +
      conflicts.lockedConflictingBlockIds.length;

    if (totalConflicts > 0) {
      setConflictPrompt({
        nextConstraints,
        conflictingBlockIds: conflicts.conflictingBlockIds,
        lockedConflictingBlockIds: conflicts.lockedConflictingBlockIds,
        actionLabel,
      });
      return;
    }

    if (isReset) {
      resetConstraintsToDefault();
    } else {
      updateConstraints(nextConstraints);
    }
    toast.success(`${actionLabel}已生效`);
    onClose();
  };

  const handleAddUnavailable = () => {
    const label = slotLabel.trim() || '不可用时段';
    try {
      if (timeStrToMinutes(slotEnd) <= timeStrToMinutes(slotStart)) {
        toast.warning('不可用时段结束时间必须晚于开始时间');
        return;
      }
    } catch {
      toast.warning('时间格式无效');
      return;
    }
    if (slotKind === 'date' && !slotDate) {
      toast.warning('请选择具体日期');
      return;
    }

    const newSlot: UnavailableSlot = {
      id: `unavail-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      label,
      dayOfWeek: slotKind === 'weekly' ? slotDayOfWeek : null,
      date: slotKind === 'date' ? slotDate : null,
      startTime: slotStart,
      endTime: slotEnd,
    };

    setDraft((prev) => ({
      ...prev,
      unavailableSlots: [...prev.unavailableSlots, newSlot],
    }));
    setSlotLabel('');
  };

  const handleRemoveUnavailable = (id: string) => {
    setDraft((prev) => ({
      ...prev,
      unavailableSlots: prev.unavailableSlots.filter((s) => s.id !== id),
    }));
  };

  const handleRestoreDefaults = () => {
    const defaults: Constraints = {
      ...DEFAULT_CONSTRAINTS,
      unavailableSlots: DEFAULT_CONSTRAINTS.unavailableSlots.map((u) => ({
        ...u,
      })),
    };
    setDraft(defaults);
    commitOrPromptConflicts(defaults, '恢复默认约束', true);
  };

  return (
    <>
      <GlassDrawer
        open={open}
        onClose={onClose}
        side="right"
        widthClass="w-full max-w-[460px]"
        title="排程约束"
        subtitle="写入前均由独立硬约束校验器全量复检，零冲突保证"
        footer={
          <div className="flex w-full items-center justify-between gap-2">
            <GlassButton
              size="sm"
              variant="ghost"
              icon={<RotateCcw className="h-3.5 w-3.5" />}
              onClick={handleRestoreDefaults}
            >
              恢复默认
            </GlassButton>
            <div className="flex items-center gap-2">
              <GlassButton variant="secondary" size="sm" onClick={onClose}>
                取消
              </GlassButton>
              <GlassButton
                variant="primary"
                size="sm"
                icon={<ShieldCheck className="h-4 w-4" />}
                onClick={() => commitOrPromptConflicts(draft, '排程约束设置')}
              >
                保存约束
              </GlassButton>
            </div>
          </div>
        }
      >
        <div className="space-y-5">
          {/* Daily Window */}
          <section className="space-y-2.5">
            <div className="flex items-center gap-1.5 text-xs font-semibold lg-text-primary">
              <Clock className="h-3.5 w-3.5 text-blue-500" />
              每日可用时间窗与时段分界
            </div>
            <div className="grid grid-cols-3 gap-2.5">
              <GlassInput
                label="最早开始"
                type="time"
                value={draft.dailyStartTime}
                onChange={(e) =>
                  setDraft((prev) => ({
                    ...prev,
                    dailyStartTime: e.target.value,
                  }))
                }
              />
              <GlassInput
                label="最晚结束"
                type="time"
                value={draft.dailyEndTime}
                onChange={(e) =>
                  setDraft((prev) => ({
                    ...prev,
                    dailyEndTime: e.target.value,
                  }))
                }
              />
              <GlassInput
                label="白天/晚上分界"
                type="time"
                value={draft.dayNightBoundary}
                onChange={(e) =>
                  setDraft((prev) => ({
                    ...prev,
                    dayNightBoundary: e.target.value,
                  }))
                }
              />
            </div>
          </section>

          {/* Daily Max Cap & Buffer (AC-08) */}
          <section className="lg-tile space-y-3 rounded-2xl p-4">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold lg-text-primary">
                每日最长可用时长
              </span>
              <GlassBadge variant="info">
                {(draft.maxDailyMinutes / 60).toFixed(1)} 小时 (
                {draft.maxDailyMinutes} 分钟)
              </GlassBadge>
            </div>
            <input
              type="range"
              min={60}
              max={720}
              step={30}
              value={draft.maxDailyMinutes}
              onChange={(e) =>
                setDraft((prev) => ({
                  ...prev,
                  maxDailyMinutes: Number(e.target.value),
                }))
              }
              className="w-full accent-blue-600"
            />
            <div className="flex flex-wrap items-center gap-1.5">
              {[180, 240, 360, 480].map((mins) => (
                <GlassButton
                  key={mins}
                  size="xs"
                  variant={
                    draft.maxDailyMinutes === mins ? 'primary' : 'secondary'
                  }
                  onClick={() =>
                    setDraft((prev) => ({ ...prev, maxDailyMinutes: mins }))
                  }
                >
                  {mins / 60} 小时
                </GlassButton>
              ))}
            </div>

            <div className="grid grid-cols-2 gap-2.5 pt-1">
              <GlassInput
                label={`缓冲比例 (${Math.round(draft.bufferRatio * 100)}%)`}
                hint={`每日有效上限：${(effectiveDailyMinutes / 60).toFixed(1)}h`}
                type="number"
                min={0}
                max={60}
                step={5}
                value={Math.round(draft.bufferRatio * 100)}
                onChange={(e) => {
                  const pct = Math.max(
                    0,
                    Math.min(60, Number(e.target.value) || 0),
                  );
                  setDraft((prev) => ({ ...prev, bufferRatio: pct / 100 }));
                }}
              />
              <GlassInput
                label={`估算可用比例 (${Math.round(draft.availabilityRatio * 100)}%)`}
                hint="用于学习缺口宏观估算"
                type="number"
                min={30}
                max={100}
                step={5}
                value={Math.round(draft.availabilityRatio * 100)}
                onChange={(e) => {
                  const pct = Math.max(
                    30,
                    Math.min(100, Number(e.target.value) || 80),
                  );
                  setDraft((prev) => ({
                    ...prev,
                    availabilityRatio: pct / 100,
                  }));
                }}
              />
            </div>
          </section>

          {/* Block Durations, Break & Granularity */}
          <section className="grid grid-cols-2 gap-2.5">
            <GlassInput
              label="单块最短时长（分钟）"
              type="number"
              min={15}
              max={240}
              step={15}
              value={draft.minBlockMinutes}
              onChange={(e) =>
                setDraft((prev) => ({
                  ...prev,
                  minBlockMinutes: Math.max(15, Number(e.target.value) || 30),
                }))
              }
            />
            <GlassInput
              label="单块最长时长（分钟）"
              type="number"
              min={30}
              max={360}
              step={15}
              value={draft.maxBlockMinutes}
              onChange={(e) =>
                setDraft((prev) => ({
                  ...prev,
                  maxBlockMinutes: Math.max(30, Number(e.target.value) || 120),
                }))
              }
            />
            <GlassInput
              label="块间休息间隔（分钟）"
              hint="相邻排程块硬约束间隔"
              type="number"
              min={0}
              max={60}
              step={5}
              value={draft.breakMinutes}
              onChange={(e) =>
                setDraft((prev) => ({
                  ...prev,
                  breakMinutes: Math.max(0, Number(e.target.value) || 0),
                }))
              }
            />
            <GlassSelect
              label="时间片粒度"
              value={String(draft.slotGranularityMinutes)}
              onChange={(e) =>
                setDraft((prev) => ({
                  ...prev,
                  slotGranularityMinutes: Number(e.target.value) || 15,
                }))
              }
              options={[
                { value: '15', label: '15 分钟（推荐）' },
                { value: '30', label: '30 分钟' },
              ]}
            />
          </section>

          {/* Exam Boost Switch (FR-406) */}
          <div className="lg-tile rounded-2xl px-4 py-3">
            <GlassSwitch
              checked={draft.enableExamBoost}
              onChange={(checked) =>
                setDraft((prev) => ({ ...prev, enableExamBoost: checked }))
              }
              label="考前 7 天学习块自动加权"
              description="距考试 7 天内，该课程学习块在排程时自动按高优先级处理"
            />
          </div>

          {/* Unavailable Slots List */}
          <section className="space-y-2.5">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold lg-text-primary">
                不可用时段 ({draft.unavailableSlots.length})
              </span>
              <span className="text-[11px] lg-text-muted">
                如午休、社团例会、周三晚等
              </span>
            </div>

            <div className="space-y-1.5">
              {draft.unavailableSlots.length === 0 ? (
                <div className="lg-tile rounded-2xl p-3 text-center text-xs lg-text-muted">
                  暂无不可用时段
                </div>
              ) : (
                draft.unavailableSlots.map((slot) => (
                  <div
                    key={slot.id}
                    className="lg-tile flex items-center justify-between gap-2 rounded-2xl px-3.5 py-2 text-xs"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium lg-text-primary">
                        {slot.label}
                      </span>
                      <GlassBadge variant="default">
                        {describeSlotScope(slot)}
                      </GlassBadge>
                      <span className="tabular-nums lg-text-muted">
                        {slot.startTime}–{slot.endTime}
                      </span>
                    </div>
                    <button
                      type="button"
                      aria-label={`删除 ${slot.label}`}
                      onClick={() => handleRemoveUnavailable(slot.id)}
                      className="lg-btn lg-btn-ghost h-7 w-7 p-0 text-rose-500"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ))
              )}
            </div>

            {/* Add Unavailable Slot Form */}
            <div className="lg-tile space-y-2.5 rounded-2xl p-3.5">
              <div className="text-[11px] font-semibold lg-text-secondary">
                新增不可用时段
              </div>
              <div className="grid grid-cols-2 gap-2">
                <GlassInput
                  placeholder="名称，如：周三晚社团"
                  value={slotLabel}
                  onChange={(e) => setSlotLabel(e.target.value)}
                />
                <GlassSelect
                  value={slotKind}
                  onChange={(e) => setSlotKind(e.target.value as SlotKind)}
                  options={[
                    { value: 'weekly', label: '每周固定星期' },
                    { value: 'daily', label: '每天重复' },
                    { value: 'date', label: '仅指定日期' },
                  ]}
                />
              </div>
              <div className="grid grid-cols-3 gap-2">
                {slotKind === 'weekly' && (
                  <GlassSelect
                    value={String(slotDayOfWeek)}
                    onChange={(e) =>
                      setSlotDayOfWeek(Number(e.target.value) as DayOfWeek)
                    }
                    options={([1, 2, 3, 4, 5, 6, 7] as DayOfWeek[]).map(
                      (d) => ({
                        value: String(d),
                        label: DAY_LABELS[d],
                      }),
                    )}
                  />
                )}
                {slotKind === 'date' && (
                  <GlassInput
                    type="date"
                    value={slotDate}
                    onChange={(e) => setSlotDate(e.target.value)}
                  />
                )}
                {slotKind === 'daily' && (
                  <div className="flex items-center px-2 text-xs lg-text-muted">
                    每天生效
                  </div>
                )}
                <GlassInput
                  type="time"
                  value={slotStart}
                  onChange={(e) => setSlotStart(e.target.value)}
                />
                <GlassInput
                  type="time"
                  value={slotEnd}
                  onChange={(e) => setSlotEnd(e.target.value)}
                />
              </div>
              <GlassButton
                size="xs"
                variant="secondary"
                icon={<Plus className="h-3.5 w-3.5" />}
                onClick={handleAddUnavailable}
              >
                添加到列表
              </GlassButton>
            </div>
          </section>
        </div>
      </GlassDrawer>

      {/* FR-503 Conflict Resolution Modal */}
      <GlassModal
        open={conflictPrompt !== null}
        onClose={() => setConflictPrompt(null)}
        size="sm"
        title="新约束与已排日程存在冲突"
        footer={
          <div className="flex flex-wrap justify-end gap-2">
            <GlassButton
              size="sm"
              variant="ghost"
              onClick={() => setConflictPrompt(null)}
            >
              取消修改
            </GlassButton>
            <GlassButton
              size="sm"
              variant="secondary"
              onClick={() => {
                if (!conflictPrompt) return;
                updateConstraints(conflictPrompt.nextConstraints);
                markBlocksNeedsReview([
                  ...conflictPrompt.conflictingBlockIds,
                  ...conflictPrompt.lockedConflictingBlockIds,
                ]);
                toast.warning('约束已保存，冲突块已标记为“需复核”');
                setConflictPrompt(null);
                onClose();
              }}
            >
              标为需复核
            </GlassButton>
            <GlassButton
              size="sm"
              variant="primary"
              onClick={() => {
                if (!conflictPrompt) return;
                previewLocalReschedule(
                  conflictPrompt.actionLabel,
                  { constraints: conflictPrompt.nextConstraints },
                  new Date(),
                  [`更新排程约束：${conflictPrompt.actionLabel}`],
                );
                setConflictPrompt(null);
                onClose();
              }}
            >
              立即局部重排
            </GlassButton>
          </div>
        }
      >
        {conflictPrompt && (
          <div className="flex items-start gap-3 text-sm lg-text-secondary">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-2xl bg-amber-500/15 text-amber-600 dark:text-amber-400">
              <AlertTriangle className="h-5 w-5" />
            </div>
            <div className="space-y-1.5 text-xs leading-relaxed">
              <p>
                检测到新约束会影响{' '}
                <strong>
                  {conflictPrompt.conflictingBlockIds.length +
                    conflictPrompt.lockedConflictingBlockIds.length}
                </strong>{' '}
                个已有排程块
                {conflictPrompt.lockedConflictingBlockIds.length > 0
                  ? `（其中 ${conflictPrompt.lockedConflictingBlockIds.length} 个为已锁定块）`
                  : ''}
                。
              </p>
              <p className="lg-text-muted">
                推荐使用“立即局部重排”，系统仅调整受影响的块并展示前后对比，其余块位置保持不变。
              </p>
            </div>
          </div>
        )}
      </GlassModal>
    </>
  );
}
