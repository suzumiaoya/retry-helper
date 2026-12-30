import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  Calendar,
  CheckCircle2,
  Clock,
  FileSpreadsheet,
  FileUp,
  Plus,
  Sparkles,
  Table2,
  Trash2,
  Upload,
  Wand2,
} from 'lucide-react';
import type {
  CourseSlotDraft,
  DayOfWeek,
  ParsedFixedEventDraft,
  PeriodItem,
  UnparsedItem,
} from '@/core/types';
import { formatLocalDate, getWeekMonday } from '@/core/dateUtils';
import {
  parseExcelTimetable,
  SAMPLE_EXCEL_TIMETABLE_HTML,
  type ExcelFormat,
} from '@/core/parsers/excelTimetable';
import {
  parseWakeUpCsv,
  parseWeeksExpression,
  SAMPLE_WAKEUP_CSV_WITH_ISSUES,
} from '@/core/parsers/wakeupCsv';
import { parseWakeUpIcs, SAMPLE_WAKEUP_ICS } from '@/core/parsers/wakeupIcs';
import { useAppStore } from '@/store/useAppStore';
import {
  GlassBadge,
  GlassButton,
  GlassInput,
  GlassModal,
  GlassSelect,
  GlassTextarea,
  toast,
} from '@/ui/components/GlassPrimitives';

export interface ImportWizardModalProps {
  open: boolean;
  onClose: () => void;
}

type ImportTab = 'ics' | 'excel' | 'csv' | 'manual';

const EXCEL_FORMAT_LABELS: Record<ExcelFormat, string> = {
  xlsx: 'OOXML .xlsx',
  'html-xls': '教务表格 .xls',
  'xml-xls': 'XML 表格 .xls',
  'biff-xls': '旧版二进制 .xls',
  unknown: '未知格式',
};

const DAY_LABELS: Record<DayOfWeek, string> = {
  1: '周一',
  2: '周二',
  3: '周三',
  4: '周四',
  5: '周五',
  6: '周六',
  7: '周日',
};

function formatWeeksCompact(weeks: number[]): string {
  if (weeks.length === 0) return '';
  const sorted = Array.from(new Set(weeks)).sort((a, b) => a - b);
  const ranges: string[] = [];
  let start = sorted[0];
  let prev = sorted[0];

  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i] === prev + 1) {
      prev = sorted[i];
    } else {
      ranges.push(start === prev ? `${start}` : `${start}-${prev}`);
      start = sorted[i];
      prev = sorted[i];
    }
  }
  ranges.push(start === prev ? `${start}` : `${start}-${prev}`);
  return ranges.join('、');
}

function inferEarliestIcsMonday(icsText: string): string | null {
  const eventBlocks = icsText.split(/BEGIN:VEVENT/i).slice(1);
  const recurringDates: Date[] = [];
  const allDates: Date[] = [];

  for (const block of eventBlocks) {
    const dtMatch = /DTSTART(?:;[^:\r\n]+)?:(\d{4})(\d{2})(\d{2})/i.exec(block);
    if (!dtMatch) continue;
    const d = new Date(
      Number(dtMatch[1]),
      Number(dtMatch[2]) - 1,
      Number(dtMatch[3]),
      0,
      0,
      0,
      0,
    );
    if (Number.isNaN(d.getTime())) continue;
    allDates.push(d);
    if (/RRULE:/i.test(block)) {
      recurringDates.push(d);
    }
  }

  const pool = recurringDates.length > 0 ? recurringDates : allDates;
  if (pool.length === 0) return null;
  pool.sort((a, b) => a.getTime() - b.getTime());
  return formatLocalDate(getWeekMonday(pool[0]));
}

export function ImportWizardModal({ open, onClose }: ImportWizardModalProps) {
  const settings = useAppStore((s) => s.settings);
  const importParsedSchedule = useAppStore((s) => s.importParsedSchedule);
  const updateSettings = useAppStore((s) => s.updateSettings);

  const [activeTab, setActiveTab] = useState<ImportTab>('ics');
  const [icsText, setIcsText] = useState('');
  const [csvText, setCsvText] = useState('');
  const [importTermStart, setImportTermStart] = useState(
    settings.termStartDate,
  );
  const [syncTermStart, setSyncTermStart] = useState(true);

  // Excel (.xlsx / .xls) import state
  const [excelMeta, setExcelMeta] = useState<{
    fileName: string;
    format: ExcelFormat;
    detectedTermLabel?: string;
    detectedCampus?: string;
    detectedPeriods?: PeriodItem[];
    skippedCancelledCount: number;
    mergedSlotCount: number;
  } | null>(null);
  const [syncExcelPeriods, setSyncExcelPeriods] = useState(true);
  const [excelParsing, setExcelParsing] = useState(false);
  const [isDraggingExcel, setIsDraggingExcel] = useState(false);

  // Parsed preview state (never written to store until confirmed per FR-105)
  const [draftSlots, setDraftSlots] = useState<CourseSlotDraft[]>([]);
  const [weeksInputs, setWeeksInputs] = useState<Record<string, string>>({});
  const [draftFixedEvents, setDraftFixedEvents] = useState<
    ParsedFixedEventDraft[]
  >([]);
  const [unparsedItems, setUnparsedItems] = useState<UnparsedItem[]>([]);
  const [hasParsed, setHasParsed] = useState(false);
  const [importMode, setImportMode] = useState<'overwrite' | 'append'>(
    'overwrite',
  );

  // Manual add form state
  const [manualName, setManualName] = useState('');
  const [manualDay, setManualDay] = useState<DayOfWeek>(1);
  const [manualStartPeriod, setManualStartPeriod] = useState('1');
  const [manualEndPeriod, setManualEndPeriod] = useState('2');
  const [manualWeeks, setManualWeeks] = useState('1-16');
  const [manualTeacher, setManualTeacher] = useState('');
  const [manualLocation, setManualLocation] = useState('');
  const [resolvingUnparsedIdx, setResolvingUnparsedIdx] = useState<
    number | null
  >(null);

  useEffect(() => {
    if (open) {
      setImportTermStart(settings.termStartDate);
    }
  }, [open, settings.termStartDate]);

  const applyParseResult = (
    slots: CourseSlotDraft[],
    unparsed: UnparsedItem[],
    fixedEvents: ParsedFixedEventDraft[] = [],
  ) => {
    setDraftSlots(slots);
    const nextWeeksMap: Record<string, string> = {};
    for (const s of slots) {
      nextWeeksMap[s.id] = formatWeeksCompact(s.weeks);
    }
    setWeeksInputs(nextWeeksMap);
    setDraftFixedEvents(fixedEvents);
    setUnparsedItems(unparsed);
    setHasParsed(true);
  };

  const handleParseIcs = (
    textToParse = icsText,
    termStart = importTermStart,
  ) => {
    if (!textToParse.trim()) {
      toast.warning('请先上传或粘贴 ICS 内容');
      return;
    }
    setExcelMeta(null);
    const res = parseWakeUpIcs(textToParse, termStart, settings.periods);
    applyParseResult(res.slots, res.unparsed, res.fixedEvents ?? []);
    toast.info(
      `ICS 解析完成：${res.slots.length} 条课程时段，${res.fixedEvents?.length ?? 0} 条固定事件，${res.unparsed.length} 条待确认`,
    );
  };

  const handleParseCsv = (textToParse = csvText) => {
    if (!textToParse.trim()) {
      toast.warning('请先上传或粘贴 WakeUp CSV 内容');
      return;
    }
    setExcelMeta(null);
    const res = parseWakeUpCsv(textToParse);
    applyParseResult(res.slots, res.unparsed, []);
    toast.info(
      `CSV 解析完成：${res.slots.length} 条课程时段，${res.unparsed.length} 条待确认`,
    );
  };

  const handleParseExcelInput = async (
    input: ArrayBuffer | Uint8Array | string,
    fileName: string,
  ) => {
    setExcelParsing(true);
    try {
      const res = await parseExcelTimetable(input, fileName);
      setExcelMeta({
        fileName,
        format: res.format,
        detectedTermLabel: res.detectedTermLabel,
        detectedCampus: res.detectedCampus,
        detectedPeriods: res.detectedPeriods,
        skippedCancelledCount: res.skippedCancelledCount,
        mergedSlotCount: res.mergedSlotCount,
      });
      if (res.detectedPeriods && res.detectedPeriods.length >= 4) {
        setSyncExcelPeriods(true);
      }
      applyParseResult(res.slots, res.unparsed, []);

      if (res.slots.length === 0 && res.unparsed.length > 0) {
        toast.warning(res.unparsed[0].reason);
      } else if (res.slots.length === 0) {
        toast.warning('未在该 Excel 文件中识别到有效课程时段');
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Excel 文件解析失败';
      toast.error(msg);
    } finally {
      setExcelParsing(false);
    }
  };

  const handleExcelFile = async (file: File | undefined) => {
    if (!file) return;
    try {
      const buf = await file.arrayBuffer();
      await handleParseExcelInput(buf, file.name);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '读取 Excel 文件失败');
    }
  };

  const handleExcelFileChange = (
    event: React.ChangeEvent<HTMLInputElement>,
  ) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    void handleExcelFile(file);
  };

  const handleLoadSampleExcel = () => {
    void handleParseExcelInput(SAMPLE_EXCEL_TIMETABLE_HTML, '示例教务课表.xls');
  };

  const handleFileRead = (
    event: React.ChangeEvent<HTMLInputElement>,
    kind: 'ics' | 'csv',
  ) => {
    const file = event.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const content = typeof reader.result === 'string' ? reader.result : '';
      if (kind === 'ics') {
        setIcsText(content);
        const inferred = inferEarliestIcsMonday(content);
        const startToUse = inferred ?? importTermStart;
        if (inferred) {
          setImportTermStart(inferred);
        }
        handleParseIcs(content, startToUse);
      } else {
        setCsvText(content);
        handleParseCsv(content);
      }
    };
    reader.readAsText(file, 'utf-8');
    event.target.value = '';
  };

  const handleLoadSampleIcs = () => {
    setIcsText(SAMPLE_WAKEUP_ICS);
    const sampleTermStart = '2026-09-07';
    setImportTermStart(sampleTermStart);
    handleParseIcs(SAMPLE_WAKEUP_ICS, sampleTermStart);
  };

  const handleLoadSampleCsv = () => {
    setCsvText(SAMPLE_WAKEUP_CSV_WITH_ISSUES);
    handleParseCsv(SAMPLE_WAKEUP_CSV_WITH_ISSUES);
  };

  const handleSuggestMonday = () => {
    const inferred = inferEarliestIcsMonday(icsText);
    if (!inferred) {
      toast.warning('未在 ICS 文本中找到可推断的日期');
      return;
    }
    setImportTermStart(inferred);
    toast.success(`已推断开学周一为 ${inferred}，请重新点击解析查看效果`);
  };

  const manualWeeksCheck = parseWeeksExpression(manualWeeks);

  const handleAddManualSlot = () => {
    const name = manualName.trim();
    const startP = Number(manualStartPeriod);
    const endP = Number(manualEndPeriod);
    if (!name) {
      toast.warning('请输入课程名称');
      return;
    }
    if (
      !Number.isInteger(startP) ||
      !Number.isInteger(endP) ||
      startP < 1 ||
      endP < startP
    ) {
      toast.warning('请填写合法的开始与结束节数');
      return;
    }
    if (manualWeeksCheck.error || manualWeeksCheck.weeks.length === 0) {
      toast.warning(manualWeeksCheck.error ?? '周数格式无效');
      return;
    }

    const id = `manual-slot-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const newDraft: CourseSlotDraft = {
      id,
      courseName: name,
      dayOfWeek: manualDay,
      startPeriod: startP,
      endPeriod: endP,
      weeks: manualWeeksCheck.weeks,
      teacher: manualTeacher.trim(),
      location: manualLocation.trim(),
    };

    setDraftSlots((prev) => [...prev, newDraft]);
    setWeeksInputs((prev) => ({
      ...prev,
      [id]: formatWeeksCompact(manualWeeksCheck.weeks),
    }));
    setHasParsed(true);

    if (resolvingUnparsedIdx !== null) {
      setUnparsedItems((prev) =>
        prev.filter((_, i) => i !== resolvingUnparsedIdx),
      );
      setResolvingUnparsedIdx(null);
    }

    setManualName('');
    setManualTeacher('');
    setManualLocation('');
    toast.success(`已将《${name}》加入导入预览表`);
  };

  const handleQuickFillFromUnparsed = (item: UnparsedItem, idx: number) => {
    const csvParts = item.raw.split(',').map((s) => s.trim());
    if (csvParts.length >= 2 && !item.raw.includes('|')) {
      setManualName(csvParts[0] || '');
      const d = Number(csvParts[1]);
      if (d >= 1 && d <= 7) setManualDay(d as DayOfWeek);
      if (csvParts[2]) setManualStartPeriod(csvParts[2]);
      if (csvParts[3]) setManualEndPeriod(csvParts[3]);
      setManualTeacher(csvParts[4] === '无' ? '' : csvParts[4] || '');
      setManualLocation(csvParts[5] === '无' ? '' : csvParts[5] || '');
      setManualWeeks('1-16');
    } else {
      const titlePart = item.raw.split('|')[0]?.trim() ?? '';
      setManualName(titlePart);
      setManualWeeks('1-16');
    }
    setResolvingUnparsedIdx(idx);
    setActiveTab('manual');
    toast.info('已带入原文信息到手动补录表单，修正后点击加入预览');
  };

  const updateDraftSlot = (
    id: string,
    patch: Partial<Omit<CourseSlotDraft, 'id'>>,
  ) => {
    setDraftSlots((prev) =>
      prev.map((slot) => (slot.id === id ? { ...slot, ...patch } : slot)),
    );
  };

  const handleConfirmImport = () => {
    if (draftSlots.length === 0 && draftFixedEvents.length === 0) {
      toast.warning('没有可导入的课程时段或固定事件');
      return;
    }

    for (const slot of draftSlots) {
      if (!slot.courseName.trim()) {
        toast.error('存在课程名称为空的行，请补充或删除');
        return;
      }
      if (slot.startPeriod > slot.endPeriod) {
        toast.error(`《${slot.courseName}》开始节数不能大于结束节数`);
        return;
      }
      if (slot.weeks.length === 0) {
        toast.error(`《${slot.courseName}》周数无效，请检查`);
        return;
      }
    }

    if (
      activeTab === 'ics' &&
      syncTermStart &&
      importTermStart &&
      importTermStart !== settings.termStartDate
    ) {
      updateSettings({ termStartDate: importTermStart });
    }

    let syncedPeriodsCount = 0;
    if (
      activeTab === 'excel' &&
      syncExcelPeriods &&
      excelMeta?.detectedPeriods &&
      excelMeta.detectedPeriods.length >= 4
    ) {
      updateSettings({ periods: excelMeta.detectedPeriods });
      syncedPeriodsCount = excelMeta.detectedPeriods.length;
    }

    importParsedSchedule(draftSlots, draftFixedEvents, importMode);
    toast.success(
      `已${importMode === 'overwrite' ? '覆盖' : '追加'}导入 ${draftSlots.length} 条课程时段${
        draftFixedEvents.length > 0
          ? `与 ${draftFixedEvents.length} 条固定事件`
          : ''
      }${syncedPeriodsCount > 0 ? `，并同步更新 ${syncedPeriodsCount} 节作息表` : ''}`,
    );
    onClose();
  };

  const handleResetWizard = () => {
    setDraftSlots([]);
    setDraftFixedEvents([]);
    setUnparsedItems([]);
    setWeeksInputs({});
    setExcelMeta(null);
    setHasParsed(false);
    setResolvingUnparsedIdx(null);
  };

  return (
    <GlassModal
      open={open}
      onClose={onClose}
      size="xl"
      title="导入课表"
      subtitle="支持 WakeUp ICS、Excel（.xlsx / .xls）、WakeUp CSV 与手动补录；导入前可在下方逐行校正，确认后才写入正式课表"
      footer={
        <div className="flex w-full flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3 text-xs">
            <span className="font-medium lg-text-secondary">写入方式：</span>
            <label className="inline-flex cursor-pointer items-center gap-1.5">
              <input
                type="radio"
                name="importMode"
                checked={importMode === 'overwrite'}
                onChange={() => setImportMode('overwrite')}
              />
              <span>覆盖当前课表</span>
            </label>
            <label className="inline-flex cursor-pointer items-center gap-1.5">
              <input
                type="radio"
                name="importMode"
                checked={importMode === 'append'}
                onChange={() => setImportMode('append')}
              />
              <span>追加到现有课表</span>
            </label>
          </div>
          <div className="flex items-center gap-2">
            {hasParsed && (
              <GlassButton
                size="sm"
                variant="ghost"
                onClick={handleResetWizard}
              >
                清空预览
              </GlassButton>
            )}
            <GlassButton variant="secondary" size="sm" onClick={onClose}>
              取消
            </GlassButton>
            <GlassButton
              variant="primary"
              size="sm"
              disabled={draftSlots.length === 0 && draftFixedEvents.length === 0}
              icon={<CheckCircle2 className="h-4 w-4" />}
              onClick={handleConfirmImport}
            >
              确认导入 ({draftSlots.length} 条)
            </GlassButton>
          </div>
        </div>
      }
    >
      <div className="space-y-4">
        {/* Segmented Channel Switcher */}
        <div className="lg-nav-track inline-flex flex-wrap items-center gap-1 rounded-2xl p-1 sm:rounded-full">
          <button
            type="button"
            onClick={() => setActiveTab('ics')}
            className={`flex cursor-pointer items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-medium transition-all ${
              activeTab === 'ics'
                ? 'lg-nav-pill-active'
                : 'lg-text-secondary hover:bg-white/35 dark:hover:bg-white/10'
            }`}
          >
            <Calendar className="h-3.5 w-3.5" />
            <span>WakeUp ICS（推荐）</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('excel')}
            className={`flex cursor-pointer items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-medium transition-all ${
              activeTab === 'excel'
                ? 'lg-nav-pill-active'
                : 'lg-text-secondary hover:bg-white/35 dark:hover:bg-white/10'
            }`}
          >
            <Table2 className="h-3.5 w-3.5" />
            <span>Excel (.xlsx / .xls)</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('csv')}
            className={`flex cursor-pointer items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-medium transition-all ${
              activeTab === 'csv'
                ? 'lg-nav-pill-active'
                : 'lg-text-secondary hover:bg-white/35 dark:hover:bg-white/10'
            }`}
          >
            <FileSpreadsheet className="h-3.5 w-3.5" />
            <span>WakeUp CSV</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('manual')}
            className={`flex cursor-pointer items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-medium transition-all ${
              activeTab === 'manual'
                ? 'lg-nav-pill-active'
                : 'lg-text-secondary hover:bg-white/35 dark:hover:bg-white/10'
            }`}
          >
            <Plus className="h-3.5 w-3.5" />
            <span>手动添加</span>
          </button>
        </div>

        {/* Tab: Excel (.xlsx / .xls) */}
        {activeTab === 'excel' && (
          <div className="lg-tile space-y-3 rounded-2xl p-4">
            <div
              onDragOver={(e) => {
                e.preventDefault();
                setIsDraggingExcel(true);
              }}
              onDragLeave={() => setIsDraggingExcel(false)}
              onDrop={(e) => {
                e.preventDefault();
                setIsDraggingExcel(false);
                const file = e.dataTransfer.files?.[0];
                void handleExcelFile(file);
              }}
              className={`flex flex-col items-center justify-center gap-2.5 rounded-2xl border border-dashed px-4 py-6 text-center transition-colors ${
                isDraggingExcel
                  ? 'border-[#007AFF] bg-[#007AFF]/10 dark:border-[#0A84FF] dark:bg-[#0A84FF]/15'
                  : 'border-black/15 bg-white/45 dark:border-white/15 dark:bg-white/[0.04]'
              }`}
            >
              <div className="flex h-10 w-10 items-center justify-center rounded-2xl bg-[#007AFF]/12 text-[#007AFF] dark:bg-[#0A84FF]/20 dark:text-[#0A84FF]">
                <Upload className="h-5 w-5" />
              </div>
              <div className="space-y-1">
                <div className="text-xs font-semibold lg-text-primary">
                  {excelParsing
                    ? '正在本地解析 Excel 课表…'
                    : '拖拽或选择教务系统导出的 Excel 课表文件'}
                </div>
                <p className="text-[11px] leading-relaxed lg-text-muted">
                  原生本地解析 <span className="font-mono">.xlsx</span> 与教务表格{' '}
                  <span className="font-mono">.xls</span>
                  ，自动识别合并单元格、单双周、多课同格，过滤停课记录并忽略个人学号信息
                </p>
              </div>
              <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                <label className="lg-btn lg-btn-primary h-8 cursor-pointer px-3.5 text-xs">
                  <FileUp className="h-3.5 w-3.5" />
                  <span>选择 .xlsx / .xls 文件</span>
                  <input
                    type="file"
                    accept=".xlsx,.xls,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-excel,text/html"
                    className="hidden"
                    onChange={handleExcelFileChange}
                  />
                </label>
                <GlassButton
                  size="sm"
                  variant="ghost"
                  icon={<Sparkles className="h-3.5 w-3.5" />}
                  onClick={handleLoadSampleExcel}
                  disabled={excelParsing}
                >
                  体验示例 Excel 课表
                </GlassButton>
              </div>
            </div>

            {excelMeta && (
              <div className="space-y-2 rounded-2xl border border-black/[0.07] bg-white/55 px-3.5 py-3 text-xs dark:border-white/10 dark:bg-white/[0.05]">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-semibold lg-text-primary">
                    {excelMeta.fileName}
                  </span>
                  <GlassBadge variant="info">
                    {EXCEL_FORMAT_LABELS[excelMeta.format]}
                  </GlassBadge>
                  {excelMeta.detectedTermLabel && (
                    <GlassBadge variant="default">
                      {excelMeta.detectedTermLabel}
                    </GlassBadge>
                  )}
                  {excelMeta.mergedSlotCount > 0 && (
                    <span className="text-[11px] lg-text-secondary">
                      · 自动合并 {excelMeta.mergedSlotCount} 条重复周次
                    </span>
                  )}
                  {excelMeta.skippedCancelledCount > 0 && (
                    <span className="text-[11px] text-amber-700 dark:text-amber-300">
                      · 已过滤 {excelMeta.skippedCancelledCount} 条停课记录
                    </span>
                  )}
                </div>

                {excelMeta.detectedPeriods &&
                  excelMeta.detectedPeriods.length >= 4 && (
                    <label className="flex cursor-pointer items-start gap-2 rounded-xl bg-[#007AFF]/[0.08] px-3 py-2 text-[11.5px] leading-snug lg-text-primary dark:bg-[#0A84FF]/[0.14]">
                      <input
                        type="checkbox"
                        className="mt-0.5 shrink-0"
                        checked={syncExcelPeriods}
                        onChange={(e) => setSyncExcelPeriods(e.target.checked)}
                      />
                      <Clock className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#007AFF] dark:text-[#0A84FF]" />
                      <span className="min-w-0 flex-1">
                        导入时同步更新作息时间表（识别到
                        {excelMeta.detectedCampus
                          ? `${excelMeta.detectedCampus} `
                          : ''}
                        {excelMeta.detectedPeriods.length} 节：
                        {excelMeta.detectedPeriods[0]?.startTime}–
                        {
                          excelMeta.detectedPeriods[
                            excelMeta.detectedPeriods.length - 1
                          ]?.endTime
                        }
                        ）
                      </span>
                    </label>
                  )}
              </div>
            )}
          </div>
        )}

        {/* Tab 1: ICS */}
        {activeTab === 'ics' && (
          <div className="lg-tile space-y-3 rounded-2xl p-4">
            <div className="flex flex-wrap items-end gap-3">
              <GlassInput
                label="学期第一周周一（用于反推周次）"
                type="date"
                value={importTermStart}
                onChange={(e) => setImportTermStart(e.target.value)}
                containerClassName="w-48"
              />
              <GlassButton
                size="sm"
                variant="secondary"
                icon={<Wand2 className="h-3.5 w-3.5" />}
                onClick={handleSuggestMonday}
                disabled={!icsText.trim()}
              >
                自动推断开学周一
              </GlassButton>
              <label className="inline-flex cursor-pointer items-center gap-1.5 pb-2 text-xs lg-text-secondary">
                <input
                  type="checkbox"
                  checked={syncTermStart}
                  onChange={(e) => setSyncTermStart(e.target.checked)}
                />
                <span>导入时同步更新学期开学日期</span>
              </label>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <label className="lg-btn lg-btn-secondary h-8 cursor-pointer px-3 text-xs">
                <FileUp className="h-3.5 w-3.5" />
                <span>选择 .ics 文件</span>
                <input
                  type="file"
                  accept=".ics,text/calendar"
                  className="hidden"
                  onChange={(e) => handleFileRead(e, 'ics')}
                />
              </label>
              <GlassButton
                size="sm"
                variant="ghost"
                icon={<Sparkles className="h-3.5 w-3.5" />}
                onClick={handleLoadSampleIcs}
              >
                填入示例 ICS
              </GlassButton>
              <GlassButton
                size="sm"
                variant="primary"
                onClick={() => handleParseIcs()}
                disabled={!icsText.trim()}
                className="ml-auto"
              >
                解析 ICS 预览
              </GlassButton>
            </div>

            <GlassTextarea
              rows={4}
              placeholder="或直接粘贴 WakeUp 导出的 .ics 日历文本（BEGIN:VCALENDAR ...）"
              value={icsText}
              onChange={(e) => setIcsText(e.target.value)}
              className="font-mono text-xs"
            />
          </div>
        )}

        {/* Tab 2: CSV */}
        {activeTab === 'csv' && (
          <div className="lg-tile space-y-3 rounded-2xl p-4">
            <div className="flex flex-wrap items-center gap-2">
              <label className="lg-btn lg-btn-secondary h-8 cursor-pointer px-3 text-xs">
                <FileUp className="h-3.5 w-3.5" />
                <span>选择 .csv 文件</span>
                <input
                  type="file"
                  accept=".csv,text/csv,text/plain"
                  className="hidden"
                  onChange={(e) => handleFileRead(e, 'csv')}
                />
              </label>
              <GlassButton
                size="sm"
                variant="ghost"
                icon={<Sparkles className="h-3.5 w-3.5" />}
                onClick={handleLoadSampleCsv}
              >
                填入示例 CSV（含 2 条待确认）
              </GlassButton>
              <GlassButton
                size="sm"
                variant="primary"
                onClick={() => handleParseCsv()}
                disabled={!csvText.trim()}
                className="ml-auto"
              >
                解析 CSV 预览
              </GlassButton>
            </div>

            <GlassTextarea
              rows={5}
              placeholder="表头示例：课程名称,星期,开始节数,结束节数,老师,地点,周数"
              value={csvText}
              onChange={(e) => setCsvText(e.target.value)}
              className="font-mono text-xs"
            />
          </div>
        )}

        {/* Tab 3: Manual Add */}
        {activeTab === 'manual' && (
          <div className="lg-tile space-y-3 rounded-2xl p-4">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-6">
              <GlassInput
                label="课程名称 *"
                placeholder="如：数据结构"
                value={manualName}
                onChange={(e) => setManualName(e.target.value)}
                containerClassName="sm:col-span-2"
              />
              <GlassSelect
                label="星期 *"
                value={String(manualDay)}
                onChange={(e) =>
                  setManualDay(Number(e.target.value) as DayOfWeek)
                }
                options={([1, 2, 3, 4, 5, 6, 7] as DayOfWeek[]).map((d) => ({
                  value: String(d),
                  label: DAY_LABELS[d],
                }))}
              />
              <GlassInput
                label="开始节数 *"
                type="number"
                min={1}
                max={20}
                value={manualStartPeriod}
                onChange={(e) => setManualStartPeriod(e.target.value)}
              />
              <GlassInput
                label="结束节数 *"
                type="number"
                min={1}
                max={20}
                value={manualEndPeriod}
                onChange={(e) => setManualEndPeriod(e.target.value)}
              />
              <GlassInput
                label="周数表达式 *"
                placeholder="1-16 或 1-5、7-11单"
                value={manualWeeks}
                onChange={(e) => setManualWeeks(e.target.value)}
                error={manualWeeks.trim() ? manualWeeksCheck.error : undefined}
              />
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-6">
              <GlassInput
                label="授课教师（可选）"
                placeholder="可留空"
                value={manualTeacher}
                onChange={(e) => setManualTeacher(e.target.value)}
                containerClassName="sm:col-span-2"
              />
              <GlassInput
                label="上课地点（可选）"
                placeholder="如：教三-201"
                value={manualLocation}
                onChange={(e) => setManualLocation(e.target.value)}
                containerClassName="sm:col-span-2"
              />
              <div className="flex items-end sm:col-span-2">
                <GlassButton
                  variant="primary"
                  size="sm"
                  fullWidth
                  icon={<Plus className="h-4 w-4" />}
                  onClick={handleAddManualSlot}
                >
                  {resolvingUnparsedIdx !== null
                    ? '完成补录并加入预览'
                    : '添加到待导入预览'}
                </GlassButton>
              </div>
            </div>
          </div>
        )}

        {/* Unparsed / Pending Confirmation List (AC-01, AC-02) */}
        {unparsedItems.length > 0 && (
          <div className="rounded-2xl border border-amber-500/40 bg-amber-500/10 p-4">
            <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-sm font-semibold text-amber-800 dark:text-amber-200">
                <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
                <span>
                  待确认清单（{unparsedItems.length} 条未自动导入，已保留原文）
                </span>
              </div>
              <GlassBadge variant="warning">不会静默丢弃</GlassBadge>
            </div>
            <div className="space-y-2">
              {unparsedItems.map((item, idx) => (
                <div
                  key={`${item.line}-${idx}`}
                  className="lg-tile flex flex-wrap items-start justify-between gap-2 rounded-2xl px-3.5 py-2.5 text-xs"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <GlassBadge variant="warning">第 {item.line} 行</GlassBadge>
                      <span className="font-medium text-amber-900 dark:text-amber-100">
                        {item.reason}
                      </span>
                    </div>
                    <div className="break-all rounded-lg bg-slate-900/5 px-2.5 py-1 font-mono text-[11px] lg-text-secondary dark:bg-white/5">
                      {item.raw}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <GlassButton
                      size="xs"
                      variant="secondary"
                      onClick={() => handleQuickFillFromUnparsed(item, idx)}
                    >
                      手填补录
                    </GlassButton>
                    <GlassButton
                      size="xs"
                      variant="ghost"
                      onClick={() =>
                        setUnparsedItems((prev) =>
                          prev.filter((_, i) => i !== idx),
                        )
                      }
                    >
                      忽略
                    </GlassButton>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Fixed Events Preview (from ICS all-day events) */}
        {draftFixedEvents.length > 0 && (
          <div className="rounded-2xl border border-sky-500/35 bg-sky-500/8 p-3.5">
            <div className="mb-2 text-xs font-semibold lg-text-primary">
              识别到的全天/固定事件（{draftFixedEvents.length} 条）
            </div>
            <div className="flex flex-wrap gap-2">
              {draftFixedEvents.map((ev) => (
                <div
                  key={ev.id}
                  className="lg-tile inline-flex items-center gap-2 rounded-full px-3 py-1 text-xs"
                >
                  <span className="font-medium lg-text-primary">
                    {ev.title}
                  </span>
                  <span className="lg-text-muted">
                    {ev.startTime.slice(0, 10)}
                  </span>
                  <button
                    type="button"
                    className="cursor-pointer text-rose-500 hover:text-rose-600"
                    onClick={() =>
                      setDraftFixedEvents((prev) =>
                        prev.filter((x) => x.id !== ev.id),
                      )
                    }
                    aria-label={`移除事件 ${ev.title}`}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Editable Preview Table (FR-105) */}
        {hasParsed && (
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <div className="text-xs font-semibold lg-text-primary">
                解析预览与校正（共 {draftSlots.length} 条，可直接编辑任意单元格）
              </div>
              <GlassBadge variant="info">确认前不会写入正式课表</GlassBadge>
            </div>

            {draftSlots.length === 0 ? (
              <div className="lg-tile rounded-2xl p-6 text-center text-xs lg-text-muted">
                当前预览表为空，请检查文件内容或使用上方标签手动添加。
              </div>
            ) : (
              <div className="lg-tile lg-scroll max-h-72 overflow-y-auto rounded-2xl">
                <table className="w-full border-collapse text-left text-xs">
                  <thead className="sticky top-0 z-10 bg-white/75 text-[11px] font-semibold backdrop-blur-md lg-text-secondary dark:bg-slate-900/80">
                    <tr>
                      <th className="px-3 py-2.5">课程名称</th>
                      <th className="w-24 px-2 py-2.5">星期</th>
                      <th className="w-28 px-2 py-2.5">节次</th>
                      <th className="w-36 px-2 py-2.5">周次</th>
                      <th className="w-24 px-2 py-2.5">教师</th>
                      <th className="w-32 px-2 py-2.5">地点</th>
                      <th className="w-12 px-2 py-2.5 text-right">删</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/40 dark:divide-white/10">
                    {draftSlots.map((slot) => {
                      const weekRaw =
                        weeksInputs[slot.id] ?? formatWeeksCompact(slot.weeks);
                      const weekCheck = parseWeeksExpression(weekRaw);
                      return (
                        <tr
                          key={slot.id}
                          className={
                            slot.needsReview ? 'bg-amber-500/12' : undefined
                          }
                        >
                          <td className="px-2 py-1.5">
                            <input
                              type="text"
                              value={slot.courseName}
                              onChange={(e) =>
                                updateDraftSlot(slot.id, {
                                  courseName: e.target.value,
                                })
                              }
                              className="lg-input h-7 px-2 text-xs"
                            />
                            {slot.note && (
                              <div className="mt-0.5 text-[10px] text-amber-700 dark:text-amber-300">
                                {slot.note}
                              </div>
                            )}
                          </td>
                          <td className="px-1.5 py-1.5">
                            <select
                              value={slot.dayOfWeek}
                              onChange={(e) =>
                                updateDraftSlot(slot.id, {
                                  dayOfWeek: Number(e.target.value) as DayOfWeek,
                                })
                              }
                              className="lg-input h-7 px-1.5 text-xs"
                            >
                              {([1, 2, 3, 4, 5, 6, 7] as DayOfWeek[]).map(
                                (d) => (
                                  <option key={d} value={d}>
                                    {DAY_LABELS[d]}
                                  </option>
                                ),
                              )}
                            </select>
                          </td>
                          <td className="px-1.5 py-1.5">
                            <div className="flex items-center gap-1">
                              <input
                                type="number"
                                min={1}
                                max={20}
                                value={slot.startPeriod}
                                onChange={(e) =>
                                  updateDraftSlot(slot.id, {
                                    startPeriod: Math.max(
                                      1,
                                      Number(e.target.value) || 1,
                                    ),
                                  })
                                }
                                className="lg-input h-7 w-11 px-1.5 text-center text-xs"
                              />
                              <span>-</span>
                              <input
                                type="number"
                                min={1}
                                max={20}
                                value={slot.endPeriod}
                                onChange={(e) =>
                                  updateDraftSlot(slot.id, {
                                    endPeriod: Math.max(
                                      1,
                                      Number(e.target.value) || 1,
                                    ),
                                  })
                                }
                                className="lg-input h-7 w-11 px-1.5 text-center text-xs"
                              />
                            </div>
                          </td>
                          <td className="px-1.5 py-1.5">
                            <input
                              type="text"
                              value={weekRaw}
                              onChange={(e) => {
                                const val = e.target.value;
                                setWeeksInputs((prev) => ({
                                  ...prev,
                                  [slot.id]: val,
                                }));
                                const parsed = parseWeeksExpression(val);
                                if (!parsed.error && parsed.weeks.length > 0) {
                                  updateDraftSlot(slot.id, {
                                    weeks: parsed.weeks,
                                  });
                                }
                              }}
                              className={`lg-input h-7 px-2 text-xs ${
                                weekCheck.error ? 'lg-input-error' : ''
                              }`}
                            />
                          </td>
                          <td className="px-1.5 py-1.5">
                            <input
                              type="text"
                              value={slot.teacher}
                              onChange={(e) =>
                                updateDraftSlot(slot.id, {
                                  teacher: e.target.value,
                                })
                              }
                              className="lg-input h-7 px-2 text-xs"
                            />
                          </td>
                          <td className="px-1.5 py-1.5">
                            <input
                              type="text"
                              value={slot.location}
                              onChange={(e) =>
                                updateDraftSlot(slot.id, {
                                  location: e.target.value,
                                })
                              }
                              className="lg-input h-7 px-2 text-xs"
                            />
                          </td>
                          <td className="px-1.5 py-1.5 text-right">
                            <button
                              type="button"
                              aria-label="删除行"
                              onClick={() =>
                                setDraftSlots((prev) =>
                                  prev.filter((item) => item.id !== slot.id),
                                )
                              }
                              className="lg-btn lg-btn-ghost h-7 w-7 p-0 text-rose-500"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </div>
    </GlassModal>
  );
}
