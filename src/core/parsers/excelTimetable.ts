/**
 * Zero-dependency pure TypeScript Excel (.xlsx / .xls) timetable parser.
 *
 * Supports:
 * - OOXML .xlsx (ZIP with Central Directory & Stored/Deflate via DecompressionStream)
 * - HTML-as-.xls (UTF-8 / GB18030, rowspan/colspan 2D occupancy grid)
 * - SpreadsheetML 2003 XML .xls (<Workbook>/<Row>/<Cell ss:MergeDown ss:MergeAcross ss:Index>)
 * - Legacy binary OLE2/BIFF8 .xls detection with actionable guidance
 *
 * Layouts:
 * - Weekly matrix (树维/金智, 正方/强智/通用 multi-entry cells, 停课 filtering, slot merging, bell schedule)
 * - Flat tabular (WakeUp-style header rows)
 *
 * Pure TypeScript — zero DOM, zero external packages, zero network.
 */

import type {
  CourseSlotDraft,
  DayOfWeek,
  ParseResult,
  PeriodItem,
  UnparsedItem,
} from '../types';
import { parseWeeksExpression } from './wakeupCsv';

// ============================================================================
// Public Types
// ============================================================================

export type ExcelFormat =
  | 'xlsx'
  | 'html-xls'
  | 'xml-xls'
  | 'biff-xls'
  | 'unknown';

export interface ExcelParseResult extends ParseResult {
  slots: CourseSlotDraft[];
  unparsed: UnparsedItem[];
  format: ExcelFormat;
  sheetName?: string;
  detectedTermLabel?: string;
  detectedPeriods?: PeriodItem[];
  detectedCampus?: string;
  skippedCancelledCount: number;
  mergedSlotCount: number;
}

// ============================================================================
// Internal Grid Types & Constants
// ============================================================================

interface GridCell {
  /** 0-indexed top-left row */
  row: number;
  /** 0-indexed top-left column */
  col: number;
  rowSpan: number;
  colSpan: number;
  text: string;
}

interface SheetGrid {
  sheetName?: string;
  rowCount: number;
  colCount: number;
  cells: GridCell[];
  occupancy: Map<string, GridCell>;
  /** Optional non-table lines appearing before or after tables (HTML exports) */
  preLines?: string[];
  postLines?: string[];
}

const MIN_PERIOD = 1;
const MAX_PERIOD = 20;

const ZIP_LOCAL_HEADER_SIG = 0x04034b50;
const ZIP_CENTRAL_DIR_SIG = 0x02014b50;
const ZIP_EOCD_SIG = 0x06054b50;

const OLE2_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1] as const;

// ============================================================================
// General Text / Decoding Utilities
// ============================================================================

function gridKey(row: number, col: number): string {
  return `${row},${col}`;
}

function normalizeFullwidth(input: string): string {
  let out = '';
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code >= 0xff01 && code <= 0xff5e) {
      out += String.fromCharCode(code - 0xfee0);
    } else if (code === 0x3000) {
      out += ' ';
    } else {
      out += input[i];
    }
  }
  return out;
}

function decodeNumericCodePoint(num: number): string {
  if (!Number.isFinite(num) || num < 0 || num > 0x10ffff) {
    return '';
  }
  if (num === 0x0d) return '\r';
  if (num === 0x0a) return '\n';
  if (num === 0xa0) return ' ';
  if (num === 0x200b || num === 0xfeff) return '';
  try {
    return String.fromCodePoint(num);
  } catch {
    return '';
  }
}

function decodeXmlEntities(text: string): string {
  // Handle OOXML escaped control sequences like _x000D__x000A_ and _x000A_
  let out = text
    .replace(/_x000[dD]__x000[aA]_/g, '\n')
    .replace(/_x000[dD]_/g, '\n')
    .replace(/_x000[aA]_/g, '\n')
    .replace(/_x0009_/g, '\t');

  // Numeric character references
  out = out.replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) =>
    decodeNumericCodePoint(parseInt(hex, 16))
  );
  out = out.replace(/&#(\d+);/g, (_, dec: string) =>
    decodeNumericCodePoint(parseInt(dec, 10))
  );

  // Named entities (decode &amp; last!)
  out = out
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&ldquo;/gi, '“')
    .replace(/&rdquo;/gi, '”')
    .replace(/&lsquo;/gi, '‘')
    .replace(/&rsquo;/gi, '’')
    .replace(/&mdash;/gi, '—')
    .replace(/&ndash;/gi, '–')
    .replace(/&hellip;/gi, '…')
    .replace(/&amp;/gi, '&');

  return out;
}

function normalizeCellText(raw: string): string {
  const normalized = raw
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/[\u00a0\u2002\u2003\u2009\u3000]/g, ' ')
    .replace(/[\u200b\ufeff]/g, '');

  const lines = normalized.split('\n').map((line) =>
    line.replace(/[ \t]+/g, ' ').trim()
  );

  // Trim leading & trailing empty lines while keeping internal blank lines collapsed to at most 1
  const out: string[] = [];
  for (const line of lines) {
    if (line.length === 0) {
      if (out.length > 0 && out[out.length - 1] !== '') {
        out.push('');
      }
    } else {
      out.push(line);
    }
  }
  while (out.length > 0 && out[out.length - 1] === '') {
    out.pop();
  }
  return out.join('\n');
}

function decodeTextBytes(bytes: Uint8Array): string {
  if (bytes.length >= 2) {
    if (bytes[0] === 0xff && bytes[1] === 0xfe) {
      try {
        return new TextDecoder('utf-16le').decode(bytes.subarray(2));
      } catch {
        // fall through
      }
    }
    if (bytes[0] === 0xfe && bytes[1] === 0xff) {
      try {
        return new TextDecoder('utf-16be').decode(bytes.subarray(2));
      } catch {
        // fall through
      }
    }
  }

  const start =
    bytes.length >= 3 &&
    bytes[0] === 0xef &&
    bytes[1] === 0xbb &&
    bytes[2] === 0xbf
      ? 3
      : 0;
  const payload = start > 0 ? bytes.subarray(start) : bytes;

  try {
    const utf8 = new TextDecoder('utf-8', { fatal: true }).decode(payload);
    if (!utf8.includes('\uFFFD')) {
      return utf8;
    }
  } catch {
    // Invalid UTF-8 byte sequence -> fall back to GB18030
  }

  for (const encoding of ['gb18030', 'gbk']) {
    try {
      return new TextDecoder(encoding, { fatal: false }).decode(payload);
    } catch {
      // Encoding unavailable in runtime
    }
  }

  return new TextDecoder('utf-8', { fatal: false }).decode(payload);
}

function startsWithMagic(bytes: Uint8Array, magic: readonly number[]): boolean {
  if (bytes.length < magic.length) return false;
  for (let i = 0; i < magic.length; i++) {
    if (bytes[i] !== magic[i]) return false;
  }
  return true;
}

const CHINESE_DIGIT_MAP: Record<string, number> = {
  零: 0,
  〇: 0,
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
};

function parseChineseOrArabicInt(raw: string): number | null {
  const s = normalizeFullwidth(raw).trim();
  if (!s) return null;
  if (/^\d+$/.test(s)) {
    return Number(s);
  }
  if (s === '十') return 10;
  if (s.includes('十')) {
    const parts = s.split('十');
    if (parts.length !== 2) return null;
    const tens = parts[0] === '' ? 1 : CHINESE_DIGIT_MAP[parts[0]];
    const ones = parts[1] === '' ? 0 : CHINESE_DIGIT_MAP[parts[1]];
    if (tens === undefined || ones === undefined) return null;
    return tens * 10 + ones;
  }
  if (s.length === 1 && CHINESE_DIGIT_MAP[s] !== undefined) {
    return CHINESE_DIGIT_MAP[s];
  }
  return null;
}

function normalizeTimeHHmm(hourStr: string, minStr: string): string | null {
  const h = Number(hourStr);
  const m = Number(minStr);
  if (!Number.isInteger(h) || !Number.isInteger(m)) return null;
  if (h < 0 || h > 23 || m < 0 || m > 59) return null;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function isPiiText(text: string): boolean {
  return /(?:学号|学生姓名|准考证号|身份证|手机号|联系电话|一卡通号)\s*[:：]?/i.test(
    text
  );
}

// ============================================================================
// Pure TypeScript ZIP Reader (EOCD + Central Directory + Deflate-Raw)
// ============================================================================

interface ZipEntry {
  name: string;
  compressionMethod: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

async function inflateRaw(compressed: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('当前运行环境不支持 DecompressionStream，无法解压 .xlsx 文件');
  }
  const ds = new DecompressionStream('deflate-raw');
  const writer = ds.writable.getWriter();
  const reader = ds.readable.getReader();

  // Copy to an owned ArrayBuffer-backed Uint8Array for strict BufferSource typing
  const inputCopy = new Uint8Array(compressed.byteLength);
  inputCopy.set(compressed);

  const writePromise = writer.write(inputCopy).then(() => writer.close());
  const chunks: Uint8Array[] = [];
  let totalLength = 0;

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        totalLength += value.byteLength;
      }
    }
    await writePromise;
  } catch (err) {
    await writePromise.catch(() => undefined);
    throw err;
  }

  const out = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function parseZipDirectory(bytes: Uint8Array): Map<string, ZipEntry> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const minEocdOffset = Math.max(0, bytes.length - 22 - 65535);
  let eocdOffset = -1;

  for (let pos = bytes.length - 22; pos >= minEocdOffset; pos--) {
    if (view.getUint32(pos, true) === ZIP_EOCD_SIG) {
      const commentLen = view.getUint16(pos + 20, true);
      if (pos + 22 + commentLen === bytes.length) {
        eocdOffset = pos;
        break;
      }
      if (eocdOffset === -1) {
        eocdOffset = pos;
      }
    }
  }

  if (eocdOffset === -1) {
    throw new Error('ZIP 文件缺少 End of Central Directory (EOCD) 记录');
  }

  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const cdSize = view.getUint32(eocdOffset + 12, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);

  if (cdOffset + cdSize > bytes.length) {
    throw new Error('ZIP Central Directory 范围越界');
  }

  const entries = new Map<string, ZipEntry>();
  const utf8Decoder = new TextDecoder('utf-8', { fatal: false });
  let cursor = cdOffset;

  for (let i = 0; i < totalEntries && cursor + 46 <= bytes.length; i++) {
    const sig = view.getUint32(cursor, true);
    if (sig !== ZIP_CENTRAL_DIR_SIG) {
      break;
    }

    const compressionMethod = view.getUint16(cursor + 10, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const uncompressedSize = view.getUint32(cursor + 24, true);
    const nameLen = view.getUint16(cursor + 28, true);
    const extraLen = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);
    const localHeaderOffset = view.getUint32(cursor + 42, true);

    const nameBytes = bytes.subarray(cursor + 46, cursor + 46 + nameLen);
    const rawName = utf8Decoder
      .decode(nameBytes)
      .replace(/\\/g, '/')
      .replace(/^\/+/, '');

    entries.set(rawName.toLowerCase(), {
      name: rawName,
      compressionMethod,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });

    cursor += 46 + nameLen + extraLen + commentLen;
  }

  return entries;
}

async function readZipEntryText(
  bytes: Uint8Array,
  entries: Map<string, ZipEntry>,
  path: string
): Promise<string | null> {
  const normalized = path.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
  const entry = entries.get(normalized);
  if (!entry) return null;

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const lh = entry.localHeaderOffset;
  if (lh + 30 > bytes.length || view.getUint32(lh, true) !== ZIP_LOCAL_HEADER_SIG) {
    throw new Error(`ZIP 条目本地头损坏: ${entry.name}`);
  }

  const localNameLen = view.getUint16(lh + 26, true);
  const localExtraLen = view.getUint16(lh + 28, true);
  const dataStart = lh + 30 + localNameLen + localExtraLen;
  const dataEnd = dataStart + entry.compressedSize;

  if (dataEnd > bytes.length) {
    throw new Error(`ZIP 条目数据越界: ${entry.name}`);
  }

  const rawData = bytes.subarray(dataStart, dataEnd);
  let contentBytes: Uint8Array;

  if (entry.compressionMethod === 0) {
    contentBytes = rawData;
  } else if (entry.compressionMethod === 8) {
    contentBytes = await inflateRaw(rawData);
  } else {
    throw new Error(
      `不支持的 ZIP 压缩方式 (${entry.compressionMethod}): ${entry.name}`
    );
  }

  return new TextDecoder('utf-8', { fatal: false }).decode(contentBytes);
}

// ============================================================================
// Minimal XML Helpers (Zero DOM)
// ============================================================================

function parseXmlAttributes(attrText: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRegex = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  let match: RegExpExecArray | null;
  while ((match = attrRegex.exec(attrText)) !== null) {
    const key = match[1];
    const val = match[2] ?? match[3] ?? match[4] ?? '';
    attrs[key] = decodeXmlEntities(val);
  }
  return attrs;
}

function getAttrInsensitive(
  attrs: Record<string, string>,
  ...names: string[]
): string | undefined {
  for (const name of names) {
    if (attrs[name] !== undefined) return attrs[name];
  }
  const lowerNames = names.map((n) => n.toLowerCase());
  for (const [k, v] of Object.entries(attrs)) {
    const lk = k.toLowerCase();
    if (lowerNames.includes(lk)) return v;
    const colonIdx = lk.indexOf(':');
    if (colonIdx !== -1 && lowerNames.includes(lk.slice(colonIdx + 1))) {
      return v;
    }
  }
  return undefined;
}

interface ScannedXmlElement {
  attrs: Record<string, string>;
  inner: string;
  selfClosing: boolean;
}

/**
 * Scan non-nested elements of a given local tag name (supporting optional XML namespace prefix),
 * properly distinguishing self-closing `<tag .../>` from paired `<tag ...>...</tag>`.
 */
function scanXmlElements(xml: string, localTagName: string): ScannedXmlElement[] {
  const results: ScannedXmlElement[] = [];
  const openRe = new RegExp(
    `<(?:[A-Za-z_][\\w.-]*:)?${localTagName}(?=[\\s/>])([^>]*?)(\\/?)>`,
    'g'
  );
  const closeRe = new RegExp(
    `<\\/(?:[A-Za-z_][\\w.-]*:)?${localTagName}\\s*>`,
    'g'
  );

  let openMatch: RegExpExecArray | null;
  while ((openMatch = openRe.exec(xml)) !== null) {
    const attrs = parseXmlAttributes(openMatch[1] ?? '');
    const selfClosing = openMatch[2] === '/';
    if (selfClosing) {
      results.push({ attrs, inner: '', selfClosing: true });
      continue;
    }
    const contentStart = openRe.lastIndex;
    closeRe.lastIndex = contentStart;
    const closeMatch = closeRe.exec(xml);
    if (!closeMatch) {
      results.push({
        attrs,
        inner: xml.slice(contentStart),
        selfClosing: false,
      });
      break;
    }
    const inner = xml.slice(contentStart, closeMatch.index);
    results.push({ attrs, inner, selfClosing: false });
    openRe.lastIndex = closeRe.lastIndex;
  }

  return results;
}

function extractXmlTextRuns(fragment: string): string {
  // Remove phonetic run annotations <rPh>...</rPh> so Japanese/Chinese ruby hints are not concatenated
  const cleaned = fragment.replace(
    /<(?:[A-Za-z_][\w.-]*:)?rPh\b[^>]*>[\s\S]*?<\/(?:[A-Za-z_][\w.-]*:)?rPh\s*>/g,
    ''
  );
  const tElements = scanXmlElements(cleaned, 't');
  if (tElements.length === 0) return '';
  let joined = '';
  for (const el of tElements) {
    joined += decodeXmlEntities(el.inner);
  }
  return joined;
}

// ============================================================================
// Container 1: OOXML .xlsx Parser
// ============================================================================

function colLettersToIndex(letters: string): number {
  let col = 0;
  const upper = letters.toUpperCase();
  for (let i = 0; i < upper.length; i++) {
    col = col * 26 + (upper.charCodeAt(i) - 64);
  }
  return col - 1;
}

function parseCellRef(ref: string): { row: number; col: number } | null {
  const m = /^([A-Za-z]+)(\d+)$/.exec(ref.trim());
  if (!m) return null;
  const col = colLettersToIndex(m[1]);
  const row = Number(m[2]) - 1;
  if (col < 0 || row < 0) return null;
  return { row, col };
}

function resolveRelativePath(baseDir: string, target: string): string {
  const cleanTarget = target.replace(/\\/g, '/');
  if (cleanTarget.startsWith('/')) {
    return cleanTarget.replace(/^\/+/, '');
  }
  const combined =
    cleanTarget.startsWith('xl/') ? cleanTarget : `${baseDir}/${cleanTarget}`;
  const segments = combined.split('/');
  const resolved: string[] = [];
  for (const seg of segments) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      resolved.pop();
    } else {
      resolved.push(seg);
    }
  }
  return resolved.join('/');
}

async function parseXlsxToGrid(bytes: Uint8Array): Promise<SheetGrid> {
  const entries = parseZipDirectory(bytes);

  // 1. Resolve first worksheet path & sheetName via xl/workbook.xml + xl/_rels/workbook.xml.rels
  let sheetName: string | undefined;
  let sheetPath = 'xl/worksheets/sheet1.xml';

  const workbookXml = await readZipEntryText(bytes, entries, 'xl/workbook.xml');
  const relsXml = await readZipEntryText(
    bytes,
    entries,
    'xl/_rels/workbook.xml.rels'
  );

  if (workbookXml) {
    const sheets = scanXmlElements(workbookXml, 'sheet');
    if (sheets.length > 0) {
      const firstSheet = sheets[0];
      sheetName = getAttrInsensitive(firstSheet.attrs, 'name');
      const rId = getAttrInsensitive(firstSheet.attrs, 'r:id', 'id');

      if (rId && relsXml) {
        const rels = scanXmlElements(relsXml, 'Relationship');
        const matchedRel = rels.find(
          (rel) => getAttrInsensitive(rel.attrs, 'Id') === rId
        );
        const target = matchedRel
          ? getAttrInsensitive(matchedRel.attrs, 'Target')
          : undefined;
        if (target) {
          sheetPath = resolveRelativePath('xl', target);
        }
      }
    }
  }

  let sheetXml = await readZipEntryText(bytes, entries, sheetPath);
  if (!sheetXml) {
    sheetXml = await readZipEntryText(bytes, entries, 'xl/worksheets/sheet1.xml');
  }
  if (!sheetXml) {
    // Fallback to any xl/worksheets/sheet*.xml entry
    for (const [lowerKey, entry] of entries.entries()) {
      if (/^xl\/worksheets\/sheet\d*\.xml$/.test(lowerKey)) {
        sheetXml = await readZipEntryText(bytes, entries, entry.name);
        if (sheetXml) break;
      }
    }
  }
  if (!sheetXml) {
    throw new Error('.xlsx 压缩包中未找到工作表 XML (xl/worksheets/sheet1.xml)');
  }

  // 2. Parse xl/sharedStrings.xml if present
  const sharedStrings: string[] = [];
  const sstXml = await readZipEntryText(bytes, entries, 'xl/sharedStrings.xml');
  if (sstXml) {
    const siElements = scanXmlElements(sstXml, 'si');
    for (const si of siElements) {
      sharedStrings.push(extractXmlTextRuns(si.inner));
    }
  }

  // 3. Parse <mergeCells><mergeCell ref="B5:B8"/></mergeCells>
  const mergeSpans = new Map<string, { rowSpan: number; colSpan: number }>();
  const coveredKeys = new Set<string>();

  const mergeElements = scanXmlElements(sheetXml, 'mergeCell');
  for (const mc of mergeElements) {
    const ref = getAttrInsensitive(mc.attrs, 'ref');
    if (!ref) continue;
    const parts = ref.split(':');
    const start = parseCellRef(parts[0]);
    const end = parts[1] ? parseCellRef(parts[1]) : start;
    if (!start || !end) continue;

    const r1 = Math.min(start.row, end.row);
    const r2 = Math.max(start.row, end.row);
    const c1 = Math.min(start.col, end.col);
    const c2 = Math.max(start.col, end.col);

    mergeSpans.set(gridKey(r1, c1), {
      rowSpan: r2 - r1 + 1,
      colSpan: c2 - c1 + 1,
    });
    for (let r = r1; r <= r2; r++) {
      for (let c = c1; c <= c2; c++) {
        if (r !== r1 || c !== c1) {
          coveredKeys.add(gridKey(r, c));
        }
      }
    }
  }

  // 4. Parse <row> and <c> elements
  const cells: GridCell[] = [];
  const occupancy = new Map<string, GridCell>();
  let maxRow = 0;
  let maxCol = 0;

  const rowElements = scanXmlElements(sheetXml, 'row');
  let implicitRow = 0;

  for (const rowEl of rowElements) {
    const rAttr = getAttrInsensitive(rowEl.attrs, 'r');
    const rowIdx = rAttr && /^\d+$/.test(rAttr) ? Number(rAttr) - 1 : implicitRow;
    implicitRow = rowIdx + 1;

    const cellElements = scanXmlElements(rowEl.inner, 'c');
    let implicitCol = 0;

    for (const cEl of cellElements) {
      const refAttr = getAttrInsensitive(cEl.attrs, 'r');
      const parsedRef = refAttr ? parseCellRef(refAttr) : null;
      const cellRow = parsedRef ? parsedRef.row : rowIdx;
      const cellCol = parsedRef ? parsedRef.col : implicitCol;
      implicitCol = cellCol + 1;

      const key = gridKey(cellRow, cellCol);
      if (coveredKeys.has(key)) {
        continue;
      }

      const cellType = getAttrInsensitive(cEl.attrs, 't') ?? '';
      let rawText = '';

      if (cellType === 's') {
        const vEl = scanXmlElements(cEl.inner, 'v')[0];
        if (vEl) {
          const idx = Number(vEl.inner.trim());
          if (Number.isInteger(idx) && idx >= 0 && idx < sharedStrings.length) {
            rawText = sharedStrings[idx];
          }
        }
      } else if (cellType === 'inlineStr') {
        const isEl = scanXmlElements(cEl.inner, 'is')[0];
        rawText = isEl ? extractXmlTextRuns(isEl.inner) : extractXmlTextRuns(cEl.inner);
      } else if (cellType === 'b') {
        const vEl = scanXmlElements(cEl.inner, 'v')[0];
        rawText = vEl?.inner.trim() === '1' ? 'TRUE' : 'FALSE';
      } else {
        // 'str', 'e', 'n', or omitted (numeric/formula result)
        const vEl = scanXmlElements(cEl.inner, 'v')[0];
        if (vEl) {
          rawText = decodeXmlEntities(vEl.inner);
        } else if (cEl.inner.includes('<is') || cEl.inner.includes('<t')) {
          rawText = extractXmlTextRuns(cEl.inner);
        }
      }

      const text = normalizeCellText(rawText);
      const span = mergeSpans.get(key) ?? { rowSpan: 1, colSpan: 1 };

      if (text.length === 0 && span.rowSpan === 1 && span.colSpan === 1) {
        continue;
      }

      const cell: GridCell = {
        row: cellRow,
        col: cellCol,
        rowSpan: span.rowSpan,
        colSpan: span.colSpan,
        text,
      };
      cells.push(cell);

      for (let r = cellRow; r < cellRow + span.rowSpan; r++) {
        for (let c = cellCol; c < cellCol + span.colSpan; c++) {
          occupancy.set(gridKey(r, c), cell);
        }
      }

      if (cellRow + span.rowSpan > maxRow) maxRow = cellRow + span.rowSpan;
      if (cellCol + span.colSpan > maxCol) maxCol = cellCol + span.colSpan;
    }
  }

  return {
    sheetName,
    rowCount: maxRow,
    colCount: maxCol,
    cells,
    occupancy,
  };
}

// ============================================================================
// Container 2: HTML-as-.xls Pure TS Table Parser
// ============================================================================

function htmlFragmentToText(html: string): string {
  const withoutBlocks = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, '');

  const hasExplicitBreakTags =
    /<br\b|<\/(?:p|div|tr|li|h[1-6]|blockquote)\s*>/i.test(withoutBlocks);

  const normalizedHtml = hasExplicitBreakTags
    ? withoutBlocks.replace(/[\r\n\t]+/g, ' ')
    : withoutBlocks.replace(/([~～\-—–至到:：])\s*\r?\n\s*/g, '$1 ');

  const withLineBreaks = normalizedHtml
    .replace(/<br\b[^>]*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|tr|li|h[1-6]|blockquote)\s*>/gi, '\n');

  const stripped = withLineBreaks.replace(/<[^>]+>/g, '');
  const decoded = decodeXmlEntities(stripped);
  return normalizeCellText(decoded);
}

function parseSpanAttr(attrs: Record<string, string>, name: string): number {
  const raw = getAttrInsensitive(attrs, name);
  if (!raw) return 1;
  const n = parseInt(raw.trim(), 10);
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(n, 200);
}

function parseHtmlToGrid(html: string): SheetGrid {
  const cleaned = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, '');

  // Optional sheetName from <x:Name> or <title>
  let sheetName: string | undefined;
  const xNameMatch = /<x:Name[^>]*>([\s\S]*?)<\/x:Name>/i.exec(cleaned);
  if (xNameMatch) {
    const candidate = normalizeCellText(decodeXmlEntities(xNameMatch[1]));
    if (candidate) sheetName = candidate;
  } else {
    const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(cleaned);
    if (titleMatch) {
      const candidate = normalizeCellText(decodeXmlEntities(titleMatch[1]));
      if (candidate && !isPiiText(candidate)) sheetName = candidate;
    }
  }

  const cells: GridCell[] = [];
  const occupancy = new Map<string, GridCell>();
  let currentRow = 0;
  let maxRow = 0;
  let maxCol = 0;

  let tableDepth = 0;
  let inRow = false;
  let currentCol = 0;
  let activeCell: {
    startIdx: number;
    rowSpan: number;
    colSpan: number;
    tag: string;
  } | null = null;

  let firstTableStart = -1;
  let lastTableEnd = -1;

  const tagRe = /<(\/?)([A-Za-z][A-Za-z0-9:-]*)(\s[^>]*?)?(\/?)>/g;
  let match: RegExpExecArray | null;

  const finalizeCell = (endIdx: number) => {
    if (!activeCell) return;
    const innerHtml = cleaned.slice(activeCell.startIdx, endIdx);
    const text = htmlFragmentToText(innerHtml);

    while (occupancy.has(gridKey(currentRow, currentCol))) {
      currentCol++;
    }

    const cell: GridCell = {
      row: currentRow,
      col: currentCol,
      rowSpan: activeCell.rowSpan,
      colSpan: activeCell.colSpan,
      text,
    };
    cells.push(cell);

    for (let r = currentRow; r < currentRow + cell.rowSpan; r++) {
      for (let c = currentCol; c < currentCol + cell.colSpan; c++) {
        occupancy.set(gridKey(r, c), cell);
      }
    }

    if (currentRow + cell.rowSpan > maxRow) maxRow = currentRow + cell.rowSpan;
    if (currentCol + cell.colSpan > maxCol) maxCol = currentCol + cell.colSpan;

    currentCol += cell.colSpan;
    activeCell = null;
  };

  while ((match = tagRe.exec(cleaned)) !== null) {
    const isClosing = match[1] === '/';
    const tagName = match[2].toLowerCase();
    const attrText = match[3] ?? '';
    const isSelfClosing = match[4] === '/';

    if (tagName === 'table') {
      if (!isClosing && !isSelfClosing) {
        if (tableDepth === 0 && firstTableStart === -1) {
          firstTableStart = match.index;
        }
        tableDepth++;
      } else if (isClosing && tableDepth > 0) {
        if (tableDepth === 1) {
          if (activeCell) finalizeCell(match.index);
          if (inRow) {
            currentRow = Math.max(currentRow + 1, maxRow);
            inRow = false;
          } else {
            currentRow = maxRow;
          }
          lastTableEnd = tagRe.lastIndex;
        }
        tableDepth--;
      }
      continue;
    }

    // Also support bare <tr>...</tr> fragments without outer <table>
    const effectiveDepth = tableDepth === 0 && firstTableStart === -1 ? 1 : tableDepth;
    if (effectiveDepth !== 1) {
      continue;
    }

    if (tagName === 'tr') {
      if (!isClosing) {
        if (activeCell) finalizeCell(match.index);
        if (inRow) {
          currentRow++;
        }
        inRow = true;
        currentCol = 0;
      } else {
        if (activeCell) finalizeCell(match.index);
        if (inRow) {
          currentRow++;
          inRow = false;
        }
      }
      continue;
    }

    if (tagName === 'td' || tagName === 'th') {
      if (!isClosing) {
        if (!inRow) {
          inRow = true;
          currentCol = 0;
        }
        if (activeCell) {
          finalizeCell(match.index);
        }
        const attrs = parseXmlAttributes(attrText);
        const rowSpan = parseSpanAttr(attrs, 'rowspan');
        const colSpan = parseSpanAttr(attrs, 'colspan');
        if (isSelfClosing) {
          activeCell = {
            startIdx: tagRe.lastIndex,
            rowSpan,
            colSpan,
            tag: tagName,
          };
          finalizeCell(tagRe.lastIndex);
        } else {
          activeCell = {
            startIdx: tagRe.lastIndex,
            rowSpan,
            colSpan,
            tag: tagName,
          };
        }
      } else {
        if (activeCell) {
          finalizeCell(match.index);
        }
      }
    }
  }

  if (activeCell) {
    finalizeCell(cleaned.length);
  }

  const preLines: string[] = [];
  const postLines: string[] = [];
  if (firstTableStart > 0) {
    const preText = htmlFragmentToText(cleaned.slice(0, firstTableStart));
    if (preText) {
      preLines.push(...preText.split('\n').filter((l) => l.length > 0));
    }
  }
  if (lastTableEnd > 0 && lastTableEnd < cleaned.length) {
    const postText = htmlFragmentToText(cleaned.slice(lastTableEnd));
    if (postText) {
      postLines.push(...postText.split('\n').filter((l) => l.length > 0));
    }
  }

  return {
    sheetName,
    rowCount: maxRow,
    colCount: maxCol,
    cells,
    occupancy,
    preLines,
    postLines,
  };
}

// ============================================================================
// Container 3: SpreadsheetML 2003 XML Parser
// ============================================================================

function parseSpreadsheetMlToGrid(xml: string): SheetGrid {
  const worksheets = scanXmlElements(xml, 'Worksheet');
  const firstSheet = worksheets[0];
  const sheetName = firstSheet
    ? getAttrInsensitive(firstSheet.attrs, 'ss:Name', 'Name')
    : undefined;

  const sheetBody = firstSheet ? firstSheet.inner : xml;
  const tables = scanXmlElements(sheetBody, 'Table');
  const tableBody = tables[0] ? tables[0].inner : sheetBody;

  const cells: GridCell[] = [];
  const occupancy = new Map<string, GridCell>();
  let maxRow = 0;
  let maxCol = 0;

  const rowElements = scanXmlElements(tableBody, 'Row');
  let currentRow = 0;

  for (const rowEl of rowElements) {
    const rowIndexAttr = getAttrInsensitive(rowEl.attrs, 'ss:Index', 'Index');
    if (rowIndexAttr && /^\d+$/.test(rowIndexAttr.trim())) {
      currentRow = Number(rowIndexAttr.trim()) - 1;
    }

    const cellElements = scanXmlElements(rowEl.inner, 'Cell');
    let currentCol = 0;

    for (const cEl of cellElements) {
      const colIndexAttr = getAttrInsensitive(cEl.attrs, 'ss:Index', 'Index');
      const hasExplicitCol = Boolean(
        colIndexAttr && /^\d+$/.test(colIndexAttr.trim())
      );
      if (hasExplicitCol) {
        currentCol = Number(colIndexAttr!.trim()) - 1;
      }

      const mergeDownRaw = getAttrInsensitive(
        cEl.attrs,
        'ss:MergeDown',
        'MergeDown'
      );
      const mergeAcrossRaw = getAttrInsensitive(
        cEl.attrs,
        'ss:MergeAcross',
        'MergeAcross'
      );
      const mergeDown =
        mergeDownRaw && /^\d+$/.test(mergeDownRaw.trim())
          ? Number(mergeDownRaw.trim())
          : 0;
      const mergeAcross =
        mergeAcrossRaw && /^\d+$/.test(mergeAcrossRaw.trim())
          ? Number(mergeAcrossRaw.trim())
          : 0;

      const rowSpan = mergeDown + 1;
      const colSpan = mergeAcross + 1;

      const dataEls = scanXmlElements(cEl.inner, 'Data');
      let rawText = '';
      if (dataEls.length > 0) {
        rawText = dataEls
          .map((d) =>
            decodeXmlEntities(
              d.inner
                .replace(/<br\b[^>]*\/?>/gi, '\n')
                .replace(/<[^>]+>/g, '')
            )
          )
          .join('');
      }
      const text = normalizeCellText(rawText);

      // If no explicit ss:Index and slot is occupied from an earlier MergeDown:
      if (!hasExplicitCol && occupancy.has(gridKey(currentRow, currentCol))) {
        if (text.length === 0) {
          currentCol += colSpan;
          continue;
        }
        while (occupancy.has(gridKey(currentRow, currentCol))) {
          currentCol++;
        }
      }

      if (text.length > 0 || rowSpan > 1 || colSpan > 1) {
        const cell: GridCell = {
          row: currentRow,
          col: currentCol,
          rowSpan,
          colSpan,
          text,
        };
        cells.push(cell);

        for (let r = currentRow; r < currentRow + rowSpan; r++) {
          for (let c = currentCol; c < currentCol + colSpan; c++) {
            occupancy.set(gridKey(r, c), cell);
          }
        }

        if (currentRow + rowSpan > maxRow) maxRow = currentRow + rowSpan;
        if (currentCol + colSpan > maxCol) maxCol = currentCol + colSpan;
      }

      currentCol += colSpan;
    }

    currentRow++;
  }

  return {
    sheetName,
    rowCount: maxRow,
    colCount: maxCol,
    cells,
    occupancy,
  };
}

// ============================================================================
// Metadata & Layout Helpers
// ============================================================================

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

const ENGLISH_DAY_MAP: Record<string, DayOfWeek> = {
  mon: 1,
  monday: 1,
  tue: 2,
  tues: 2,
  tuesday: 2,
  wed: 3,
  wednesday: 3,
  thu: 4,
  thur: 4,
  thurs: 4,
  thursday: 4,
  fri: 5,
  friday: 5,
  sat: 6,
  saturday: 6,
  sun: 7,
  sunday: 7,
};

function parseWeekdayHeader(raw: string): DayOfWeek | null {
  const firstLine = normalizeFullwidth(raw).split('\n')[0].trim();
  if (!firstLine) return null;

  // Strip optional parenthetical suffix e.g. "星期一(Mon)" or date suffix "周一 09/07"
  const head = firstLine
    .replace(/\([^)]*\)$/, '')
    .split(/\s+/)[0]
    .trim();

  const cnMatch = /^(?:星期|周|礼拜)([一二三四五六日天])$/.exec(head);
  if (cnMatch) {
    return CHINESE_DAY_MAP[cnMatch[1]] ?? null;
  }

  const lower = head.toLowerCase().replace(/\.$/, '');
  if (ENGLISH_DAY_MAP[lower] !== undefined) {
    return ENGLISH_DAY_MAP[lower];
  }

  return null;
}

function parseDayOfWeekValue(raw: string): DayOfWeek | null {
  const normalized = normalizeFullwidth(raw).trim();
  if (!normalized) return null;
  if (/^[1-7]$/.test(normalized)) {
    return Number(normalized) as DayOfWeek;
  }
  return parseWeekdayHeader(normalized);
}

interface ParsedPeriodLabel {
  start: number;
  end: number;
  inlineStartTime?: string;
  inlineEndTime?: string;
}

function parsePeriodRowLabel(raw: string): ParsedPeriodLabel | null {
  const norm = normalizeFullwidth(raw).trim();
  if (!norm) return null;

  // Extract optional inline time range e.g. "第一节\n08:00-08:45"
  let inlineStartTime: string | undefined;
  let inlineEndTime: string | undefined;
  const timeMatch = /(\d{1,2})\s*[:：]\s*(\d{2})\s*[~～\-—–至到]\s*(\d{1,2})\s*[:：]\s*(\d{2})/.exec(
    norm
  );
  if (timeMatch) {
    const s = normalizeTimeHHmm(timeMatch[1], timeMatch[2]);
    const e = normalizeTimeHHmm(timeMatch[3], timeMatch[4]);
    if (s && e) {
      inlineStartTime = s;
      inlineEndTime = e;
    }
  }

  // Strip time range & parenthesized times from the label part
  const labelPart = norm
    .replace(
      /\(?(\d{1,2})\s*[:：]\s*(\d{2})\s*[~～\-—–至到]\s*(\d{1,2})\s*[:：]\s*(\d{2})\)?/g,
      ''
    )
    .split('\n')[0]
    .trim();

  if (!labelPart) return null;

  // Ignore time-of-day group headers
  if (/^(?:上午|下午|晚上|晚间|中午|傍晚|节次|时间|课节|节)$/.test(labelPart)) {
    return null;
  }

  // Range: "第1-2节", "1-2节", "1~2节", "1,2节", "1-2"
  const rangeMatch = /^第?\s*([一二三四五六七八九十\d]+)\s*[-~～—–,、至到]\s*([一二三四五六七八九十\d]+)\s*节?$/.exec(
    labelPart
  );
  if (rangeMatch) {
    const start = parseChineseOrArabicInt(rangeMatch[1]);
    const end = parseChineseOrArabicInt(rangeMatch[2]);
    if (
      start !== null &&
      end !== null &&
      start >= MIN_PERIOD &&
      end <= MAX_PERIOD &&
      start <= end
    ) {
      return { start, end, inlineStartTime, inlineEndTime };
    }
  }

  // Single: "第一节", "第1节", "1节", "1", "十二"
  const singleMatch = /^第?\s*([一二三四五六七八九十\d]+)\s*节?$/.exec(
    labelPart
  );
  if (singleMatch) {
    const n = parseChineseOrArabicInt(singleMatch[1]);
    if (n !== null && n >= MIN_PERIOD && n <= MAX_PERIOD) {
      return { start: n, end: n, inlineStartTime, inlineEndTime };
    }
  }

  return null;
}

function extractTermLabel(grid: SheetGrid, beforeRow: number): string | undefined {
  const candidates: string[] = [];
  if (grid.preLines) {
    candidates.push(...grid.preLines);
  }
  for (const cell of grid.cells) {
    if (cell.row < beforeRow && cell.text.length > 0) {
      candidates.push(...cell.text.split('\n'));
    }
  }

  const termPatterns = [
    /20\d{2}\s*[-~—–/]\s*20\d{2}\s*学年\s*(?:第[一二三123]学期|[春夏秋冬]季(?:学期)?|短学期)?/,
    /20\d{2}\s*年\s*(?:第[一二三123]学期|[春夏秋冬]季(?:学期)?)/,
    /20\d{2}\s*[-/]\s*20\d{2}\s*[-/]\s*[123]/,
  ];

  for (const rawLine of candidates) {
    const line = normalizeFullwidth(rawLine).trim();
    if (!line || isPiiText(line)) continue;
    for (const pattern of termPatterns) {
      const m = pattern.exec(line);
      if (m) {
        return m[0].replace(/\s+/g, '').replace(/[—–~]/g, '-');
      }
    }
  }

  return undefined;
}

// ============================================================================
// Flat Tabular Layout Parser
// ============================================================================

type TabularCol =
  | 'courseName'
  | 'dayOfWeek'
  | 'startPeriod'
  | 'endPeriod'
  | 'periodRange'
  | 'teacher'
  | 'location'
  | 'weeks';

const TABULAR_HEADER_MAP: Record<string, TabularCol> = {
  课程名称: 'courseName',
  课程名: 'courseName',
  课程: 'courseName',
  course: 'courseName',
  星期: 'dayOfWeek',
  周几: 'dayOfWeek',
  day: 'dayOfWeek',
  开始节数: 'startPeriod',
  开始节次: 'startPeriod',
  起始节数: 'startPeriod',
  起始节次: 'startPeriod',
  结束节数: 'endPeriod',
  结束节次: 'endPeriod',
  节次: 'periodRange',
  节数: 'periodRange',
  老师: 'teacher',
  教师: 'teacher',
  任课教师: 'teacher',
  teacher: 'teacher',
  地点: 'location',
  教室: 'location',
  上课地点: 'location',
  location: 'location',
  周数: 'weeks',
  周次: 'weeks',
  weeks: 'weeks',
};

function cleanOptionalField(raw: string | undefined): string {
  if (!raw) return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '无' || trimmed === '-' || trimmed === '—') {
    return '';
  }
  return trimmed;
}

function findFlatTabularHeader(
  grid: SheetGrid
): { row: number; colIndex: Partial<Record<TabularCol, number>> } | null {
  const maxScan = Math.min(grid.rowCount, 15);
  for (let r = 0; r < maxScan; r++) {
    const colIndex: Partial<Record<TabularCol, number>> = {};
    for (let c = 0; c < grid.colCount; c++) {
      const cell = grid.occupancy.get(gridKey(r, c));
      if (!cell || cell.row !== r || cell.col !== c) continue;
      const key = normalizeFullwidth(cell.text).trim().toLowerCase();
      const canonical = TABULAR_HEADER_MAP[key];
      if (canonical && colIndex[canonical] === undefined) {
        colIndex[canonical] = c;
      }
    }
    const hasCore =
      colIndex.courseName !== undefined &&
      colIndex.dayOfWeek !== undefined &&
      colIndex.weeks !== undefined &&
      ((colIndex.startPeriod !== undefined && colIndex.endPeriod !== undefined) ||
        colIndex.periodRange !== undefined);
    if (hasCore) {
      return { row: r, colIndex };
    }
  }
  return null;
}

function parseFlatTabular(
  grid: SheetGrid,
  headerRow: number,
  colIndex: Partial<Record<TabularCol, number>>
): {
  rawSlots: CourseSlotDraft[];
  unparsed: UnparsedItem[];
  lastDataRow: number;
} {
  const rawSlots: CourseSlotDraft[] = [];
  const unparsed: UnparsedItem[] = [];
  let lastDataRow = headerRow;

  const getCellText = (r: number, col: TabularCol): string => {
    const idx = colIndex[col];
    if (idx === undefined) return '';
    return grid.occupancy.get(gridKey(r, idx))?.text ?? '';
  };

  for (let r = headerRow + 1; r < grid.rowCount; r++) {
    // Collect row texts to skip empty rows and detect PII/footer
    const rowTexts: string[] = [];
    for (let c = 0; c < grid.colCount; c++) {
      const cell = grid.occupancy.get(gridKey(r, c));
      if (cell && cell.row === r && cell.col === c && cell.text.length > 0) {
        rowTexts.push(cell.text);
      }
    }
    if (rowTexts.length === 0) continue;

    const joinedRow = rowTexts.join(' | ');
    if (isPiiText(joinedRow)) continue;

    // Stop if we hit a bell schedule footer section below the tabular rows
    if (
      rawSlots.length > 0 &&
      /(?:作息时间|第一节\s*\d{1,2}[:：]\d{2})/.test(joinedRow)
    ) {
      break;
    }

    lastDataRow = r;
    const reasons: string[] = [];

    const courseName = getCellText(r, 'courseName').trim();
    if (!courseName) {
      reasons.push('课程名称为空');
    }

    const rawDay = getCellText(r, 'dayOfWeek');
    const dayOfWeek = parseDayOfWeekValue(rawDay);
    if (dayOfWeek === null) {
      reasons.push(`星期无效("${rawDay.trim()}")`);
    }

    let startPeriod: number | null = null;
    let endPeriod: number | null = null;

    if (colIndex.startPeriod !== undefined && colIndex.endPeriod !== undefined) {
      const rawStart = getCellText(r, 'startPeriod');
      const rawEnd = getCellText(r, 'endPeriod');
      startPeriod = parseChineseOrArabicInt(rawStart);
      endPeriod = parseChineseOrArabicInt(rawEnd);
      if (
        startPeriod === null ||
        startPeriod < MIN_PERIOD ||
        startPeriod > MAX_PERIOD
      ) {
        reasons.push(`开始节数无效("${rawStart.trim()}")`);
      }
      if (
        endPeriod === null ||
        endPeriod < MIN_PERIOD ||
        endPeriod > MAX_PERIOD
      ) {
        reasons.push(`结束节数无效("${rawEnd.trim()}")`);
      }
    } else if (colIndex.periodRange !== undefined) {
      const rawRange = getCellText(r, 'periodRange');
      const parsed = parsePeriodRowLabel(rawRange);
      if (parsed) {
        startPeriod = parsed.start;
        endPeriod = parsed.end;
      } else {
        reasons.push(`节次无效("${rawRange.trim()}")`);
      }
    }

    if (
      startPeriod !== null &&
      endPeriod !== null &&
      startPeriod > endPeriod
    ) {
      reasons.push(`开始节数(${startPeriod})大于结束节数(${endPeriod})`);
    }

    const rawWeeks = getCellText(r, 'weeks');
    const weekRes = parseWeeksExpression(rawWeeks);
    if (weekRes.error || weekRes.weeks.length === 0) {
      reasons.push(weekRes.error ?? `周数解析失败("${rawWeeks.trim()}")`);
    }

    if (reasons.length > 0) {
      unparsed.push({
        line: r + 1,
        reason: reasons.join('；'),
        raw: joinedRow,
      });
      continue;
    }

    rawSlots.push({
      id: `excel-raw-${r + 1}-${rawSlots.length + 1}`,
      courseName,
      dayOfWeek: dayOfWeek!,
      startPeriod: startPeriod!,
      endPeriod: endPeriod!,
      weeks: weekRes.weeks,
      teacher: cleanOptionalField(getCellText(r, 'teacher')),
      location: cleanOptionalField(getCellText(r, 'location')),
      sourceLine: r + 1,
    });
  }

  return { rawSlots, unparsed, lastDataRow };
}

// ============================================================================
// Weekly Matrix Cell Parsing (Format A: 树维/金智, Format B: 正方/强智/通用)
// ============================================================================

interface BalancedParenGroup {
  start: number;
  end: number;
  inner: string;
}

/**
 * Extract top-level balanced parenthesized groups supporting both ASCII `(...)` and fullwidth `（...）`.
 */
function extractTopLevelParenGroups(line: string): BalancedParenGroup[] {
  const groups: BalancedParenGroup[] = [];
  let depth = 0;
  let startIdx = -1;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '(' || ch === '（') {
      if (depth === 0) {
        startIdx = i;
      }
      depth++;
    } else if (ch === ')' || ch === '）') {
      if (depth > 0) {
        depth--;
        if (depth === 0 && startIdx !== -1) {
          groups.push({
            start: startIdx,
            end: i + 1,
            inner: line.slice(startIdx + 1, i),
          });
          startIdx = -1;
        }
      }
    }
  }

  return groups;
}

function isCourseCodeToken(inner: string): boolean {
  const s = normalizeFullwidth(inner).trim();
  if (!s) return false;
  // Typical course codes: 3030112017.01, CS101.02, 20240101, MATH-201-01
  if (/^\d{4,}(?:[._-][A-Za-z0-9]+)*$/.test(s)) return true;
  if (/^[A-Za-z]{1,6}\d{3,}(?:[._-][A-Za-z0-9]+)*$/.test(s)) return true;
  if (/^[A-Za-z0-9]{2,}\.\d{1,3}$/.test(s)) return true;
  return false;
}

function isCourseNameSuffixToken(inner: string): boolean {
  const s = normalizeFullwidth(inner).trim();
  return /^(?:上|下|中|一|二|三|四|五|六|A|B|C|D|I|II|III|IV|甲|乙|丙|实验|实践|上机|双语|全英文|英文|重修|选修|必修|通识|含实验|理论|课程设计|研讨|1|2|3|4)$/i.test(
    s
  );
}

function parseFormatAHeader(headerLine: string): {
  courseName: string;
  teacher: string;
} {
  let remaining = headerLine.trim();
  let teacher = '';

  // Inspect balanced paren groups from the right
  const groups = extractTopLevelParenGroups(remaining);
  let idx = groups.length - 1;

  while (idx >= 0) {
    const g = groups[idx];
    // Only consider trailing groups at the end of `remaining`
    if (remaining.slice(g.end).trim().length > 0) {
      break;
    }

    const inner = g.inner.trim();
    const hasLeadingSpace = g.start > 0 && /\s/.test(remaining[g.start - 1]);

    if (isCourseCodeToken(inner)) {
      remaining = remaining.slice(0, g.start).trim();
      idx--;
      continue;
    }

    if (!teacher && inner.length > 0 && !isCourseNameSuffixToken(inner)) {
      // If preceded by a course code or space, or looks like person name(s)
      const prevGroup = idx > 0 ? groups[idx - 1] : null;
      const precededByCode =
        prevGroup !== null && isCourseCodeToken(prevGroup.inner);
      if (precededByCode || hasLeadingSpace || idx > 0) {
        teacher = cleanOptionalField(inner);
        remaining = remaining.slice(0, g.start).trim();
        idx--;
        continue;
      }
    }

    break;
  }

  return {
    courseName: remaining.trim(),
    teacher,
  };
}

interface ParsedScheduleGroup {
  weeks: number[];
  location: string;
  isCancelled: boolean;
  error?: string;
}

function isCancelledLocation(location: string): boolean {
  const s = location.trim();
  return /^停课(?:$|\s|\(|（|\[|【)/.test(s);
}

const LEADING_WEEKS_RE =
  /^((?:第)?\d+(?:\s*[-~～—–至到]\s*\d+)?(?:\s*(?:周|\(单\)|\(双\)|（单）|（双）|单周|双周|单|双))*(?:\s*[,，、;；]\s*(?:第)?\d+(?:\s*[-~～—–至到]\s*\d+)?(?:\s*(?:周|\(单\)|\(双\)|（单）|（双）|单周|双周|单|双))*)*)(?:[\s,，]+(.*))?$/;

function parseFormatAScheduleInner(inner: string): ParsedScheduleGroup | null {
  const trimmed = inner.trim();
  if (!trimmed) return null;

  const norm = normalizeFullwidth(trimmed);
  const m = LEADING_WEEKS_RE.exec(norm);
  if (!m) return null;

  const rawWeeks = m[1].trim();
  // Slice original `trimmed` for location so we keep original punctuation like fullwidth parens if any,
  // or cleanly use the matched group from trimmed/norm.
  // Re-run regex on trimmed (allowing fullwidth digits/punctuation in weeks via length alignment)
  const rawLocation = (m[2] ?? '').trim();
  const weekRes = parseWeeksExpression(rawWeeks);

  if (weekRes.error || weekRes.weeks.length === 0) {
    return {
      weeks: [],
      location: cleanOptionalField(rawLocation),
      isCancelled: isCancelledLocation(rawLocation),
      error: weekRes.error ?? `周数解析失败("${rawWeeks}")`,
    };
  }

  const location = cleanOptionalField(rawLocation);
  return {
    weeks: weekRes.weeks,
    location,
    isCancelled: isCancelledLocation(location),
  };
}

interface ParsedCellEntry {
  courseName: string;
  teacher: string;
  location: string;
  weeks: number[];
  isCancelled: boolean;
}

interface CellParseOutcome {
  entries: ParsedCellEntry[];
  errors: string[];
}

function tryParseFormatACell(lines: string[]): CellParseOutcome | null {
  const entries: ParsedCellEntry[] = [];
  const errors: string[] = [];
  let currentHeader: { courseName: string; teacher: string } | null = null;
  let matchedAnySchedule = false;
  let sawScheduleError = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    const groups = extractTopLevelParenGroups(line);

    // Case 1: Line consists purely of one or more top-level `(weeks location)` groups
    const nonGroupText = groups
      .reduce((acc, g, i) => {
        const prevEnd = i === 0 ? 0 : groups[i - 1].end;
        return acc + line.slice(prevEnd, g.start);
      }, '')
      .concat(groups.length > 0 ? line.slice(groups[groups.length - 1].end) : line)
      .trim();

    if (groups.length > 0 && nonGroupText.length === 0) {
      let lineParsedAny = false;
      for (const g of groups) {
        const parsed = parseFormatAScheduleInner(g.inner);
        if (parsed) {
          lineParsedAny = true;
          if (parsed.error) {
            sawScheduleError = true;
            errors.push(parsed.error);
          } else if (currentHeader && currentHeader.courseName) {
            matchedAnySchedule = true;
            entries.push({
              courseName: currentHeader.courseName,
              teacher: currentHeader.teacher,
              location: parsed.location,
              weeks: parsed.weeks,
              isCancelled: parsed.isCancelled,
            });
          } else {
            errors.push(`缺少课程名称对应排课项: "${line}"`);
          }
        }
      }
      if (lineParsedAny) {
        continue;
      }
    }

    // Case 2: Same-line header + trailing `(weeks location)` e.g. `操作系统 (30301.01) (王鑫) (2-13 工学馆129)`
    if (groups.length > 0) {
      const lastGroup = groups[groups.length - 1];
      if (line.slice(lastGroup.end).trim().length === 0) {
        const beforeLast = line.slice(0, lastGroup.start).trim();
        const maybeSched =
          beforeLast.length > 0 && !isCourseCodeToken(lastGroup.inner)
            ? parseFormatAScheduleInner(lastGroup.inner)
            : null;
        // Require either location or multi-week/range/周/单/双 indicator when inline on header line
        const looksExplicitSchedule =
          maybeSched !== null &&
          (maybeSched.location.length > 0 ||
            /[-~～,，、周单双]/.test(lastGroup.inner));
        if (looksExplicitSchedule && maybeSched) {
          const hdr = parseFormatAHeader(beforeLast);
          if (hdr.courseName) {
            currentHeader = hdr;
            if (maybeSched.error) {
              sawScheduleError = true;
              errors.push(maybeSched.error);
            } else {
              matchedAnySchedule = true;
              entries.push({
                courseName: hdr.courseName,
                teacher: hdr.teacher,
                location: maybeSched.location,
                weeks: maybeSched.weeks,
                isCancelled: maybeSched.isCancelled,
              });
            }
            continue;
          }
        }
      }
    }

    // Otherwise treat line as a course header line
    currentHeader = parseFormatAHeader(line);
  }

  if (!matchedAnySchedule && !sawScheduleError) {
    return null;
  }

  return { entries, errors };
}

// --- Format B (正方 / 强智 / 通用) ---

function looksLikeLocation(s: string): boolean {
  const trimmed = s.trim();
  if (!trimmed) return false;
  if (isCancelledLocation(trimmed)) return true;
  if (/\d/.test(trimmed)) return true;
  if (
    /(?:楼|馆|室|厅|场|操场|体育|中心|校区|本部|教[一二三四五六七八九十甲乙丙东西南北]|实验|机房|阶梯|礼堂|广场|田径|泳池|线上|网课|腾讯会议|雨课堂|教室|基地|园区|Room|Hall|Bldg|Lab)/i.test(
      trimmed
    )
  ) {
    return true;
  }
  return false;
}

function looksLikeTeacher(s: string): boolean {
  const trimmed = s.trim();
  if (!trimmed || looksLikeLocation(trimmed)) return false;
  if (/(?:老师|教授|副教授|讲师|助教|博士|导师|Dr\.|Prof\.)/i.test(trimmed)) {
    return true;
  }
  // 1-3 Chinese names separated by comma / dunhao / slash / space
  if (/^[\u4e00-\u9fa5·]{2,4}(?:[,，、/\s]+[\u4e00-\u9fa5·]{2,4})*$/.test(trimmed)) {
    return true;
  }
  return false;
}

function tryExtractFormatBWeeks(line: string): {
  weeks: number[];
  extraLocation?: string;
} | null {
  const trimmed = line.trim();
  if (!trimmed) return null;

  // Explicit prefix like "周次：1-16周"
  const strippedPrefix = trimmed.replace(
    /^(?:周次|周数|上课周次|上课时间|时间)\s*[:：]\s*/,
    ''
  );
  const hadExplicitPrefix = strippedPrefix !== trimmed;

  // Pattern 1: 正方 brace syntax `周一第1,2节{第1-16周|双周}` or `{第1-16周}`
  const braceMatch = /\{([^{}]+)\}/.exec(strippedPrefix);
  if (braceMatch) {
    const inside = braceMatch[1]
      .replace(/\|单周?/g, '单')
      .replace(/\|双周?/g, '双')
      .trim();
    const res = parseWeeksExpression(inside);
    if (!res.error && res.weeks.length > 0) {
      return { weeks: res.weeks };
    }
  }

  // Strip trailing period annotations like "(1-2节)" or "[1-2节]" or "第1-2节"
  const withoutPeriod = strippedPrefix
    .replace(/[([（【]\s*第?\d+(?:[-~～,、]\d+)*\s*节\s*[)\]）】]/g, '')
    .replace(/^(?:星期|周)[一二三四五六日天]\s*(?:第?\d+(?:[-~～,、]\d+)*节)?\s*/, '')
    .trim();

  // Require some week signal (周, 单, 双, 第, -, ,, or explicit prefix) so bare room numbers like "12" are not misread
  const hasWeekSignal =
    hadExplicitPrefix ||
    /[周单双第\-~～—–,，、;；]/.test(withoutPeriod);

  if (!hasWeekSignal) return null;

  // Direct parse of whole line
  const direct = parseWeeksExpression(withoutPeriod);
  if (!direct.error && direct.weeks.length > 0) {
    return { weeks: direct.weeks };
  }

  // Try `<weeks> <location>` split (e.g. "1-16周 教三-201")
  const norm = normalizeFullwidth(withoutPeriod);
  const m = LEADING_WEEKS_RE.exec(norm);
  if (m) {
    const res = parseWeeksExpression(m[1]);
    if (!res.error && res.weeks.length > 0) {
      const rest = (m[2] ?? '').trim();
      return {
        weeks: res.weeks,
        extraLocation: rest ? cleanOptionalField(rest) : undefined,
      };
    }
  }

  return null;
}

function parseSingleFormatBBlock(blockLines: string[]): ParsedCellEntry | null {
  const lines = blockLines.map((l) => l.trim()).filter((l) => l.length > 0);
  if (lines.length < 2) return null;

  // First line is course name (strip optional leading "课程：")
  const courseName = lines[0]
    .replace(/^(?:课程名称|课程名|课程)\s*[:：]\s*/, '')
    .trim();
  if (!courseName) return null;

  let weeks: number[] = [];
  let teacher = '';
  let location = '';
  const unlabeled: string[] = [];

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];

    // Check explicit labels first
    const teacherLabel = /^(?:教师|老师|任课教师|主讲教师)\s*[:：]\s*(.+)$/.exec(
      line
    );
    if (teacherLabel) {
      teacher = cleanOptionalField(teacherLabel[1]);
      continue;
    }

    const locLabel = /^(?:地点|教室|上课地点|场所|校区)\s*[:：]\s*(.+)$/.exec(
      line
    );
    if (locLabel) {
      location = cleanOptionalField(locLabel[1]);
      continue;
    }

    // Check week expression
    if (weeks.length === 0) {
      const weekMatch = tryExtractFormatBWeeks(line);
      if (weekMatch) {
        weeks = weekMatch.weeks;
        if (weekMatch.extraLocation && !location) {
          location = weekMatch.extraLocation;
        }
        continue;
      }
    }

    // Ignore pure period-only lines like "1-2节" or "第1-2节"
    if (/^第?\d+(?:[-~～,、]\d+)*节$/.test(normalizeFullwidth(line))) {
      continue;
    }

    unlabeled.push(line);
  }

  if (weeks.length === 0) {
    return null;
  }

  // Resolve unlabeled lines into teacher / location regardless of order
  for (const item of unlabeled) {
    const cleaned = cleanOptionalField(item);
    if (!cleaned) continue;

    if (!location && looksLikeLocation(cleaned)) {
      location = cleaned;
    } else if (!teacher && looksLikeTeacher(cleaned)) {
      teacher = cleaned;
    } else if (!teacher) {
      teacher = cleaned;
    } else if (!location) {
      location = cleaned;
    }
  }

  return {
    courseName,
    teacher,
    location,
    weeks,
    isCancelled: isCancelledLocation(location),
  };
}

function tryParseFormatBCell(rawText: string): CellParseOutcome | null {
  // Split into coarse blocks by blank lines or divider lines (---, ===)
  const rawBlocks = rawText
    .split(/\n\s*\n|\n\s*[-=─—*]{3,}\s*\n/)
    .map((b) => b.trim())
    .filter((b) => b.length > 0);

  const entries: ParsedCellEntry[] = [];

  for (const rawBlock of rawBlocks) {
    // Support ◇ / ◆ separators inside a block
    const lines = rawBlock
      .split(/\n|[◇◆]/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);

    if (lines.length < 2) continue;

    // Detect if multiple courses are stacked back-to-back without blank lines
    const weekLineIndices: number[] = [];
    for (let i = 0; i < lines.length; i++) {
      if (tryExtractFormatBWeeks(lines[i]) !== null) {
        weekLineIndices.push(i);
      }
    }

    if (weekLineIndices.length === 0) {
      continue;
    }

    if (weekLineIndices.length === 1) {
      const parsed = parseSingleFormatBBlock(lines);
      if (parsed) entries.push(parsed);
      continue;
    }

    // Multiple week lines -> split into sub-blocks where each new block starts before its week line
    // Typically 1 line before each subsequent week line is the new courseName
    const subBlocks: string[][] = [];
    let start = 0;
    for (let k = 1; k < weekLineIndices.length; k++) {
      const nextWeekIdx = weekLineIndices[k];
      const splitPoint = Math.max(start + 2, nextWeekIdx - 1);
      subBlocks.push(lines.slice(start, splitPoint));
      start = splitPoint;
    }
    subBlocks.push(lines.slice(start));

    for (const sub of subBlocks) {
      const parsed = parseSingleFormatBBlock(sub);
      if (parsed) entries.push(parsed);
    }
  }

  if (entries.length === 0) {
    return null;
  }

  return { entries, errors: [] };
}

function applyCellCancellations(entries: ParsedCellEntry[]): {
  active: ParsedCellEntry[];
  skippedCancelledCount: number;
} {
  const cancelledByCourseTeacher = new Map<string, Set<number>>();
  let skippedCancelledCount = 0;

  for (const e of entries) {
    if (e.isCancelled) {
      skippedCancelledCount++;
      const key = `${e.courseName}\0${e.teacher}`;
      let set = cancelledByCourseTeacher.get(key);
      if (!set) {
        set = new Set<number>();
        cancelledByCourseTeacher.set(key, set);
      }
      for (const w of e.weeks) {
        set.add(w);
      }
    }
  }

  const active: ParsedCellEntry[] = [];
  for (const e of entries) {
    if (e.isCancelled) continue;
    const key = `${e.courseName}\0${e.teacher}`;
    const cancelledWeeks = cancelledByCourseTeacher.get(key);
    if (cancelledWeeks && cancelledWeeks.size > 0) {
      const remaining = e.weeks.filter((w) => !cancelledWeeks.has(w));
      if (remaining.length > 0) {
        active.push({ ...e, weeks: remaining });
      }
    } else {
      active.push(e);
    }
  }

  return { active, skippedCancelledCount };
}

// ============================================================================
// Weekly Matrix Layout Parser
// ============================================================================

interface MatrixHeaderInfo {
  headerRow: number;
  dayCols: Map<number, DayOfWeek>;
  minDayCol: number;
}

function findWeeklyMatrixHeader(grid: SheetGrid): MatrixHeaderInfo | null {
  const maxScan = Math.min(grid.rowCount, 15);
  for (let r = 0; r < maxScan; r++) {
    const dayCols = new Map<number, DayOfWeek>();
    const seenDays = new Set<DayOfWeek>();

    for (let c = 0; c < grid.colCount; c++) {
      const cell = grid.occupancy.get(gridKey(r, c));
      if (!cell || cell.row !== r || cell.col !== c) continue;
      const day = parseWeekdayHeader(cell.text);
      if (day !== null && !seenDays.has(day)) {
        dayCols.set(c, day);
        seenDays.add(day);
      }
    }

    if (dayCols.size >= 3) {
      const minDayCol = Math.min(...dayCols.keys());
      return { headerRow: r, dayCols, minDayCol };
    }
  }
  return null;
}

function parseWeeklyMatrix(
  grid: SheetGrid,
  header: MatrixHeaderInfo
): {
  rawSlots: CourseSlotDraft[];
  unparsed: UnparsedItem[];
  skippedCancelledCount: number;
  lastMatrixRow: number;
  inlinePeriods: Map<number, PeriodItem>;
} {
  const rawSlots: CourseSlotDraft[] = [];
  const unparsed: UnparsedItem[] = [];
  let skippedCancelledCount = 0;
  const inlinePeriods = new Map<number, PeriodItem>();

  // Step 1: Identify matrix period rows
  const rowPeriodMap = new Map<number, { start: number; end: number }>();
  let lastPeriodSeen = 0;
  let lastMatrixRow = header.headerRow;

  for (let r = header.headerRow + 1; r < grid.rowCount; r++) {
    // Check if a wide banner/footer cell spans across the weekday columns
    let isBannerRow = false;
    for (let c = 0; c < grid.colCount; c++) {
      const cell = grid.occupancy.get(gridKey(r, c));
      if (cell && cell.row === r && cell.col === c && cell.colSpan >= 3) {
        isBannerRow = true;
        break;
      }
    }
    if (isBannerRow && rowPeriodMap.size > 0) {
      break;
    }

    // Look for period label in columns to the left of minDayCol
    let parsedPeriod: ParsedPeriodLabel | null = null;
    for (let c = header.minDayCol - 1; c >= 0; c--) {
      const cell = grid.occupancy.get(gridKey(r, c));
      if (!cell) continue;
      // Avoid matching a full-row bell schedule entry in col 0
      if (cell.colSpan >= 3) continue;
      const candidate = parsePeriodRowLabel(cell.text);
      if (candidate) {
        parsedPeriod = candidate;
        break;
      }
    }

    if (!parsedPeriod) {
      if (rowPeriodMap.size > 0) {
        // End of weekly matrix body
        break;
      }
      continue;
    }

    // If period numbers restart (e.g. seeing 第一节 again after 第八节/第十二节), we've hit footer bell schedule
    if (rowPeriodMap.size > 0 && parsedPeriod.start <= lastPeriodSeen) {
      break;
    }

    rowPeriodMap.set(r, { start: parsedPeriod.start, end: parsedPeriod.end });
    lastPeriodSeen = parsedPeriod.end;
    lastMatrixRow = r;

    if (
      parsedPeriod.start === parsedPeriod.end &&
      parsedPeriod.inlineStartTime &&
      parsedPeriod.inlineEndTime &&
      !inlinePeriods.has(parsedPeriod.start)
    ) {
      inlinePeriods.set(parsedPeriod.start, {
        period: parsedPeriod.start,
        startTime: parsedPeriod.inlineStartTime,
        endTime: parsedPeriod.inlineEndTime,
      });
    }
  }

  // Step 2: Process each anchor cell within the weekly matrix body
  const processedAnchors = new Set<string>();

  for (let r = header.headerRow + 1; r <= lastMatrixRow; r++) {
    if (!rowPeriodMap.has(r)) continue;

    for (const [colIdx, dayOfWeek] of header.dayCols.entries()) {
      const cell = grid.occupancy.get(gridKey(r, colIdx));
      if (!cell) continue;
      if (cell.row !== r || cell.col !== colIdx) continue;

      const anchorId = gridKey(cell.row, cell.col);
      if (processedAnchors.has(anchorId)) continue;
      processedAnchors.add(anchorId);

      const cellText = cell.text.trim();
      if (!cellText) continue;

      // Compute startPeriod..endPeriod from all covered matrix rows
      let startPeriod = Number.POSITIVE_INFINITY;
      let endPeriod = 0;
      for (let rr = cell.row; rr < cell.row + cell.rowSpan; rr++) {
        const p = rowPeriodMap.get(rr);
        if (p) {
          if (p.start < startPeriod) startPeriod = p.start;
          if (p.end > endPeriod) endPeriod = p.end;
        }
      }
      if (!Number.isFinite(startPeriod) || endPeriod < startPeriod) {
        const base = rowPeriodMap.get(r)!;
        startPeriod = base.start;
        endPeriod = Math.min(MAX_PERIOD, base.start + cell.rowSpan - 1);
      }

      const lines = cellText
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l.length > 0);

      // Try Format A (树维/金智) first, then Format B (正方/强智/通用)
      let outcome = tryParseFormatACell(lines);
      if (!outcome) {
        outcome = tryParseFormatBCell(cellText);
      }

      if (!outcome || (outcome.entries.length === 0 && outcome.errors.length === 0)) {
        unparsed.push({
          line: cell.row + 1,
          reason: `无法解析星期${dayOfWeek}第${startPeriod}-${endPeriod}节课程单元格`,
          raw: cellText,
        });
        continue;
      }

      for (const err of outcome.errors) {
        unparsed.push({
          line: cell.row + 1,
          reason: `星期${dayOfWeek}第${startPeriod}-${endPeriod}节部分条目解析失败: ${err}`,
          raw: cellText,
        });
      }

      const { active, skippedCancelledCount: cellCancelled } =
        applyCellCancellations(outcome.entries);
      skippedCancelledCount += cellCancelled;

      for (const entry of active) {
        rawSlots.push({
          id: `excel-raw-${cell.row + 1}-${colIdx + 1}-${rawSlots.length + 1}`,
          courseName: entry.courseName,
          dayOfWeek,
          startPeriod,
          endPeriod,
          weeks: entry.weeks,
          teacher: entry.teacher,
          location: entry.location,
          sourceLine: cell.row + 1,
        });
      }
    }
  }

  return {
    rawSlots,
    unparsed,
    skippedCancelledCount,
    lastMatrixRow,
    inlinePeriods,
  };
}

// ============================================================================
// Embedded Bell Schedule & Campus Extractor
// ============================================================================

interface CampusPeriodGroup {
  campus?: string;
  periods: Map<number, PeriodItem>;
}

const BELL_ENTRY_RE =
  /(?:第\s*([一二三四五六七八九十\d]+)\s*节|(?<![:\d])(\d{1,2})\s*节)\s*[:：]?\s*(\d{1,2})\s*[:：]\s*(\d{2})\s*[~～\-—–至到]\s*(\d{1,2})\s*[:：]\s*(\d{2})/g;

function cleanCampusLabel(raw: string): string | undefined {
  let s = raw
    .replace(/(?:作息时间表?|上课时间表?|节次时间表?|时间表|备注|说明|附注)/g, '')
    .replace(/^[\s:：()（）【】\[\]\-—–·、,，;；]+/, '')
    .replace(/[\s:：()（）【】\[\]\-—–·、,，;；]+$/, '')
    .trim();

  if (!s || s.length < 2 || s.length > 24) return undefined;
  if (isPiiText(s)) return undefined;
  if (/^第?\s*[一二三四五六七八九十\d]+\s*节/.test(s)) return undefined;
  if (/^\d+$/.test(s)) return undefined;
  return s;
}

function looksLikeCampusHeaderLine(line: string): string | undefined {
  if (isPiiText(line)) return undefined;
  if (!/(?:校区|本部|分部|园区|分院)/.test(line)) return undefined;
  const cleaned = cleanCampusLabel(line);
  if (!cleaned) return undefined;
  // Avoid long prose sentences that happen to mention a campus
  if (/[。！？]/.test(cleaned)) return undefined;
  return cleaned;
}

function extractBellSchedule(
  grid: SheetGrid,
  afterRow: number,
  slots: CourseSlotDraft[],
  inlinePeriods?: Map<number, PeriodItem>
): { detectedPeriods?: PeriodItem[]; detectedCampus?: string } {
  const lines: string[] = [];

  for (let r = afterRow + 1; r < grid.rowCount; r++) {
    const rowCells: string[] = [];
    for (let c = 0; c < grid.colCount; c++) {
      const cell = grid.occupancy.get(gridKey(r, c));
      if (cell && cell.row === r && cell.col === c && cell.text.length > 0) {
        rowCells.push(cell.text);
      }
    }
    if (rowCells.length === 0) continue;

    if (rowCells.length === 1 && rowCells[0].includes('\n')) {
      lines.push(...rowCells[0].split('\n'));
    } else if (rowCells.some((t) => t.includes('\n'))) {
      for (const cellText of rowCells) {
        lines.push(...cellText.split('\n'));
      }
    } else {
      lines.push(rowCells.join(' '));
    }
  }

  if (grid.postLines) {
    lines.push(...grid.postLines);
  }

  const groups: CampusPeriodGroup[] = [];
  let currentGroup: CampusPeriodGroup | null = null;
  let pendingCampus: string | undefined;

  const ensureGroup = (campus?: string): CampusPeriodGroup => {
    if (campus) {
      const existing = groups.find((g) => g.campus === campus);
      if (existing) {
        currentGroup = existing;
        return existing;
      }
      const created: CampusPeriodGroup = { campus, periods: new Map() };
      groups.push(created);
      currentGroup = created;
      return created;
    }
    if (!currentGroup) {
      currentGroup = { campus: pendingCampus, periods: new Map() };
      pendingCampus = undefined;
      groups.push(currentGroup);
    }
    return currentGroup;
  };

  for (const rawLine of lines) {
    const line = normalizeFullwidth(rawLine).trim();
    if (!line || isPiiText(line)) continue;

    BELL_ENTRY_RE.lastIndex = 0;
    const matches = Array.from(line.matchAll(BELL_ENTRY_RE));

    if (matches.length === 0) {
      const campusHeader = looksLikeCampusHeaderLine(line);
      if (campusHeader) {
        pendingCampus = campusHeader;
        currentGroup = null;
      }
      continue;
    }

    // Check text before the first match for an inline campus label (e.g. "学校本部: 第一节 08:00~ 08:45")
    const prefix = line.slice(0, matches[0].index ?? 0).trim();
    if (prefix.length > 0) {
      const inlineCampus = cleanCampusLabel(prefix);
      if (inlineCampus) {
        ensureGroup(inlineCampus);
        pendingCampus = undefined;
      }
    }

    for (const m of matches) {
      const periodToken = m[1] ?? m[2];
      const periodNum = parseChineseOrArabicInt(periodToken);
      const startTime = normalizeTimeHHmm(m[3], m[4]);
      const endTime = normalizeTimeHHmm(m[5], m[6]);

      if (
        periodNum === null ||
        periodNum < MIN_PERIOD ||
        periodNum > MAX_PERIOD ||
        !startTime ||
        !endTime
      ) {
        continue;
      }

      let target = ensureGroup();
      // If period already exists in current unnamed group, start a new group
      if (target.periods.has(periodNum) && !target.campus) {
        target = { periods: new Map() };
        groups.push(target);
        currentGroup = target;
      }

      if (!target.periods.has(periodNum)) {
        target.periods.set(periodNum, {
          period: periodNum,
          startTime,
          endTime,
        });
      }
    }
  }

  const validGroups = groups.filter((g) => g.periods.size >= 4);

  if (validGroups.length === 0) {
    if (inlinePeriods && inlinePeriods.size >= 4) {
      const sorted = Array.from(inlinePeriods.values()).sort(
        (a, b) => a.period - b.period
      );
      return { detectedPeriods: sorted };
    }
    return {};
  }

  // Pick campus most matched by imported course locations, fallback to first group with >= 4 periods
  let bestGroup = validGroups[0];
  let bestScore = -1;

  for (const g of validGroups) {
    let score = 0;
    if (g.campus) {
      for (const slot of slots) {
        if (slot.location && slot.location.includes(g.campus)) {
          score++;
        }
      }
    }
    if (score > bestScore) {
      bestScore = score;
      bestGroup = g;
    }
  }

  if (bestScore <= 0) {
    bestGroup = validGroups[0];
  }

  const detectedPeriods = Array.from(bestGroup.periods.values()).sort(
    (a, b) => a.period - b.period
  );

  return {
    detectedPeriods,
    detectedCampus: bestGroup.campus,
  };
}

// ============================================================================
// Slot Deduplication / Merging & Deterministic Sorting
// ============================================================================

function mergeAndSortSlots(rawSlots: CourseSlotDraft[]): {
  slots: CourseSlotDraft[];
  mergedSlotCount: number;
} {
  const map = new Map<
    string,
    { slot: CourseSlotDraft; weekSet: Set<number> }
  >();
  let mergedSlotCount = 0;

  for (const slot of rawSlots) {
    const key = [
      slot.courseName,
      slot.dayOfWeek,
      slot.startPeriod,
      slot.endPeriod,
      slot.teacher,
      slot.location,
    ].join('\0');

    const existing = map.get(key);
    if (existing) {
      mergedSlotCount++;
      for (const w of slot.weeks) {
        existing.weekSet.add(w);
      }
      if (
        slot.sourceLine !== undefined &&
        (existing.slot.sourceLine === undefined ||
          slot.sourceLine < existing.slot.sourceLine)
      ) {
        existing.slot.sourceLine = slot.sourceLine;
      }
    } else {
      map.set(key, {
        slot: { ...slot },
        weekSet: new Set(slot.weeks),
      });
    }
  }

  const merged: CourseSlotDraft[] = [];
  for (const { slot, weekSet } of map.values()) {
    merged.push({
      ...slot,
      weeks: Array.from(weekSet).sort((a, b) => a - b),
    });
  }

  merged.sort((a, b) => {
    if (a.dayOfWeek !== b.dayOfWeek) return a.dayOfWeek - b.dayOfWeek;
    if (a.startPeriod !== b.startPeriod) return a.startPeriod - b.startPeriod;
    if (a.endPeriod !== b.endPeriod) return a.endPeriod - b.endPeriod;
    const nameCmp = a.courseName.localeCompare(b.courseName, 'zh-CN');
    if (nameCmp !== 0) return nameCmp;
    const locCmp = a.location.localeCompare(b.location, 'zh-CN');
    if (locCmp !== 0) return locCmp;
    return (a.weeks[0] ?? 0) - (b.weeks[0] ?? 0);
  });

  // Assign deterministic final IDs
  const finalized = merged.map((slot, idx) => ({
    ...slot,
    id: `excel-slot-${idx + 1}`,
  }));

  return { slots: finalized, mergedSlotCount };
}

// ============================================================================
// Main Entry Point
// ============================================================================

function detectTextFormat(text: string): 'xml-xls' | 'html-xls' | 'unknown' {
  const head = text.slice(0, 4096);
  if (
    /<(?:[A-Za-z_][\w.-]*:)?Workbook\b/i.test(head) ||
    /schemas-microsoft-com:office:spreadsheet/i.test(head)
  ) {
    return 'xml-xls';
  }
  if (/<(?:!doctype\s+html|html|table|tr)\b/i.test(head)) {
    return 'html-xls';
  }
  return 'unknown';
}

/**
 * Parse an Excel (.xlsx / .xls) timetable from an ArrayBuffer, Uint8Array, or string.
 * Auto-detects OOXML `.xlsx`, HTML-as-`.xls`, SpreadsheetML 2003 XML `.xls`, and legacy OLE2 `.xls`.
 */
export async function parseExcelTimetable(
  input: ArrayBuffer | Uint8Array | string,
  _fileName?: string
): Promise<ExcelParseResult> {
  let format: ExcelFormat = 'unknown';
  let grid: SheetGrid | null = null;

  try {
    if (typeof input === 'string') {
      const trimmed = input.replace(/^\uFEFF/, '').trim();
      if (!trimmed) {
        return {
          slots: [],
          unparsed: [],
          format: 'unknown',
          skippedCancelledCount: 0,
          mergedSlotCount: 0,
        };
      }
      format = detectTextFormat(trimmed);
      if (format === 'xml-xls') {
        grid = parseSpreadsheetMlToGrid(trimmed);
      } else if (format === 'html-xls') {
        grid = parseHtmlToGrid(trimmed);
      } else {
        return {
          slots: [],
          unparsed: [
            {
              line: 1,
              reason:
                '无法识别的文件内容，请确认上传的是 .xlsx、HTML 课表 .xls 或 SpreadsheetML XML 课表文件。',
              raw: trimmed.slice(0, 120),
            },
          ],
          format: 'unknown',
          skippedCancelledCount: 0,
          mergedSlotCount: 0,
        };
      }
    } else {
      const bytes =
        input instanceof Uint8Array ? input : new Uint8Array(input);
      if (bytes.length === 0) {
        return {
          slots: [],
          unparsed: [],
          format: 'unknown',
          skippedCancelledCount: 0,
          mergedSlotCount: 0,
        };
      }

      if (
        startsWithMagic(bytes, [0x50, 0x4b, 0x03, 0x04]) ||
        startsWithMagic(bytes, [0x50, 0x4b, 0x05, 0x06]) ||
        startsWithMagic(bytes, [0x50, 0x4b, 0x07, 0x08])
      ) {
        format = 'xlsx';
        grid = await parseXlsxToGrid(bytes);
      } else if (startsWithMagic(bytes, OLE2_MAGIC)) {
        return {
          slots: [],
          unparsed: [
            {
              line: 1,
              reason:
                '检测到旧版二进制 Excel (.xls / OLE2-BIFF8) 文件，当前暂不支持直接解析。请在 Excel 或 WPS 中打开该文件，选择「另存为」→「Excel 工作簿 (*.xlsx)」后重新导入。',
              raw: 'OLE2/BIFF8 (.xls)',
            },
          ],
          format: 'biff-xls',
          skippedCancelledCount: 0,
          mergedSlotCount: 0,
        };
      } else {
        const text = decodeTextBytes(bytes).replace(/^\uFEFF/, '').trim();
        format = detectTextFormat(text);
        if (format === 'xml-xls') {
          grid = parseSpreadsheetMlToGrid(text);
        } else if (format === 'html-xls') {
          grid = parseHtmlToGrid(text);
        } else {
          return {
            slots: [],
            unparsed: [
              {
                line: 1,
                reason:
                  '无法识别该文件格式，请确认文件为有效的 .xlsx 或教务系统导出的 .xls 课表文件。',
                raw: text.slice(0, 120),
              },
            ],
            format: 'unknown',
            skippedCancelledCount: 0,
            mergedSlotCount: 0,
          };
        }
      }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      slots: [],
      unparsed: [
        {
          line: 1,
          reason: `Excel 文件解析失败: ${message}`,
          raw: _fileName ?? format,
        },
      ],
      format,
      skippedCancelledCount: 0,
      mergedSlotCount: 0,
    };
  }

  if (!grid || grid.cells.length === 0) {
    return {
      slots: [],
      unparsed: [
        {
          line: 1,
          reason: '工作表为空，未检测到任何课表单元格。',
          raw: grid?.sheetName ?? '',
        },
      ],
      format,
      sheetName: grid?.sheetName,
      skippedCancelledCount: 0,
      mergedSlotCount: 0,
    };
  }

  // Try Weekly Matrix layout first, then Flat Tabular layout
  const matrixHeader = findWeeklyMatrixHeader(grid);
  if (matrixHeader) {
    const detectedTermLabel = extractTermLabel(grid, matrixHeader.headerRow);
    const matrixRes = parseWeeklyMatrix(grid, matrixHeader);
    const { slots, mergedSlotCount } = mergeAndSortSlots(matrixRes.rawSlots);
    const { detectedPeriods, detectedCampus } = extractBellSchedule(
      grid,
      matrixRes.lastMatrixRow,
      slots,
      matrixRes.inlinePeriods
    );

    return {
      slots,
      unparsed: matrixRes.unparsed,
      format,
      sheetName: grid.sheetName,
      detectedTermLabel,
      detectedPeriods,
      detectedCampus,
      skippedCancelledCount: matrixRes.skippedCancelledCount,
      mergedSlotCount,
    };
  }

  const tabularHeader = findFlatTabularHeader(grid);
  if (tabularHeader) {
    const detectedTermLabel = extractTermLabel(grid, tabularHeader.row);
    const tabRes = parseFlatTabular(
      grid,
      tabularHeader.row,
      tabularHeader.colIndex
    );
    const { slots, mergedSlotCount } = mergeAndSortSlots(tabRes.rawSlots);
    const { detectedPeriods, detectedCampus } = extractBellSchedule(
      grid,
      tabRes.lastDataRow,
      slots
    );

    return {
      slots,
      unparsed: tabRes.unparsed,
      format,
      sheetName: grid.sheetName,
      detectedTermLabel,
      detectedPeriods,
      detectedCampus,
      skippedCancelledCount: 0,
      mergedSlotCount,
    };
  }

  return {
    slots: [],
    unparsed: [
      {
        line: 1,
        reason:
          '未识别到课表表头（未找到「星期一~星期日」周课表矩阵或「课程名称/星期/开始节数/结束节数/周数」表格列）。',
        raw: grid.cells
          .slice(0, 6)
          .map((c) => c.text)
          .filter(Boolean)
          .join(' | '),
      },
    ],
    format,
    sheetName: grid.sheetName,
    detectedTermLabel: extractTermLabel(grid, grid.rowCount),
    skippedCancelledCount: 0,
    mergedSlotCount: 0,
  };
}

// ============================================================================
// Synthetic Anonymized Demo Sample (Zero Student PII)
// ============================================================================

/**
 * Synthetic anonymized university HTML-as-.xls weekly timetable sample for UI demonstration.
 * Features rowspan=2 & rowspan=4 blocks, odd/even weeks, duplicate week-entry merging,
 * 停课 cancellation filtering, and an embedded 12-period bell schedule.
 */
export const SAMPLE_EXCEL_TIMETABLE_HTML = `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>示例学期课表</title></head>
<body>
<table>
  <tr><td colspan="9">2026-2027学年秋季 课程表（演示样例）</td></tr>
  <tr>
    <th colspan="2">节次 / 星期</th>
    <th>星期一</th>
    <th>星期二</th>
    <th>星期三</th>
    <th>星期四</th>
    <th>星期五</th>
    <th>星期六</th>
    <th>星期日</th>
  </tr>
  <tr>
    <td rowspan="4">上午</td>
    <td>第一节</td>
    <td rowspan="2">操作系统 (3030112017.01) (张明)<br style="mso-data-placement: same-cell">(1-3单,4-10 工学馆129(学校本部))<br style="mso-data-placement: same-cell">操作系统 (3030112017.01) (张明)<br style="mso-data-placement: same-cell">(8-10双 停课(学校本部))</td>
    <td rowspan="2">计算机组成原理 (3030112008.01) (李华)<br style="mso-data-placement: same-cell">(1-16 信工楼402(学校本部))</td>
    <td></td>
    <td rowspan="2">高等数学(上) (1010100101.02) (赵敏)<br style="mso-data-placement: same-cell">(1-16 主楼301(学校本部))</td>
    <td rowspan="2">操作系统 (3030112017.01) (张明)<br style="mso-data-placement: same-cell">(15 工学馆129(学校本部))<br style="mso-data-placement: same-cell">操作系统 (3030112017.01) (张明)<br style="mso-data-placement: same-cell">(13 工学馆129(学校本部))<br style="mso-data-placement: same-cell">操作系统 (3030112017.01) (张明)<br style="mso-data-placement: same-cell">(11 工学馆129(学校本部))</td>
    <td></td>
    <td></td>
  </tr>
  <tr>
    <td>第二节</td>
    <td></td>
    <td></td>
    <td></td>
  </tr>
  <tr>
    <td>第三节</td>
    <td rowspan="2">高等数学(上) (1010100101.02) (赵敏)<br style="mso-data-placement: same-cell">(1-16 主楼301(学校本部))</td>
    <td rowspan="2">大学英语 (2010200301.04) (林芳)<br style="mso-data-placement: same-cell">(1-16 外语楼102(学校本部))</td>
    <td rowspan="2">数据结构 (3030112005.01) (王磊)<br style="mso-data-placement: same-cell">(1-16 教三201(学校本部))</td>
    <td></td>
    <td></td>
    <td></td>
    <td></td>
  </tr>
  <tr>
    <td>第四节</td>
    <td></td>
    <td></td>
    <td></td>
    <td></td>
  </tr>
  <tr>
    <td rowspan="4">下午</td>
    <td>第五节</td>
    <td></td>
    <td></td>
    <td rowspan="2">软件工程 (3030112031.01) (陈刚)<br style="mso-data-placement: same-cell">(1-8 软件楼208(学校本部))<br style="mso-data-placement: same-cell">数据库系统原理 (3030112035.01) (孙悦)<br style="mso-data-placement: same-cell">(9,14-17 软件楼208(学校本部))</td>
    <td rowspan="4">计算机组成原理实验 (3030112009.01) (李华)<br style="mso-data-placement: same-cell">(5-12 实验楼A301(学校本部))</td>
    <td></td>
    <td></td>
    <td></td>
  </tr>
  <tr>
    <td>第六节</td>
    <td></td>
    <td></td>
    <td></td>
    <td></td>
    <td></td>
  </tr>
  <tr>
    <td>第七节</td>
    <td></td>
    <td></td>
    <td></td>
    <td></td>
    <td></td>
    <td></td>
  </tr>
  <tr>
    <td>第八节</td>
    <td></td>
    <td></td>
    <td></td>
    <td></td>
    <td></td>
    <td></td>
  </tr>
  <tr>
    <td rowspan="4">晚上</td>
    <td>第九节</td>
    <td rowspan="2">人工智能导论 (3030112050.01) (周洋)<br style="mso-data-placement: same-cell">(2-14双 创新楼305(学校本部))</td>
    <td></td>
    <td></td>
    <td></td>
    <td></td>
    <td></td>
    <td></td>
  </tr>
  <tr>
    <td>第十节</td>
    <td></td>
    <td></td>
    <td></td>
    <td></td>
    <td></td>
    <td></td>
  </tr>
  <tr>
    <td>第十一节</td>
    <td></td>
    <td></td>
    <td></td>
    <td></td>
    <td></td>
    <td></td>
    <td></td>
  </tr>
  <tr>
    <td>第十二节</td>
    <td></td>
    <td></td>
    <td></td>
    <td></td>
    <td></td>
    <td></td>
    <td></td>
  </tr>
  <tr>
    <td colspan="9">学校本部: 第一节 08:00~ 08:45 第二节 08:55~ 09:40 第三节 10:00~ 10:45 第四节 10:55~ 11:40 第五节 14:00~ 14:45 第六节 14:55~ 15:40 第七节 16:00~ 16:45 第八节 16:55~ 17:40 第九节 19:00~ 19:45 第十节 19:55~ 20:40 第十一节 20:50~ 21:35 第十二节 21:45~ 22:30</td>
  </tr>
</table>
</body>
</html>`;
