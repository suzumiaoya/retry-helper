/**
 * WakeUp CSV timetable parser & week expression expander (FR-101..103, Section 9.1, AC-01).
 * Pure TypeScript — zero DOM, zero network.
 */

import type {
  CourseSlotDraft,
  DayOfWeek,
  ParseResult,
  UnparsedItem,
} from '../types';

const MIN_WEEK = 1;
const MAX_WEEK = 30;
const MIN_PERIOD = 1;
const MAX_PERIOD = 20;

/** Normalize fullwidth digits, punctuation, and dash variants to ASCII equivalents. */
function normalizeFullwidth(input: string): string {
  let out = '';
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    // Fullwidth ASCII variants (！..～ : 0xFF01..0xFF5E)
    if (code >= 0xff01 && code <= 0xff5e) {
      out += String.fromCharCode(code - 0xfee0);
    } else if (code === 0x3000) {
      out += ' ';
    } else {
      out += input[i];
    }
  }
  return out
    .replace(/[—–−―~～至到]/g, '-')
    .replace(/[，]/g, ',')
    .replace(/[；]/g, ';');
}

/**
 * Parse a WakeUp weeks expression into a sorted, deduplicated integer array.
 *
 * Supported syntax:
 * - Ranges: `1-16`, `１－１６`
 * - Odd/even parity: `1-5、7-11单`, `3-8双`, `1-16周(双)`, `1-16(单)`, `1-16单周`
 * - Multi-segment separators: `、` `,` `;`
 * - Single weeks: `4`, `第4周`
 * - Validates all weeks within [1, 30]; otherwise returns `{ weeks: [], error }`.
 */
export function parseWeeksExpression(raw: string): {
  weeks: number[];
  error?: string;
} {
  if (typeof raw !== 'string') {
    return { weeks: [], error: '周数为空' };
  }

  const normalized = normalizeFullwidth(raw).trim();
  if (!normalized) {
    return { weeks: [], error: '周数为空' };
  }

  // Split by Chinese pause 、, comma, or semicolon
  const rawSegments = normalized
    .split(/[、,;]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  if (rawSegments.length === 0) {
    return { weeks: [], error: `无法解析周数表达式: "${raw}"` };
  }

  const weekSet = new Set<number>();

  for (const segOriginal of rawSegments) {
    let seg = segOriginal.replace(/\s+/g, '');

    // Detect parity marker: (单) / (双) / 单周 / 双周 / 单 / 双
    let parity: 'all' | 'odd' | 'even' = 'all';
    const hasOdd = /\(单\)|单周|单/.test(seg);
    const hasEven = /\(双\)|双周|双/.test(seg);

    if (hasOdd && hasEven) {
      return {
        weeks: [],
        error: `周数段 "${segOriginal}" 同时包含单双周标记`,
      };
    }

    if (hasOdd) {
      parity = 'odd';
      seg = seg.replace(/\(单\)|单周|单/g, '');
    } else if (hasEven) {
      parity = 'even';
      seg = seg.replace(/\(双\)|双周|双/g, '');
    }

    // Remove optional leading "第" and trailing/embedded "周" and empty parens
    seg = seg.replace(/^第/, '').replace(/周/g, '').replace(/\(\)/g, '');

    // Match either "start-end" or single integer "week"
    const rangeMatch = /^(\d+)-(\d+)$/.exec(seg);
    const singleMatch = /^(\d+)$/.exec(seg);

    if (rangeMatch) {
      const start = Number(rangeMatch[1]);
      const end = Number(rangeMatch[2]);

      if (start > end) {
        return {
          weeks: [],
          error: `周数范围起始大于结束: "${segOriginal}"`,
        };
      }
      if (start < MIN_WEEK || end > MAX_WEEK) {
        return {
          weeks: [],
          error: `周数超出允许范围 (${MIN_WEEK}-${MAX_WEEK}): "${segOriginal}"`,
        };
      }

      let added = 0;
      for (let w = start; w <= end; w++) {
        if (parity === 'odd' && w % 2 === 0) continue;
        if (parity === 'even' && w % 2 !== 0) continue;
        weekSet.add(w);
        added++;
      }

      if (added === 0) {
        return {
          weeks: [],
          error: `周数段 "${segOriginal}" 展开后不包含有效周次`,
        };
      }
    } else if (singleMatch) {
      const week = Number(singleMatch[1]);
      if (week < MIN_WEEK || week > MAX_WEEK) {
        return {
          weeks: [],
          error: `周数超出允许范围 (${MIN_WEEK}-${MAX_WEEK}): "${segOriginal}"`,
        };
      }
      if (
        (parity === 'odd' && week % 2 === 0) ||
        (parity === 'even' && week % 2 !== 0)
      ) {
        return {
          weeks: [],
          error: `周数 "${segOriginal}" 与单双周标记矛盾`,
        };
      }
      weekSet.add(week);
    } else {
      return {
        weeks: [],
        error: `无法解析周数表达式片段: "${segOriginal}"`,
      };
    }
  }

  const weeks = Array.from(weekSet).sort((a, b) => a - b);
  if (weeks.length === 0) {
    return { weeks: [], error: `周数表达式无有效周次: "${raw}"` };
  }

  return { weeks };
}

interface ParsedCsvRow {
  line: number;
  raw: string;
  fields: string[];
}

/**
 * RFC 4180-compatible CSV tokenizer preserving 1-indexed source line numbers and raw text.
 * Handles UTF-8 BOM, CRLF/LF/CR, quoted fields with embedded commas, escaped quotes (""),
 * and embedded newlines inside quotes.
 */
function parseCsvRows(text: string): ParsedCsvRow[] {
  const cleaned = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const rows: ParsedCsvRow[] = [];

  let fields: string[] = [];
  let currentField = '';
  let inQuotes = false;
  let currentLine = 1;
  let rowStartLine = 1;
  let rowRaw = '';

  const pushRow = () => {
    fields.push(currentField);
    rows.push({
      line: rowStartLine,
      raw: rowRaw,
      fields,
    });
    fields = [];
    currentField = '';
    rowRaw = '';
  };

  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    const next = cleaned[i + 1];

    if (inQuotes) {
      if (ch === '"') {
        if (next === '"') {
          currentField += '"';
          rowRaw += '""';
          i++;
        } else {
          inQuotes = false;
          rowRaw += '"';
        }
      } else {
        if (ch === '\r' && next === '\n') {
          currentField += '\n';
          rowRaw += '\n';
          currentLine++;
          i++;
        } else if (ch === '\n' || ch === '\r') {
          currentField += '\n';
          rowRaw += '\n';
          currentLine++;
        } else {
          currentField += ch;
          rowRaw += ch;
        }
      }
    } else {
      if (ch === '"' && currentField.length === 0) {
        inQuotes = true;
        rowRaw += '"';
      } else if (ch === ',') {
        fields.push(currentField);
        currentField = '';
        rowRaw += ',';
      } else if (ch === '\r' && next === '\n') {
        pushRow();
        currentLine++;
        rowStartLine = currentLine;
        i++;
      } else if (ch === '\n' || ch === '\r') {
        pushRow();
        currentLine++;
        rowStartLine = currentLine;
      } else {
        currentField += ch;
        rowRaw += ch;
      }
    }
  }

  // Push final row if any content remains
  if (rowRaw.length > 0 || fields.length > 0 || currentField.length > 0) {
    pushRow();
  }

  return rows;
}

const CHINESE_DAY_MAP: Record<string, DayOfWeek> = {
  一: 1,
  二: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  日: 7,
  天: 7,
};

function parseDayOfWeek(raw: string): DayOfWeek | null {
  const normalized = normalizeFullwidth(raw).trim();
  if (!normalized) return null;

  if (/^[1-7]$/.test(normalized)) {
    return Number(normalized) as DayOfWeek;
  }

  const cnMatch = /^(?:星期|周)?([一二三四五六日天])$/.exec(normalized);
  if (cnMatch) {
    return CHINESE_DAY_MAP[cnMatch[1]] ?? null;
  }

  return null;
}

function parseStrictPositiveInt(raw: string): number | null {
  const normalized = normalizeFullwidth(raw).trim();
  if (!/^\d+$/.test(normalized)) {
    return null;
  }
  return Number(normalized);
}

function cleanOptionalField(raw: string | undefined): string {
  if (!raw) return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '无') {
    return '';
  }
  return trimmed;
}

type CanonicalColumn =
  | 'courseName'
  | 'dayOfWeek'
  | 'startPeriod'
  | 'endPeriod'
  | 'teacher'
  | 'location'
  | 'weeks';

const HEADER_ALIAS_MAP: Record<string, CanonicalColumn> = {
  课程名称: 'courseName',
  课程名: 'courseName',
  课程: 'courseName',
  星期: 'dayOfWeek',
  周几: 'dayOfWeek',
  开始节数: 'startPeriod',
  开始节次: 'startPeriod',
  起始节数: 'startPeriod',
  结束节数: 'endPeriod',
  结束节次: 'endPeriod',
  老师: 'teacher',
  教师: 'teacher',
  任课教师: 'teacher',
  地点: 'location',
  教室: 'location',
  上课地点: 'location',
  周数: 'weeks',
  周次: 'weeks',
};

/**
 * Parse a WakeUp CSV timetable string into CourseSlotDraft[] and UnparsedItem[].
 *
 * - Strips UTF-8 BOM
 * - Ignores blank lines
 * - Handles quoted fields with embedded commas
 * - Identifies columns by header name in any order
 * - Supports fullwidth digits for day & periods
 * - Treats empty or "无" teacher/location as ""
 * - Never silently drops any invalid/out-of-range row; records it in `unparsed`
 */
export function parseWakeUpCsv(text: string): ParseResult {
  const slots: CourseSlotDraft[] = [];
  const unparsed: UnparsedItem[] = [];

  if (!text || !text.trim()) {
    return { slots, unparsed };
  }

  const allRows = parseCsvRows(text);
  // Filter out completely blank lines
  const nonBlankRows = allRows.filter((row) =>
    row.fields.some((f) => f.trim().length > 0)
  );

  if (nonBlankRows.length === 0) {
    return { slots, unparsed };
  }

  const headerRow = nonBlankRows[0];
  const colIndex: Partial<Record<CanonicalColumn, number>> = {};

  headerRow.fields.forEach((cell, idx) => {
    const key = cell.trim();
    const canonical = HEADER_ALIAS_MAP[key];
    if (canonical && colIndex[canonical] === undefined) {
      colIndex[canonical] = idx;
    }
  });

  const requiredCols: Array<{ key: CanonicalColumn; label: string }> = [
    { key: 'courseName', label: '课程名称' },
    { key: 'dayOfWeek', label: '星期' },
    { key: 'startPeriod', label: '开始节数' },
    { key: 'endPeriod', label: '结束节数' },
    { key: 'weeks', label: '周数' },
  ];

  const missingCols = requiredCols.filter((c) => colIndex[c.key] === undefined);
  if (missingCols.length > 0) {
    unparsed.push({
      line: headerRow.line,
      reason: `表头缺少必需列: ${missingCols.map((c) => c.label).join('、')}`,
      raw: headerRow.raw,
    });
    return { slots, unparsed };
  }

  const getCell = (fields: string[], col: CanonicalColumn): string => {
    const idx = colIndex[col];
    if (idx === undefined || idx >= fields.length) return '';
    return fields[idx];
  };

  for (let i = 1; i < nonBlankRows.length; i++) {
    const row = nonBlankRows[i];
    const reasons: string[] = [];

    const courseName = getCell(row.fields, 'courseName').trim();
    if (!courseName) {
      reasons.push('课程名称为空');
    }

    const rawDay = getCell(row.fields, 'dayOfWeek');
    const dayOfWeek = parseDayOfWeek(rawDay);
    if (dayOfWeek === null) {
      reasons.push(`星期无效("${rawDay.trim()}")，需为 1-7`);
    }

    const rawStart = getCell(row.fields, 'startPeriod');
    const rawEnd = getCell(row.fields, 'endPeriod');
    const startPeriod = parseStrictPositiveInt(rawStart);
    const endPeriod = parseStrictPositiveInt(rawEnd);

    if (startPeriod === null || startPeriod < MIN_PERIOD || startPeriod > MAX_PERIOD) {
      reasons.push(`开始节数无效("${rawStart.trim()}")`);
    }
    if (endPeriod === null || endPeriod < MIN_PERIOD || endPeriod > MAX_PERIOD) {
      reasons.push(`结束节数无效("${rawEnd.trim()}")`);
    }
    if (
      startPeriod !== null &&
      endPeriod !== null &&
      startPeriod > endPeriod
    ) {
      reasons.push(`开始节数(${startPeriod})大于结束节数(${endPeriod})`);
    }

    const rawWeeks = getCell(row.fields, 'weeks');
    const weekRes = parseWeeksExpression(rawWeeks);
    if (weekRes.error || weekRes.weeks.length === 0) {
      reasons.push(weekRes.error ?? `周数解析失败("${rawWeeks.trim()}")`);
    }

    if (reasons.length > 0) {
      unparsed.push({
        line: row.line,
        reason: reasons.join('；'),
        raw: row.raw,
      });
      continue;
    }

    const teacher = cleanOptionalField(getCell(row.fields, 'teacher'));
    const location = cleanOptionalField(getCell(row.fields, 'location'));

    slots.push({
      id: `csv-slot-L${row.line}-${slots.length + 1}`,
      courseName,
      dayOfWeek: dayOfWeek!,
      startPeriod: startPeriod!,
      endPeriod: endPeriod!,
      weeks: weekRes.weeks,
      teacher,
      location,
      sourceLine: row.line,
    });
  }

  return { slots, unparsed };
}

/**
 * Clean 6-course WakeUp CSV sample featuring odd/even weeks, multi-segment weeks,
 * multi-period classes, and core CS courses (《数据结构》《计算机组成原理》等).
 */
export const SAMPLE_WAKEUP_CSV = `课程名称,星期,开始节数,结束节数,老师,地点,周数
数据结构,1,1,2,张明,教三-201,1-16
数据结构,3,3,4,张明,教三-201,1-16
计算机组成原理,2,1,2,李华,信工楼-402,1-16
计算机组成原理,4,5,6,李华,信工楼-402,1-16
操作系统,1,5,6,王磊,教二-105,1-5、7-11单
操作系统,2,5,6,王磊,教二-105,2-16双
操作系统,5,1,2,王磊,教二-105,1-16
高等数学,1,3,4,赵敏,主楼-301,1-16
高等数学,4,1,2,赵敏,主楼-301,1-16
软件工程,3,5,6,陈刚,软件楼-208,1-16
软件工程,5,5,6,陈刚,软件楼-208,2-16周(双)
大学英语,2,3,4,林芳,无,1-16
大学英语,4,3,4,无,外语楼-102,4`;

/**
 * WakeUp CSV sample containing 2 intentional invalid rows for AC-01 & AC-12 demonstration:
 * - Row with out-of-range week expression (`1-35`)
 * - Row with invalid period order (`startPeriod=7 > endPeriod=5`)
 */
export const SAMPLE_WAKEUP_CSV_WITH_ISSUES = `${SAMPLE_WAKEUP_CSV}
人工智能导论,3,7,8,周洋,创新楼-305,1-35
数据库系统原理,5,7,5,孙悦,教一-108,1-16`;
