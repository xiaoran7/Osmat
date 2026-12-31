/**
 * Osmat — Pure-Node OOXML Document Text Extractor (`office-xml-extractor.ts`).
 * Extracts structured text from `.docx`, `.xlsx`, and `.pptx` ZIP archives using only `node:zlib`,
 * enforcing zip-bomb caps and detecting encrypted/corrupted archives.
 * Author: Tanner
 */
import { inflateRawSync } from 'node:zlib';

export type OfficeExtractErrorCode =
  | 'file_too_large'
  | 'encrypted_document'
  | 'corrupted_document'
  | 'no_extractable_text';

export type OfficeExtractOutcome =
  | { ok: true; text: string }
  | { ok: false; code: OfficeExtractErrorCode; message: string };

const MAX_ZIP_ENTRIES = 4_096;
const MAX_ZIP_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;
const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;
const OLE2_MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);

export function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#(\d+);/g, (_, dec: string) => {
      const cp = Number.parseInt(dec, 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

export function normalizeExtractedText(raw: string): string {
  return raw
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

interface ZipReadOutcome {
  ok: true;
  entries: Map<string, Buffer>;
}

function readOoxmlZipEntries(
  buf: Buffer,
  filter: (entryName: string) => boolean,
): ZipReadOutcome | { ok: false; code: OfficeExtractErrorCode; message: string } {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(OLE2_MAGIC)) {
    return {
      ok: false,
      code: 'encrypted_document',
      message: 'Encrypted or password-protected Office document cannot be extracted.',
    };
  }
  if (buf.length < 22) {
    return { ok: false, code: 'corrupted_document', message: 'Document archive is truncated or corrupted.' };
  }
  const minStart = Math.max(0, buf.length - 22 - 0xffff);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= minStart; i -= 1) {
    if (buf.readUInt32LE(i) === EOCD_SIG) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    return { ok: false, code: 'corrupted_document', message: 'Invalid Office document: ZIP directory not found.' };
  }
  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (totalEntries > MAX_ZIP_ENTRIES || cdOffset + cdSize > buf.length) {
    return { ok: false, code: 'corrupted_document', message: 'Invalid Office document: ZIP central directory out of bounds.' };
  }

  const entries = new Map<string, Buffer>();
  let pos = cdOffset;
  let totalUncompressed = 0;

  for (let i = 0; i < totalEntries; i += 1) {
    if (pos + 46 > buf.length || buf.readUInt32LE(pos) !== CD_SIG) {
      return { ok: false, code: 'corrupted_document', message: 'Corrupted ZIP central directory entry.' };
    }
    const flags = buf.readUInt16LE(pos + 8);
    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const uncompSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localOffset = buf.readUInt32LE(pos + 42);
    const nameEnd = pos + 46 + nameLen;
    if (nameEnd > buf.length) {
      return { ok: false, code: 'corrupted_document', message: 'Corrupted ZIP entry filename.' };
    }
    const entryName = buf.subarray(pos + 46, nameEnd).toString('utf8');
    pos = nameEnd + extraLen + commentLen;

    if ((flags & 0x1) !== 0) {
      return {
        ok: false,
        code: 'encrypted_document',
        message: 'Password-protected Office archive cannot be extracted.',
      };
    }
    if (!filter(entryName)) continue;

    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== LFH_SIG) {
      return { ok: false, code: 'corrupted_document', message: `Corrupted ZIP local header for "${entryName}".` };
    }
    const lfhNameLen = buf.readUInt16LE(localOffset + 26);
    const lfhExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lfhNameLen + lfhExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > buf.length) {
      return { ok: false, code: 'corrupted_document', message: `Truncated ZIP entry "${entryName}".` };
    }
    if (uncompSize > MAX_ZIP_UNCOMPRESSED_BYTES || totalUncompressed + uncompSize > MAX_ZIP_UNCOMPRESSED_BYTES) {
      return { ok: false, code: 'file_too_large', message: 'Expanded Office document exceeds safety size limit.' };
    }

    const compressed = buf.subarray(dataStart, dataEnd);
    try {
      let decoded: Buffer;
      if (method === 0) {
        decoded = compressed;
      } else if (method === 8) {
        decoded = inflateRawSync(compressed, { maxOutputLength: MAX_ZIP_UNCOMPRESSED_BYTES });
      } else {
        return { ok: false, code: 'corrupted_document', message: `Unsupported ZIP compression method (${method}).` };
      }
      totalUncompressed += decoded.length;
      if (totalUncompressed > MAX_ZIP_UNCOMPRESSED_BYTES) {
        return { ok: false, code: 'file_too_large', message: 'Expanded Office document exceeds safety size limit.' };
      }
      entries.set(entryName, decoded);
    } catch {
      return { ok: false, code: 'corrupted_document', message: `Failed to decompress ZIP entry "${entryName}".` };
    }
  }
  return { ok: true, entries };
}

function extractDocxXmlText(xml: string): string {
  const prepared = xml
    .replace(/<w:tab\b[^>]*\/>/g, '\t')
    .replace(/<w:(?:br|cr)\b[^>]*\/>/g, '\n')
    .replace(/<\/w:tc>/g, '\t')
    .replace(/<\/w:tr>/g, '\n')
    .replace(/<\/w:p>/g, '\n');
  const parts: string[] = [];
  const tokenRe = /<w:t\b[^>]*>([\s\S]*?)<\/w:t>|(\n|\t)/g;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(prepared)) !== null) {
    if (match[1] !== undefined) parts.push(decodeXmlEntities(match[1]));
    else if (match[2] !== undefined) parts.push(match[2]);
  }
  return normalizeExtractedText(parts.join(''));
}

export function extractDocx(buf: Buffer): OfficeExtractOutcome {
  const zip = readOoxmlZipEntries(
    buf,
    (name) => name === 'word/document.xml' || /^word\/(?:header|footer)\d+\.xml$/i.test(name),
  );
  if (!zip.ok) return zip;
  const docBuf = zip.entries.get('word/document.xml');
  if (!docBuf) {
    return { ok: false, code: 'corrupted_document', message: 'Invalid .docx archive: missing word/document.xml.' };
  }
  const sections: string[] = [];
  const headers = Array.from(zip.entries.keys())
    .filter((k) => /^word\/header\d+\.xml$/i.test(k))
    .sort();
  const footers = Array.from(zip.entries.keys())
    .filter((k) => /^word\/footer\d+\.xml$/i.test(k))
    .sort();
  for (const h of headers) {
    const t = extractDocxXmlText(zip.entries.get(h)!.toString('utf8'));
    if (t) sections.push(t);
  }
  const body = extractDocxXmlText(docBuf.toString('utf8'));
  if (body) sections.push(body);
  for (const f of footers) {
    const t = extractDocxXmlText(zip.entries.get(f)!.toString('utf8'));
    if (t) sections.push(t);
  }
  const text = normalizeExtractedText(sections.join('\n\n'));
  if (!text) {
    return { ok: false, code: 'no_extractable_text', message: 'No readable text found in .docx document.' };
  }
  return { ok: true, text };
}

function xlsxText(xml: string): string {
  const parts: string[] = [];
  for (const match of xml.matchAll(/<t\b[^>]*?(?:\/>|>([\s\S]*?)<\/t>)/g)) {
    if (match[1]) parts.push(decodeXmlEntities(match[1]));
  }
  return parts.join('');
}

function parseSharedStrings(xml: string): string[] {
  const strings: string[] = [];
  const siRe = /<si\b[^>]*?(?:\/>|>([\s\S]*?)<\/si>)/g;
  let siMatch: RegExpExecArray | null;
  while ((siMatch = siRe.exec(xml)) !== null) {
    strings.push(xlsxText(siMatch[1] ?? ''));
  }
  return strings;
}

function workbookSheets(entries: ReadonlyMap<string, Buffer>): Array<{ path: string; name: string }> {
  const workbook = entries.get('xl/workbook.xml')?.toString('utf8') ?? '';
  const sheets = Array.from(workbook.matchAll(/<sheet\b[^>]*>/g), ([tag]) => ({
    name: decodeXmlEntities(/\bname\s*=\s*(["'])(.*?)\1/.exec(tag)?.[2] ?? ''),
    id: /\br:id\s*=\s*["']([^"']+)["']/.exec(tag)?.[1],
  }));
  if (!sheets.some(sheet => sheet.id)) {
    return Array.from(entries.keys()).filter(path => /^xl\/worksheets\/sheet\d+\.xml$/i.test(path))
      .sort((a, b) => numericSuffix(a) - numericSuffix(b))
      .map((path, index) => ({ path, name: sheets[index]?.name ?? '' }));
  }

  const relationships = entries.get('xl/_rels/workbook.xml.rels')?.toString('utf8') ?? '';
  const paths = new Map<string, string>();
  for (const [tag] of relationships.matchAll(/<Relationship\b[^>]*>/g)) {
    const id = /\bId\s*=\s*["']([^"']+)["']/.exec(tag)?.[1];
    const target = /\bTarget\s*=\s*["']([^"']+)["']/.exec(tag)?.[1];
    if (!id || !target || /\bTargetMode\s*=\s*["']External["']/.test(tag)) continue;
    const path = target.startsWith('/') ? target.slice(1) : 'xl/' + target.replace(/^\.\//, '');
    if (/^xl\/worksheets\//.test(path) && entries.has(path)) paths.set(id, path);
  }
  // Workbook order can differ from both sheet IDs and ZIP filenames.
  return sheets.flatMap(({ name, id }) => {
    const path = id && paths.get(id);
    return path ? [{ name, path }] : [];
  });
}

function xlsxColumn(attrs: string): number {
  const letters = /\br\s*=\s*["']([A-Z]{1,3})[1-9]\d*["']/i.exec(attrs)?.[1];
  if (!letters) return 0;
  let column = 0;
  for (const letter of letters.toUpperCase()) column = column * 26 + letter.charCodeAt(0) - 64;
  return column <= 16_384 ? column : 0; // XFD is the last XLSX column.
}

function* extractSheetRows(xml: string, sharedStrings: readonly string[]): Generator<string> {
  const rowRe = /<row\b[^>]*?(?:\/>|>([\s\S]*?)<\/row>)/g;
  let rowMatch: RegExpExecArray | null;
  while ((rowMatch = rowRe.exec(xml)) !== null) {
    const rowXml = rowMatch[1] ?? '';
    let line = '';
    let column = 0;
    let lastValueColumn = 1;
    const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
    let cellMatch: RegExpExecArray | null;
    while ((cellMatch = cellRe.exec(rowXml)) !== null) {
      const attrs = cellMatch[1] ?? '';
      column = Math.max(column + 1, xlsxColumn(attrs));
      const body = cellMatch[2] ?? '';
      const typeMatch = /\bt\s*=\s*["']([^"']+)["']/.exec(attrs);
      const cellType = typeMatch?.[1] ?? '';
      let value = '';
      if (cellType === 'inlineStr') {
        value = xlsxText(body);
      } else {
        const vMatch = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(body);
        const rawV = vMatch ? decodeXmlEntities(vMatch[1] ?? '') : '';
        if (cellType === 's') {
          const idx = Number.parseInt(rawV, 10);
          value = Number.isInteger(idx) && idx >= 0 && idx < sharedStrings.length ? sharedStrings[idx]! : '';
        } else if (cellType === 'b') {
          value = rawV === '1' ? 'TRUE' : rawV === '0' ? 'FALSE' : rawV;
        } else {
          value = rawV;
        }
      }
      value = value.replace(/[\r\n\t]+/g, ' ').trim();
      if (!value) continue;
      // Emit gaps only before a value, never for trailing styled blanks.
      line += '\t'.repeat(column - lastValueColumn) + value;
      lastValueColumn = column;
    }
    if (line) yield line;
  }
}

function numericSuffix(path: string): number {
  const m = /(\d+)\.xml$/i.exec(path);
  return m ? Number.parseInt(m[1]!, 10) : Number.MAX_SAFE_INTEGER;
}

export function extractXlsx(buf: Buffer): OfficeExtractOutcome {
  const zip = readOoxmlZipEntries(
    buf,
    (name) =>
      name === 'xl/sharedStrings.xml' ||
      name === 'xl/workbook.xml' ||
      name === 'xl/_rels/workbook.xml.rels' ||
      /^xl\/worksheets\/[^/]+\.xml$/i.test(name),
  );
  if (!zip.ok) return zip;
  const sheets = workbookSheets(zip.entries);
  const sheetPaths = sheets.map(sheet => sheet.path);
  if (sheetPaths.length === 0) {
    return { ok: false, code: 'corrupted_document', message: 'Invalid .xlsx archive: no worksheets found.' };
  }
  const sharedBuf = zip.entries.get('xl/sharedStrings.xml');
  const sharedStrings = sharedBuf ? parseSharedStrings(sharedBuf.toString('utf8')) : [];
  const sheetNames = sheets.map(sheet => sheet.name);

  const blocks: string[] = [];
  let textBytes = 0;
  for (let i = 0; i < sheetPaths.length; i += 1) {
    const path = sheetPaths[i]!;
    const rows: string[] = [];
    for (const row of extractSheetRows(zip.entries.get(path)!.toString('utf8'), sharedStrings)) {
      // Sparse coordinates can expand a short XML row into thousands of tabs.
      textBytes += Buffer.byteLength(row) + 1;
      if (textBytes > MAX_ZIP_UNCOMPRESSED_BYTES) {
        return { ok: false, code: 'file_too_large', message: 'Expanded worksheet text exceeds safety size limit.' };
      }
      rows.push(row);
    }
    if (rows.length === 0) continue;
    const label = sheetNames[i] || `Sheet${i + 1}`;
    blocks.push(`--- Sheet: ${label} ---\n${rows.join('\n')}`);
  }
  const text = blocks.join('\n\n');
  if (!text) {
    return { ok: false, code: 'no_extractable_text', message: 'No readable cell values found in .xlsx workbook.' };
  }
  return { ok: true, text };
}

export function extractPptx(buf: Buffer): OfficeExtractOutcome {
  const zip = readOoxmlZipEntries(buf, (name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name));
  if (!zip.ok) return zip;
  const slidePaths = Array.from(zip.entries.keys()).sort((a, b) => numericSuffix(a) - numericSuffix(b));
  if (slidePaths.length === 0) {
    return { ok: false, code: 'corrupted_document', message: 'Invalid .pptx archive: no slides found.' };
  }
  const blocks: string[] = [];
  for (const path of slidePaths) {
    const slideNum = numericSuffix(path);
    const xml = zip.entries.get(path)!.toString('utf8');
    const paras: string[] = [];
    const pRe = /<a:p\b[^>]*>([\s\S]*?)<\/a:p>/g;
    let pm: RegExpExecArray | null;
    while ((pm = pRe.exec(xml)) !== null) {
      const inner = pm[1] ?? '';
      const runs: string[] = [];
      const tRe = /<a:t\b[^>]*>([\s\S]*?)<\/a:t>/g;
      let tm: RegExpExecArray | null;
      while ((tm = tRe.exec(inner)) !== null) runs.push(decodeXmlEntities(tm[1] ?? ''));
      const line = runs.join('').trim();
      if (line) paras.push(line);
    }
    if (paras.length > 0) {
      blocks.push(`--- Slide ${slideNum} ---\n${paras.join('\n')}`);
    }
  }
  const text = normalizeExtractedText(blocks.join('\n\n'));
  if (!text) {
    return { ok: false, code: 'no_extractable_text', message: 'No readable slide text found in .pptx presentation.' };
  }
  return { ok: true, text };
}
