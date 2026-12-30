import { describe, expect, it } from 'vitest';
import {
  parseExcelTimetable,
  SAMPLE_EXCEL_TIMETABLE_HTML,
} from '../src/core/parsers/excelTimetable';

// ============================================================================
// Pure-TS Real Binary .xlsx (ZIP + OOXML) Builder for Tests
// ============================================================================

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    c = CRC32_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

async function deflateRaw(input: Uint8Array): Promise<Uint8Array> {
  const cs = new CompressionStream('deflate-raw');
  const writer = cs.writable.getWriter();
  const reader = cs.readable.getReader();

  const copy = new Uint8Array(input.byteLength);
  copy.set(input);
  const writePromise = writer.write(copy).then(() => writer.close());

  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      total += value.byteLength;
    }
  }
  await writePromise;

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

interface ZipInputEntry {
  name: string;
  content: string | Uint8Array;
  compression?: 'stored' | 'deflate';
  /** Mimic Excel/openpyxl bit-3 data descriptor (local header sizes set to 0) */
  useDataDescriptor?: boolean;
}

async function buildZipArchive(entries: ZipInputEntry[]): Promise<Uint8Array> {
  const encoder = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let localOffset = 0;

  for (const item of entries) {
    const nameBytes = encoder.encode(item.name);
    const uncompressed =
      typeof item.content === 'string'
        ? encoder.encode(item.content)
        : item.content;
    const method = item.compression === 'stored' ? 0 : 8;
    const compressed =
      method === 8 ? await deflateRaw(uncompressed) : uncompressed;
    const checksum = crc32(uncompressed);
    const flags = item.useDataDescriptor ? 0x0008 : 0x0000;

    // Local File Header (30 bytes + name)
    const lh = new Uint8Array(30 + nameBytes.length);
    const lhView = new DataView(lh.buffer);
    lhView.setUint32(0, 0x04034b50, true);
    lhView.setUint16(4, 20, true); // version needed
    lhView.setUint16(6, flags, true);
    lhView.setUint16(8, method, true);
    lhView.setUint16(10, 0, true); // mod time
    lhView.setUint16(12, 0, true); // mod date
    lhView.setUint32(14, item.useDataDescriptor ? 0 : checksum, true);
    lhView.setUint32(18, item.useDataDescriptor ? 0 : compressed.length, true);
    lhView.setUint32(
      22,
      item.useDataDescriptor ? 0 : uncompressed.length,
      true
    );
    lhView.setUint16(26, nameBytes.length, true);
    lhView.setUint16(28, 0, true); // extra length
    lh.set(nameBytes, 30);

    localParts.push(lh, compressed);

    let dataDescriptorLen = 0;
    if (item.useDataDescriptor) {
      const dd = new Uint8Array(16);
      const ddView = new DataView(dd.buffer);
      ddView.setUint32(0, 0x08074b50, true);
      ddView.setUint32(4, checksum, true);
      ddView.setUint32(8, compressed.length, true);
      ddView.setUint32(12, uncompressed.length, true);
      localParts.push(dd);
      dataDescriptorLen = 16;
    }

    // Central Directory Header (46 bytes + name)
    const cd = new Uint8Array(46 + nameBytes.length);
    const cdView = new DataView(cd.buffer);
    cdView.setUint32(0, 0x02014b50, true);
    cdView.setUint16(4, 20, true); // version made by
    cdView.setUint16(6, 20, true); // version needed
    cdView.setUint16(8, flags, true);
    cdView.setUint16(10, method, true);
    cdView.setUint16(12, 0, true);
    cdView.setUint16(14, 0, true);
    cdView.setUint32(16, checksum, true);
    cdView.setUint32(20, compressed.length, true);
    cdView.setUint32(24, uncompressed.length, true);
    cdView.setUint16(28, nameBytes.length, true);
    cdView.setUint16(30, 0, true); // extra
    cdView.setUint16(32, 0, true); // comment
    cdView.setUint16(34, 0, true); // disk start
    cdView.setUint16(36, 0, true); // internal attrs
    cdView.setUint32(38, 0, true); // external attrs
    cdView.setUint32(42, localOffset, true);
    cd.set(nameBytes, 46);
    centralParts.push(cd);

    localOffset += lh.length + compressed.length + dataDescriptorLen;
  }

  const cdOffset = localOffset;
  let cdSize = 0;
  for (const part of centralParts) cdSize += part.length;

  // End of Central Directory (22 bytes)
  const eocd = new Uint8Array(22);
  const eocdView = new DataView(eocd.buffer);
  eocdView.setUint32(0, 0x06054b50, true);
  eocdView.setUint16(4, 0, true);
  eocdView.setUint16(6, 0, true);
  eocdView.setUint16(8, entries.length, true);
  eocdView.setUint16(10, entries.length, true);
  eocdView.setUint32(12, cdSize, true);
  eocdView.setUint32(16, cdOffset, true);
  eocdView.setUint16(20, 0, true);

  const totalSize = cdOffset + cdSize + eocd.length;
  const archive = new Uint8Array(totalSize);
  let pos = 0;
  for (const p of [...localParts, ...centralParts, eocd]) {
    archive.set(p, pos);
    pos += p.length;
  }
  return archive;
}

interface XlsxFixtureOptions {
  sheetName?: string;
  sheetTarget?: string;
  sharedStringsXml?: string;
  sheetXml: string;
  compression?: 'stored' | 'deflate';
  useDataDescriptor?: boolean;
}

async function buildXlsxFixture(opts: XlsxFixtureOptions): Promise<Uint8Array> {
  const sheetName = opts.sheetName ?? '我的课表';
  const sheetTarget = opts.sheetTarget ?? 'worksheets/sheet1.xml';
  const targetZipPath = sheetTarget.startsWith('xl/')
    ? sheetTarget
    : `xl/${sheetTarget}`;
  const compression = opts.compression ?? 'deflate';
  const useDataDescriptor = opts.useDataDescriptor ?? false;

  const workbookXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"
          xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="${sheetName}" sheetId="1" r:id="rId1"/>
  </sheets>
</workbook>`;

  const relsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="${sheetTarget}"/>
</Relationships>`;

  const zipEntries: ZipInputEntry[] = [
    {
      name: '[Content_Types].xml',
      content:
        '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>',
      compression: 'stored',
    },
    {
      name: 'xl/workbook.xml',
      content: workbookXml,
      compression,
      useDataDescriptor,
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      content: relsXml,
      compression,
      useDataDescriptor,
    },
    {
      name: targetZipPath,
      content: opts.sheetXml,
      compression,
      useDataDescriptor,
    },
  ];

  if (opts.sharedStringsXml) {
    zipEntries.push({
      name: 'xl/sharedStrings.xml',
      content: opts.sharedStringsXml,
      compression,
      useDataDescriptor,
    });
  }

  return buildZipArchive(zipEntries);
}

function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ============================================================================
// Test Suite
// ============================================================================

describe('Excel (.xlsx / .xls) Timetable Parser', () => {
  it('1. parses real binary deflate-compressed .xlsx weekly matrix with mergeCells, rich-text sharedStrings, multi-course cell, multi-week merge, 停课 filtering, and 12-period bell schedule', async () => {
    const sharedStringsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="15" uniqueCount="15">
  <si><t>2026-2027学年秋季 学期课表</t></si>
  <si><t>节次</t></si>
  <si><t>星期一</t></si>
  <si><t>星期二</t></si>
  <si><t>星期三</t></si>
  <si><t>星期四</t></si>
  <si><t>星期五</t></si>
  <si><t>第一节</t></si>
  <si><t>第二节</t></si>
  <si><t>第三节</t></si>
  <si><t>第四节</t></si>
  <si>
    <r><t xml:space="preserve">操作系统 </t></r>
    <r><t>(3030112017.01) (张明)_x000D__x000A_(1-16 工学馆129(学校本部))&#10;操作系统 (3030112017.01) (张明)&#10;(8-10双 停课(学校本部))</t></r>
  </si>
  <si><t>数据结构 (3030112005.01) (李华)&#10;(1-8 教三201(学校本部))&#10;算法设计与分析 (3030112019.02) (王磊)&#10;(9,14-17 教三202(学校本部))</t></si>
  <si><t>编译原理 (3030112022.01) (赵敏)&#10;(15 信息楼301(学校本部))&#10;编译原理 (3030112022.01) (赵敏)&#10;(13 信息楼301(学校本部))&#10;编译原理 (3030112022.01) (赵敏)&#10;(11 信息楼301(学校本部))</t></si>
  <si><t>嵌入式系统实验 (3030112040.01) (陈刚)&#10;(4-11 实验楼B204(学校本部))</t></si>
</sst>`;

    const bellLine =
      '学校本部: 第一节 8:00~ 8:45 第二节 08:55~ 09:40 第三节 10:00~ 10:45 第四节 10:55~ 11:40 ' +
      '第五节 14:00~ 14:45 第六节 14:55~ 15:40 第七节 16:00~ 16:45 第八节 16:55~ 17:40 ' +
      '第九节 19:00~ 19:45 第十节 19:55~ 20:40 第十一节 20:50~ 21:35 第十二节 21:45~ 22:30';

    const sheetXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1"><c r="A1" t="s"><v>0</v></c></row>
    <row r="2">
      <c r="A2" t="s"><v>1</v></c>
      <c r="B2" t="s"><v>2</v></c>
      <c r="C2" t="s"><v>3</v></c>
      <c r="D2" t="s"><v>4</v></c>
      <c r="E2" t="s"><v>5</v></c>
      <c r="F2" t="s"><v>6</v></c>
    </row>
    <row r="3">
      <c r="A3" t="s"><v>7</v></c>
      <c r="B3" t="s"><v>11</v></c>
      <c r="C3" t="s"><v>12</v></c>
      <c r="D3" s="1"/>
      <c r="E3" t="s"><v>13</v></c>
      <c r="F3" t="s"><v>14</v></c>
    </row>
    <row r="4"><c r="A4" t="s"><v>8</v></c></row>
    <row r="5"><c r="A5" t="s"><v>9</v></c></row>
    <row r="6"><c r="A6" t="s"><v>10</v></c></row>
    <row r="7"><c r="A7" t="inlineStr"><is><t>${escapeXml(bellLine)}</t></is></c></row>
  </sheetData>
  <mergeCells count="6">
    <mergeCell ref="A1:F1"/>
    <mergeCell ref="B3:B4"/>
    <mergeCell ref="C3:C4"/>
    <mergeCell ref="E3:E4"/>
    <mergeCell ref="F3:F6"/>
    <mergeCell ref="A7:F7"/>
  </mergeCells>
</worksheet>`;

    // Also enable bit-3 data descriptors to verify Central Directory sizes are used
    const xlsxBytes = await buildXlsxFixture({
      sheetName: '秋季课表',
      sheetTarget: 'worksheets/customSheet.xml',
      sharedStringsXml,
      sheetXml,
      compression: 'deflate',
      useDataDescriptor: true,
    });

    const result = await parseExcelTimetable(xlsxBytes, 'schedule.xlsx');

    expect(result.format).toBe('xlsx');
    expect(result.sheetName).toBe('秋季课表');
    expect(result.detectedTermLabel).toBe('2026-2027学年秋季');
    expect(result.unparsed).toEqual([]);
    expect(result.skippedCancelledCount).toBe(1);
    expect(result.mergedSlotCount).toBe(2); // 3 entries of 编译原理 -> 1 slot (2 merged)
    expect(result.detectedCampus).toBe('学校本部');
    expect(result.detectedPeriods).toHaveLength(12);
    expect(result.detectedPeriods?.[0]).toEqual({
      period: 1,
      startTime: '08:00',
      endTime: '08:45',
    });
    expect(result.detectedPeriods?.[11]).toEqual({
      period: 12,
      startTime: '21:45',
      endTime: '22:30',
    });

    // Expect 5 slots sorted deterministically by (dayOfWeek, startPeriod, endPeriod, courseName)
    expect(result.slots).toHaveLength(5);

    // Day 1, Period 1-2: 操作系统 with weeks 8 and 10 subtracted due to 停课
    expect(result.slots[0]).toMatchObject({
      courseName: '操作系统',
      dayOfWeek: 1,
      startPeriod: 1,
      endPeriod: 2,
      teacher: '张明',
      location: '工学馆129(学校本部)',
      weeks: [1, 2, 3, 4, 5, 6, 7, 9, 11, 12, 13, 14, 15, 16],
    });

    // Day 2, Period 1-2: multi-course cell (数据结构 + 算法设计与分析)
    const day2Names = result.slots
      .filter((s) => s.dayOfWeek === 2)
      .map((s) => s.courseName);
    expect(day2Names).toHaveLength(2);
    expect(day2Names).toContain('数据结构');
    expect(day2Names).toContain('算法设计与分析');

    const algo = result.slots.find((s) => s.courseName === '算法设计与分析');
    expect(algo).toMatchObject({
      dayOfWeek: 2,
      startPeriod: 1,
      endPeriod: 2,
      teacher: '王磊',
      location: '教三202(学校本部)',
      weeks: [9, 14, 15, 16, 17],
    });

    // Day 4, Period 1-2: 编译原理 merged from 3 separate week entries (15, 13, 11 -> [11, 13, 15])
    const compiler = result.slots.find((s) => s.courseName === '编译原理');
    expect(compiler).toMatchObject({
      dayOfWeek: 4,
      startPeriod: 1,
      endPeriod: 2,
      teacher: '赵敏',
      location: '信息楼301(学校本部)',
      weeks: [11, 13, 15],
    });

    // Day 5, Period 1-4 (rowspan=4 via F3:F6): 嵌入式系统实验
    const lab = result.slots.find((s) => s.courseName === '嵌入式系统实验');
    expect(lab).toMatchObject({
      dayOfWeek: 5,
      startPeriod: 1,
      endPeriod: 4,
      teacher: '陈刚',
      location: '实验楼B204(学校本部)',
      weeks: [4, 5, 6, 7, 8, 9, 10, 11],
    });
  });

  it('2. parses real binary .xlsx flat tabular WakeUp-style sheet (Stored ZIP entries)', async () => {
    const sheetXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1" t="inlineStr"><is><t>课程名称</t></is></c>
      <c r="B1" t="inlineStr"><is><t>星期</t></is></c>
      <c r="C1" t="inlineStr"><is><t>开始节数</t></is></c>
      <c r="D1" t="inlineStr"><is><t>结束节数</t></is></c>
      <c r="E1" t="inlineStr"><is><t>老师</t></is></c>
      <c r="F1" t="inlineStr"><is><t>地点</t></is></c>
      <c r="G1" t="inlineStr"><is><t>周数</t></is></c>
    </row>
    <row r="2">
      <c r="A2" t="str"><v>数据结构</v></c>
      <c r="B2"><v>1</v></c>
      <c r="C2"><v>1</v></c>
      <c r="D2"><v>2</v></c>
      <c r="E2" t="str"><v>张明</v></c>
      <c r="F2" t="str"><v>教三-201</v></c>
      <c r="G2" t="str"><v>1-16</v></c>
    </row>
    <row r="3">
      <c r="A3" t="inlineStr"><is><t>操作系统</t></is></c>
      <c r="B3" t="inlineStr"><is><t>星期三</t></is></c>
      <c r="C3"><v>5</v></c>
      <c r="D3"><v>6</v></c>
      <c r="E3" t="inlineStr"><is><t>无</t></is></c>
      <c r="F3" t="inlineStr"><is><t>教二-105</t></is></c>
      <c r="G3" t="inlineStr"><is><t>1-5、7-11单</t></is></c>
    </row>
    <row r="4">
      <c r="A4" t="inlineStr"><is><t>非法课程</t></is></c>
      <c r="B4"><v>9</v></c>
      <c r="C4"><v>7</v></c>
      <c r="D4"><v>5</v></c>
      <c r="E4" t="inlineStr"><is><t>测试</t></is></c>
      <c r="F4" t="inlineStr"><is><t>教一-101</t></is></c>
      <c r="G4" t="inlineStr"><is><t>1-35</v></is></c>
    </row>
  </sheetData>
</worksheet>`.replace('1-35</v>', '1-35</t>');

    const xlsxBytes = await buildXlsxFixture({
      sheetName: 'WakeUp表格',
      sheetXml,
      compression: 'stored',
    });

    const arrayBuffer = xlsxBytes.slice().buffer;
    const result = await parseExcelTimetable(arrayBuffer, 'wakeup.xlsx');

    expect(result.format).toBe('xlsx');
    expect(result.sheetName).toBe('WakeUp表格');
    expect(result.slots).toHaveLength(2);
    expect(result.slots[0]).toMatchObject({
      courseName: '数据结构',
      dayOfWeek: 1,
      startPeriod: 1,
      endPeriod: 2,
      teacher: '张明',
      location: '教三-201',
      weeks: Array.from({ length: 16 }, (_, i) => i + 1),
    });
    expect(result.slots[1]).toMatchObject({
      courseName: '操作系统',
      dayOfWeek: 3,
      startPeriod: 5,
      endPeriod: 6,
      teacher: '',
      location: '教二-105',
      weeks: [1, 2, 3, 4, 5, 7, 9, 11],
    });
    expect(result.unparsed).toHaveLength(1);
    expect(result.unparsed[0].line).toBe(4);
  });

  it('3. parses HTML-as-.xls (树维/金智) with rowspan=2/4, mso br, odd/even weeks, 停课, multi-campus bell schedule, and ignores PII row', async () => {
    const htmlXls = `<html>
<head><meta charset="utf-8"></head>
<body>
<table>
  <tr><td colspan="9">2026-2027学年秋季 个人课表</td></tr>
  <tr><td colspan="9">学号:0000000000 学生姓名:测试同学 学院:计算机学院</td></tr>
  <tr>
    <th colspan="2">节次</th>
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
    <td rowspan="2">操作系统 (3030112017.01) (王鑫)<br style="mso-data-placement: same-cell">(1-3单,4-10 工学馆129(学校本部))<br style="mso-data-placement: same-cell">操作系统 (3030112017.01) (王鑫)<br style="mso-data-placement: same-cell">(8-10双 停课(学校本部))</td>
    <td rowspan="2">计算机网络 (3030112020.02) (李明)<br style="mso-data-placement: same-cell">(9,14-17 信息楼302(学校本部))</td>
    <td>&nbsp;</td>
    <td></td>
    <td></td>
    <td></td>
    <td></td>
  </tr>
  <tr>
    <td>第二节</td>
    <td></td>
    <td></td>
    <td></td>
    <td></td>
    <td></td>
  </tr>
  <tr>
    <td>第三节</td>
    <td></td>
    <td></td>
    <td rowspan="2">概率论与数理统计(A) (1010200301.01) (刘洋)<br style="mso-data-placement: same-cell">(1-12 主楼204(学校本部))</td>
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
    <td></td>
    <td></td>
  </tr>
  <tr>
    <td rowspan="4">下午</td>
    <td>第五节</td>
    <td></td>
    <td></td>
    <td></td>
    <td rowspan="4">硬件综合实验 (3030112090.01) (周洋)<br style="mso-data-placement: same-cell">(6-13 实验楼C102(学校本部))</td>
    <td></td>
    <td></td>
    <td></td>
  </tr>
  <tr><td>第六节</td><td></td><td></td><td></td><td></td><td></td><td></td></tr>
  <tr><td>第七节</td><td></td><td></td><td></td><td></td><td></td><td></td></tr>
  <tr><td>第八节</td><td></td><td></td><td></td><td></td><td></td><td></td></tr>
  <tr><td colspan="9">新校区: 第一节 08:30~ 09:15 第二节 09:25~ 10:10 第三节 10:30~ 11:15 第四节 11:25~ 12:10 第五节 14:30~ 15:15 第六节 15:25~ 16:10</td></tr>
  <tr><td colspan="9">学校本部: 第一节 08:00~ 08:45 第二节 08:55~ 09:40 第三节 10:00~ 10:45 第四节 10:55~ 11:40 第五节 14:00~ 14:45 第六节 14:55~ 15:40 第七节 16:00~ 16:45 第八节 16:55~ 17:40</td></tr>
</table>
</body>
</html>`;

    const bytes = new TextEncoder().encode(htmlXls);
    const result = await parseExcelTimetable(bytes, 'my_schedule.xls');

    expect(result.format).toBe('html-xls');
    expect(result.detectedTermLabel).toBe('2026-2027学年秋季');
    expect(result.unparsed).toEqual([]);
    expect(result.skippedCancelledCount).toBe(1);

    // Ensure zero PII leaked anywhere in result
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('0000000000');
    expect(serialized).not.toContain('测试同学');

    // Multi-campus bell schedule selects 学校本部 because course locations match 学校本部
    expect(result.detectedCampus).toBe('学校本部');
    expect(result.detectedPeriods).toHaveLength(8);
    expect(result.detectedPeriods?.[0]).toEqual({
      period: 1,
      startTime: '08:00',
      endTime: '08:45',
    });

    expect(result.slots).toHaveLength(4);
    // 1-3单,4-10 => [1,3,4,5,6,7,8,9,10], minus 8-10双 ([8,10]) => [1,3,4,5,6,7,9]
    expect(result.slots[0]).toMatchObject({
      courseName: '操作系统',
      dayOfWeek: 1,
      startPeriod: 1,
      endPeriod: 2,
      teacher: '王鑫',
      location: '工学馆129(学校本部)',
      weeks: [1, 3, 4, 5, 6, 7, 9],
    });
    expect(result.slots[1]).toMatchObject({
      courseName: '计算机网络',
      dayOfWeek: 2,
      startPeriod: 1,
      endPeriod: 2,
      teacher: '李明',
      location: '信息楼302(学校本部)',
      weeks: [9, 14, 15, 16, 17],
    });
    expect(result.slots[2]).toMatchObject({
      courseName: '概率论与数理统计(A)',
      dayOfWeek: 3,
      startPeriod: 3,
      endPeriod: 4,
      teacher: '刘洋',
      location: '主楼204(学校本部)',
      weeks: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
    });
    expect(result.slots[3]).toMatchObject({
      courseName: '硬件综合实验',
      dayOfWeek: 4,
      startPeriod: 5,
      endPeriod: 8,
      teacher: '周洋',
      location: '实验楼C102(学校本部)',
      weeks: [6, 7, 8, 9, 10, 11, 12, 13],
    });
  });

  it('4. parses HTML-as-.xls with 正方/generic newline & ◇ cell format in arbitrary line order', async () => {
    const zfHtml = `<table>
      <tr>
        <th>节次</th><th>周一</th><th>周二</th><th>周三</th><th>周四</th><th>周五</th>
      </tr>
      <tr>
        <td>1-2节</td>
        <td>数据结构<br/>1-16周<br/>张明<br/>教三-201</td>
        <td>高等数学<br/>教一-305<br/>赵敏<br/>2-16周(双)</td>
        <td>软件工程◇周三第1,2节{第1-12周|单周}◇陈刚◇软件楼208</td>
        <td></td>
        <td></td>
      </tr>
      <tr>
        <td>3-4节</td>
        <td>大学英语<br/>林芳<br/>1-8周<br/>外语楼102<br/><br/>学术写作<br/>9-16周<br/>孙悦<br/>外语楼105</td>
        <td></td>
        <td></td>
        <td></td>
        <td></td>
      </tr>
    </table>`;

    const result = await parseExcelTimetable(zfHtml, 'zf_export.xls');

    expect(result.format).toBe('html-xls');
    expect(result.unparsed).toEqual([]);
    expect(result.slots).toHaveLength(5);

    expect(result.slots[0]).toMatchObject({
      courseName: '数据结构',
      dayOfWeek: 1,
      startPeriod: 1,
      endPeriod: 2,
      teacher: '张明',
      location: '教三-201',
      weeks: Array.from({ length: 16 }, (_, i) => i + 1),
    });

    const day1P34 = result.slots.filter(
      (s) => s.dayOfWeek === 1 && s.startPeriod === 3
    );
    expect(day1P34).toHaveLength(2);
    expect(day1P34.find((s) => s.courseName === '大学英语')).toMatchObject({
      endPeriod: 4,
      teacher: '林芳',
      location: '外语楼102',
      weeks: [1, 2, 3, 4, 5, 6, 7, 8],
    });
    expect(day1P34.find((s) => s.courseName === '学术写作')).toMatchObject({
      endPeriod: 4,
      teacher: '孙悦',
      location: '外语楼105',
      weeks: [9, 10, 11, 12, 13, 14, 15, 16],
    });

    expect(
      result.slots.find((s) => s.courseName === '高等数学')
    ).toMatchObject({
      dayOfWeek: 2,
      startPeriod: 1,
      endPeriod: 2,
      teacher: '赵敏',
      location: '教一-305',
      weeks: [2, 4, 6, 8, 10, 12, 14, 16],
    });

    expect(
      result.slots.find((s) => s.courseName === '软件工程')
    ).toMatchObject({
      dayOfWeek: 3,
      startPeriod: 1,
      endPeriod: 2,
      teacher: '陈刚',
      location: '软件楼208',
      weeks: [1, 3, 5, 7, 9, 11],
    });
  });

  it('5. parses SpreadsheetML 2003 XML .xls with ss:MergeDown and ss:Index', async () => {
    const xml2003 = `<?xml version="1.0" encoding="UTF-8"?>
<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet"
          xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">
  <Worksheet ss:Name="2026秋课表">
    <Table>
      <Row ss:Index="1">
        <Cell ss:MergeAcross="5"><Data ss:Type="String">2026-2027学年秋季 课程安排</Data></Cell>
      </Row>
      <Row ss:Index="2">
        <Cell><Data ss:Type="String">节次</Data></Cell>
        <Cell><Data ss:Type="String">Mon</Data></Cell>
        <Cell><Data ss:Type="String">Tue</Data></Cell>
        <Cell><Data ss:Type="String">Wed</Data></Cell>
        <Cell><Data ss:Type="String">Thu</Data></Cell>
        <Cell><Data ss:Type="String">Fri</Data></Cell>
      </Row>
      <Row ss:Index="3">
        <Cell><Data ss:Type="String">第1节</Data></Cell>
        <Cell ss:MergeDown="1"><Data ss:Type="String">线性代数 (101010.01) (赵敏)&#10;(1-12 主楼101)</Data></Cell>
        <Cell ss:Index="5" ss:MergeDown="3"><Data ss:Type="String">操作系统实验&#10;3-10周&#10;张明&#10;实验楼A201</Data></Cell>
      </Row>
      <Row ss:Index="4">
        <Cell><Data ss:Type="String">第2节</Data></Cell>
        <Cell ss:Index="3"><Data ss:Type="String">形势与政策 (202010.01) (林芳)&#10;(5,7 阶梯教室1)</Data></Cell>
      </Row>
      <Row ss:Index="5">
        <Cell><Data ss:Type="String">第3节</Data></Cell>
      </Row>
      <Row ss:Index="6">
        <Cell><Data ss:Type="String">第4节</Data></Cell>
      </Row>
    </Table>
  </Worksheet>
</Workbook>`;

    const result = await parseExcelTimetable(xml2003, 'legacy_xml.xls');

    expect(result.format).toBe('xml-xls');
    expect(result.sheetName).toBe('2026秋课表');
    expect(result.detectedTermLabel).toBe('2026-2027学年秋季');
    expect(result.unparsed).toEqual([]);
    expect(result.slots).toHaveLength(3);

    expect(result.slots[0]).toMatchObject({
      courseName: '线性代数',
      dayOfWeek: 1,
      startPeriod: 1,
      endPeriod: 2,
      teacher: '赵敏',
      location: '主楼101',
      weeks: Array.from({ length: 12 }, (_, i) => i + 1),
    });
    expect(result.slots[1]).toMatchObject({
      courseName: '形势与政策',
      dayOfWeek: 2,
      startPeriod: 2,
      endPeriod: 2,
      teacher: '林芳',
      location: '阶梯教室1',
      weeks: [5, 7],
    });
    expect(result.slots[2]).toMatchObject({
      courseName: '操作系统实验',
      dayOfWeek: 4,
      startPeriod: 1,
      endPeriod: 4,
      teacher: '张明',
      location: '实验楼A201',
      weeks: [3, 4, 5, 6, 7, 8, 9, 10],
    });
  });

  it('6. detects legacy binary OLE2/BIFF8 .xls and returns actionable Chinese guidance in unparsed', async () => {
    const ole2Header = new Uint8Array([
      0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0x00, 0x00, 0x00, 0x00,
      0x00, 0x00, 0x00, 0x00,
    ]);

    const result = await parseExcelTimetable(ole2Header, 'old_office97.xls');

    expect(result.format).toBe('biff-xls');
    expect(result.slots).toEqual([]);
    expect(result.unparsed).toHaveLength(1);
    expect(result.unparsed[0].reason).toMatch(/\.xlsx/);
    expect(result.unparsed[0].reason).toMatch(/Excel|WPS/);
  });

  it('7. preserves unparseable cells in weekly grid inside unparsed (never silently dropped)', async () => {
    const htmlWithBadCell = `<table>
      <tr>
        <th>节次</th><th>星期一</th><th>星期二</th><th>星期三</th>
      </tr>
      <tr>
        <td>第一节</td>
        <td rowspan="2">数据结构 (303011.01) (张明)<br>(1-16 教三201)</td>
        <td rowspan="2">教务处临时通知：本时段自习室开放，无需选课</td>
        <td rowspan="2">计算机组成原理 (303012.01) (李华)<br>(35-40 教二101)</td>
      </tr>
      <tr>
        <td>第二节</td>
      </tr>
    </table>`;

    const result = await parseExcelTimetable(htmlWithBadCell, 'partial.xls');

    expect(result.format).toBe('html-xls');
    expect(result.slots).toHaveLength(1);
    expect(result.slots[0].courseName).toBe('数据结构');

    // Both the freeform notice cell and the out-of-range week cell must be preserved in unparsed
    expect(result.unparsed).toHaveLength(2);
    expect(
      result.unparsed.some((u) => u.raw.includes('教务处临时通知'))
    ).toBe(true);
    expect(
      result.unparsed.some((u) => u.raw.includes('计算机组成原理'))
    ).toBe(true);
  });

  it('8. parses exported SAMPLE_EXCEL_TIMETABLE_HTML cleanly with zero unparsed items', async () => {
    const result = await parseExcelTimetable(
      SAMPLE_EXCEL_TIMETABLE_HTML,
      'sample.xls'
    );

    expect(result.format).toBe('html-xls');
    expect(result.unparsed).toEqual([]);
    expect(result.detectedTermLabel).toBe('2026-2027学年秋季');
    expect(result.detectedCampus).toBe('学校本部');
    expect(result.detectedPeriods).toHaveLength(12);
    expect(result.skippedCancelledCount).toBe(1);
    expect(result.mergedSlotCount).toBe(2);
    expect(result.slots.length).toBeGreaterThanOrEqual(8);

    const friOs = result.slots.find(
      (s) => s.courseName === '操作系统' && s.dayOfWeek === 5
    );
    expect(friOs?.weeks).toEqual([11, 13, 15]);

    const thuLab = result.slots.find(
      (s) => s.courseName === '计算机组成原理实验'
    );
    expect(thuLab).toMatchObject({
      dayOfWeek: 4,
      startPeriod: 5,
      endPeriod: 8,
    });
  });

  it('9. falls back to GB18030 decoding for legacy GBK-encoded HTML-as-.xls binaries', async () => {
    // Construct a valid GB18030 byte buffer containing:
    // <table><tr><th>节次</th><th>星期一</th><th>星期二</th><th>星期三</th></tr>
    // <tr><td>第1节</td><td rowspan="2">数据结构 (张明)<br>(1-8 教室101)</td><td></td><td></td></tr>
    // <tr><td>第2节</td><td></td><td></td></tr></table>
    const ascii = (s: string) => Array.from(new TextEncoder().encode(s));
    const gbkBytes = new Uint8Array([
      ...ascii('<table><tr><th>'),
      0xbd, 0xda, 0xb4, 0xce, // 节次
      ...ascii('</th><th>'),
      0xd0, 0xc7, 0xc6, 0xda, 0xd2, 0xbb, // 星期一
      ...ascii('</th><th>'),
      0xd0, 0xc7, 0xc6, 0xda, 0xb6, 0xfe, // 星期二
      ...ascii('</th><th>'),
      0xd0, 0xc7, 0xc6, 0xda, 0xc8, 0xfd, // 星期三
      ...ascii('</th></tr><tr><td>'),
      0xb5, 0xda, ...ascii('1'), 0xbd, 0xda, // 第1节
      ...ascii('</td><td rowspan="2">'),
      0xca, 0xfd, 0xbe, 0xdd, 0xbd, 0xe1, 0xb9, 0xb9, // 数据结构
      ...ascii(' ('),
      0xd5, 0xc5, 0xc3, 0xf7, // 张明
      ...ascii(')<br>(1-8 '),
      0xbd, 0xcc, 0xca, 0xd2, // 教室
      ...ascii('101)</td><td></td><td></td></tr><tr><td>'),
      0xb5, 0xda, ...ascii('2'), 0xbd, 0xda, // 第2节
      ...ascii('</td><td></td><td></td></tr></table>'),
    ]);

    const result = await parseExcelTimetable(gbkBytes, 'gbk_table.xls');

    expect(result.format).toBe('html-xls');
    expect(result.unparsed).toEqual([]);
    expect(result.slots).toHaveLength(1);
    expect(result.slots[0]).toMatchObject({
      courseName: '数据结构',
      dayOfWeek: 1,
      startPeriod: 1,
      endPeriod: 2,
      teacher: '张明',
      location: '教室101',
      weeks: [1, 2, 3, 4, 5, 6, 7, 8],
    });
  });

  it('10. handles optional course code/teacher and cancelled-only Format A cells without emitting unparsed errors', async () => {
    const html = `<table>
      <tr><th>节次</th><th>星期一</th><th>星期二</th><th>星期三</th></tr>
      <tr>
        <td>第一节</td>
        <td>离散数学 (赵敏)<br>(1-8 教一101)</td>
        <td>计算机导论<br>(17 实验楼201)</td>
        <td>形势与政策 (303099.01) (林芳)<br>(6 停课)</td>
      </tr>
    </table>`;

    const result = await parseExcelTimetable(html, 'optional.xls');

    expect(result.format).toBe('html-xls');
    expect(result.unparsed).toEqual([]);
    expect(result.skippedCancelledCount).toBe(1);
    expect(result.slots).toHaveLength(2);
    expect(result.slots[0]).toMatchObject({
      courseName: '离散数学',
      dayOfWeek: 1,
      teacher: '赵敏',
      location: '教一101',
      weeks: [1, 2, 3, 4, 5, 6, 7, 8],
    });
    expect(result.slots[1]).toMatchObject({
      courseName: '计算机导论',
      dayOfWeek: 2,
      teacher: '',
      location: '实验楼201',
      weeks: [17],
    });
  });

  it('11. collapses indented HTML source newlines before <br> and stitches wrapped bell-schedule time cells', async () => {
    const indentedHtml = `<html><body>
<table>
  <tr><td colspan="8">2026-2027学年秋季</td></tr>
  <tr><td>节次/周次</td><td>星期一</td><td>星期二</td><td>星期三</td><td>星期四</td><td>星期五</td><td>星期六</td><td>星期日</td></tr>
  <tr>
    <td>第一节</td>
    <td rowspan="2">计算机组成原理
      (3030112018.01)
      (张明)
      <br style="mso-data-placement: same-cell">
      (1-14 工学馆231(学校本部))
    </td>
    <td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td>
  </tr>
  <tr><td>第二节</td><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td></tr>
</table>
<table>
  <tr><td colspan="5">各校区作息时间说明:</td></tr>
  <tr>
    <td rowspan="2">学校本部</td>
    <td>第一节     08:00~
    08:45
</td>
    <td>第二节     08:50~
    09:35
</td>
    <td>第三节     10:05~
    10:50
</td>
    <td>第四节     10:55~
    11:40
</td>
  </tr>
  <tr>
    <td>第五节     14:00~
    14:45
</td>
    <td>第六节     14:50~
    15:35
</td>
    <td>&nbsp;</td>
    <td>&nbsp;</td>
  </tr>
</table>
</body></html>`;

    const result = await parseExcelTimetable(indentedHtml, 'indented_real_style.xls');
    expect(result.format).toBe('html-xls');
    expect(result.unparsed).toEqual([]);
    expect(result.slots).toHaveLength(1);
    expect(result.slots[0]).toMatchObject({
      courseName: '计算机组成原理',
      teacher: '张明',
      dayOfWeek: 1,
      startPeriod: 1,
      endPeriod: 2,
      location: '工学馆231(学校本部)',
    });
    expect(result.detectedCampus).toBe('学校本部');
    expect(result.detectedPeriods).toHaveLength(6);
    expect(result.detectedPeriods?.[0]).toEqual({
      period: 1,
      startTime: '08:00',
      endTime: '08:45',
    });
    expect(result.detectedPeriods?.[5]).toEqual({
      period: 6,
      startTime: '14:50',
      endTime: '15:35',
    });
  });
});
