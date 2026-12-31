/**
 * Server document extraction, HTTP API validation, and workspace document reading tests.
 * Author: Tanner
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync, deflateSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MAX_EXTRACT_DOCUMENT_BYTES } from '@osmat/protocol';
import { clearDocumentExtractCache, extractDocumentText } from '../src/document-extractor.js';
import { createOsmatServer, createServerHostToolHandlers, type OsmatServerHandle } from '../src/index.js';
import { NodeWorkspaceOperations } from '../src/workspace-ops.js';

/** Minimal valid ZIP builder (store or deflate) for programmatic .docx/.xlsx/.pptx fixtures. */
function buildZip(entries: Array<{ name: string; content: string | Buffer; compress?: boolean; encrypted?: boolean }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const raw = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content, 'utf8');
    const method = entry.compress ? 8 : 0;
    const data = entry.compress ? deflateRawSync(raw) : raw;
    const flags = entry.encrypted ? 0x1 : 0x0;

    const lfh = Buffer.alloc(30 + nameBuf.length);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(flags, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(data.length, 18);
    lfh.writeUInt32LE(raw.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(lfh, 30);

    localParts.push(lfh, data);

    const cdh = Buffer.alloc(46 + nameBuf.length);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(flags, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt32LE(data.length, 20);
    cdh.writeUInt32LE(raw.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt32LE(offset, 42);
    nameBuf.copy(cdh, 46);
    centralParts.push(cdh);

    offset += lfh.length + data.length;
  }

  const cdBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

function buildSimplePdf(streams: Array<{ body: string; flate?: boolean }>, extraDict = ''): Buffer {
  const parts: Buffer[] = [Buffer.from('%PDF-1.4\n', 'latin1')];
  streams.forEach((s, i) => {
    const raw = Buffer.from(s.body, 'latin1');
    const data = s.flate ? deflateSync(raw) : raw;
    const filter = s.flate ? '/Filter /FlateDecode ' : '';
    parts.push(Buffer.from(`${i + 1} 0 obj\n<< ${filter}/Length ${data.length} ${extraDict}>>\nstream\n`, 'latin1'));
    parts.push(data);
    parts.push(Buffer.from('\nendstream\nendobj\n', 'latin1'));
  });
  parts.push(Buffer.from('%%EOF\n', 'latin1'));
  return Buffer.concat(parts);
}

function buildDocxFixture(paragraphs: string[]): Buffer {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
    <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:body>${paragraphs.map((p) => `<w:p><w:r><w:t>${p}</w:t></w:r></w:p>`).join('')}</w:body>
    </w:document>`;
  return buildZip([{ name: 'word/document.xml', content: xml, compress: true }]);
}

function buildXlsxFixture(): Buffer {
  const workbook = `<?xml version="1.0"?><workbook><sheets><sheet name="Summary" sheetId="1"/></sheets></workbook>`;
  const shared = `<?xml version="1.0"?><sst><si><t>Metric</t></si><si><t>Value</t></si><si><t>ARR</t></si></sst>`;
  const sheet1 = `<?xml version="1.0"?><worksheet><sheetData>
    <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>
    <row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>1250000</v></c></row>
  </sheetData></worksheet>`;
  return buildZip([
    { name: 'xl/workbook.xml', content: workbook, compress: true },
    { name: 'xl/sharedStrings.xml', content: shared, compress: true },
    { name: 'xl/worksheets/sheet1.xml', content: sheet1, compress: true },
  ]);
}

function buildPptxFixture(): Buffer {
  const slide1 = `<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:p><a:t>Q4 Roadmap</a:t></a:p></p:sld>`;
  const slide2 = `<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:p><a:t>Ship native PDF support</a:t></a:p></p:sld>`;
  return buildZip([
    { name: 'ppt/slides/slide2.xml', content: slide2, compress: true },
    { name: 'ppt/slides/slide1.xml', content: slide1, compress: true },
  ]);
}

describe('@osmat/server document extraction, HTTP API validation & workspace reader', () => {
  const activeServers: OsmatServerHandle[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    clearDocumentExtractCache();
    while (activeServers.length > 0) await activeServers.pop()!.shutdown();
    while (tempDirs.length > 0) await rm(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });

  it('keeps reordered XLSX sheets paired with their actual values via workbook relationships', () => {
    const sheet = (value: number) =>
      `<worksheet><sheetData><row><c r="A1"><v>${value}</v></c></row></sheetData></worksheet>`;
    const buffer = buildZip([
      { name: 'xl/workbook.xml', content: `<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>
        <sheet name="Revenue" sheetId="2" r:id="rev"/>
        <sheet r:id="cost" name="Cost" sheetId="1"/>
      </sheets></workbook>` },
      { name: 'xl/_rels/workbook.xml.rels', content: `<Relationships>
        <Relationship Id="cost" Target="worksheets/sheet1.xml"/>
        <Relationship Target="/xl/worksheets/sheet2.xml" Id="rev"/>
      </Relationships>` },
      { name: 'xl/worksheets/sheet1.xml', content: sheet(100) },
      { name: 'xl/worksheets/sheet2.xml', content: sheet(900) },
    ]);
    expect(extractDocumentText({ buffer, name: 'budget.xlsx' })).toMatchObject({
      ok: true, text: '--- Sheet: Revenue ---\n900\n\n--- Sheet: Cost ---\n100',
    });
  });

  it('extracts text from .pdf (uncompressed, FlateDecode, ToUnicode CMap), .docx, .xlsx, .pptx with SHA-256 cache', () => {
    const flatePdf = buildSimplePdf([{ body: 'BT /F1 12 Tf (Hello Flate PDF & Co.) Tj ET', flate: true }]);
    const first = extractDocumentText({ buffer: flatePdf, name: 'report.pdf' });
    expect(first.ok).toBe(true);
    if (first.ok) {
      expect(first.format).toBe('pdf');
      expect(first.text).toContain('Hello Flate PDF & Co.');
      expect(first.cached).toBe(false);
    }
    const second = extractDocumentText({ buffer: flatePdf, name: 'report.pdf' });
    expect(second.ok).toBe(true);
    if (second.ok) {
      expect(second.cached).toBe(true);
      expect(second.text).toContain('Hello Flate PDF & Co.');
    }

    // ToUnicode CMap PDF
    const cmapPdf = buildSimplePdf([
      { body: 'beginbfchar\n<0001> <4F60>\n<0002> <597D>\nendbfchar', flate: true },
      { body: 'BT /F1 12 Tf <00010002> Tj ET', flate: false },
    ]);
    const cmapRes = extractDocumentText({ buffer: cmapPdf, name: 'cn.pdf' });
    expect(cmapRes.ok).toBe(true);
    if (cmapRes.ok) expect(cmapRes.text).toContain('你好');

    // .docx
    const docx = extractDocumentText({ buffer: buildDocxFixture(['Alpha &amp; Beta', 'Second paragraph']), name: 'spec.docx' });
    expect(docx.ok).toBe(true);
    if (docx.ok) {
      expect(docx.format).toBe('docx');
      expect(docx.text).toContain('Alpha & Beta');
      expect(docx.text).toContain('Second paragraph');
    }

    // .xlsx
    const xlsx = extractDocumentText({ buffer: buildXlsxFixture(), name: 'metrics.xlsx' });
    expect(xlsx.ok).toBe(true);
    if (xlsx.ok) {
      expect(xlsx.format).toBe('xlsx');
      expect(xlsx.text).toContain('--- Sheet: Summary ---');
      expect(xlsx.text).toContain('ARR\t1250000');
    }

    // .pptx (verifies slide ordering slide1 before slide2)
    const pptx = extractDocumentText({ buffer: buildPptxFixture(), name: 'deck.pptx' });
    expect(pptx.ok).toBe(true);
    if (pptx.ok) {
      expect(pptx.format).toBe('pptx');
      expect(pptx.text.indexOf('Q4 Roadmap')).toBeLessThan(pptx.text.indexOf('Ship native PDF support'));
    }

    // Truncation
    const truncated = extractDocumentText({
      buffer: buildDocxFixture(['A'.repeat(400)]),
      name: 'long.docx',
      maxChars: 256,
    });
    expect(truncated.ok).toBe(true);
    if (truncated.ok) {
      expect(truncated.truncated).toBe(true);
      expect(truncated.totalChars).toBe(400);
      expect(truncated.text.length).toBe(256);
    }
  });

  it('keeps XLSX values under their headers across omitted and self-closing cells', () => {
    const buffer = buildZip([
      { name: 'xl/sharedStrings.xml', content: '<sst><si><t>TBD</t></si></sst>' },
      { name: 'xl/worksheets/sheet1.xml', content: `<worksheet><sheetData>
        <row><c t="inlineStr"><is><t>SKU</t></is></c><c t="inlineStr"><is><t>Cost</t></is></c><c t="inlineStr"><is><t>Price</t></is></c></row>
        <row><c r="A2" t="inlineStr"><is><t>A</t></is></c><c r="C2"><v>99</v></c></row>
        <row><c r="A3" t="inlineStr"><is><t>B</t></is></c><c r="B3" s="1"/><c r="C3" t="s"><v>0</v></c></row>
        <row><c r="C4"><v>45</v></c></row>
      </sheetData></worksheet>` },
    ]);
    expect(extractDocumentText({ buffer, name: 'sales.xlsx' })).toMatchObject({
      ok: true,
      text: '--- Sheet: Sheet1 ---\nSKU\tCost\tPrice\nA\t\t99\nB\t\tTBD\n\t\t45',
    });
  });

  it('preserves empty shared-string positions and quoted cell types in sparse XLSX rows', () => {
    const buffer = buildZip([
      { name: 'xl/sharedStrings.xml', content: '<sst><si/><si><t>Stock</t></si></sst>' },
      { name: 'xl/worksheets/sheet1.xml', content: `<worksheet><sheetData>
        <row><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c></row>
        <row><c r='B2' t='s'><v>1</v></c><c r='D2' t='inlineStr'><is><r><t/></r><r><t>Shipped</t></r></is></c></row>
      </sheetData></worksheet>` },
    ]);
    expect(extractDocumentText({ buffer, name: 'stock.xlsx' })).toMatchObject({
      ok: true, text: '--- Sheet: Sheet1 ---\n\t\tStock\n\tStock\t\tShipped',
    });
  });

  it('handles multi-letter XLSX columns and counts blank cells even without references', () => {
    const buffer = buildZip([{ name: 'xl/worksheets/sheet1.xml', content: `<worksheet><sheetData>
      <row><c r="AA1"><v>27</v></c><c/><c t="b"><v>0</v></c><c r="XFD1" s="1"/></row>
      <row r="2"/>
      <row><c/><c t="inlineStr"><is><t>next</t></is></c></row>
    </sheetData></worksheet>` }]);
    expect(extractDocumentText({ buffer, name: 'columns.xlsx' })).toMatchObject({
      ok: true,
      text: '--- Sheet: Sheet1 ---\n' + '\t'.repeat(26) + '27\t\tFALSE\n\tnext',
    });
  });

  it('honestly rejects empty, oversized, legacy binary Office, encrypted, corrupted, and scanned PDFs', () => {
    expect(extractDocumentText({ buffer: Buffer.alloc(0), name: 'empty.pdf' })).toMatchObject({ ok: false, code: 'empty_file' });
    expect(extractDocumentText({ buffer: Buffer.alloc(MAX_EXTRACT_DOCUMENT_BYTES + 1), name: 'huge.pdf' })).toMatchObject({ ok: false, code: 'file_too_large' });
    expect(extractDocumentText({ buffer: Buffer.from('legacy'), name: 'old.doc' })).toMatchObject({ ok: false, code: 'unsupported_format' });
    expect(extractDocumentText({ buffer: Buffer.from('legacy'), name: 'old.xls' })).toMatchObject({ ok: false, code: 'unsupported_format' });
    expect(extractDocumentText({ buffer: Buffer.from('not-a-pdf'), name: 'broken.pdf' })).toMatchObject({ ok: false, code: 'corrupted_document' });

    const encryptedPdf = buildSimplePdf([{ body: 'BT (Secret) Tj ET' }], '/Encrypt 9 0 R');
    expect(extractDocumentText({ buffer: encryptedPdf, name: 'locked.pdf' })).toMatchObject({ ok: false, code: 'encrypted_document' });

    const ole2EncryptedDocx = Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(32)]);
    expect(extractDocumentText({ buffer: ole2EncryptedDocx, name: 'locked.docx' })).toMatchObject({ ok: false, code: 'encrypted_document' });

    const scannedPdf = buildSimplePdf([{ body: 'q 100 0 0 100 0 0 cm /Im0 Do Q' }]);
    expect(extractDocumentText({ buffer: scannedPdf, name: 'scan.pdf' })).toMatchObject({ ok: false, code: 'no_extractable_text' });
  });

  it('serves POST /v1/documents/extract (200/400) and rejects invalid documents on POST /v1/runs/stream', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'osmat-doc-http-'));
    tempDirs.push(dir);
    const server = createOsmatServer({ port: 0, workspaceRoot: dir, dataDir: join(dir, '.osmat-data') });
    activeServers.push(server);
    const { url } = await server.start(0);

    const docxB64 = buildDocxFixture(['Server extraction works']).toString('base64');
    const okRes = await fetch(`${url}/v1/documents/extract`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'memo.docx', dataBase64: docxB64 }),
    });
    expect(okRes.status).toBe(200);
    const okJson = (await okRes.json()) as { ok: boolean; format: string; text: string };
    expect(okJson.ok).toBe(true);
    expect(okJson.format).toBe('docx');
    expect(okJson.text).toContain('Server extraction works');

    const badRes = await fetch(`${url}/v1/documents/extract`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'legacy.doc', dataBase64: Buffer.from('abc').toString('base64') }),
    });
    expect(badRes.status).toBe(400);
    const badJson = (await badRes.json()) as { error: string };
    expect(badJson.error).toBe('unsupported_format');

    const streamBad = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        prompt: 'Inspect',
        documents: [{ mediaType: 'application/pdf', dataBase64: Buffer.from('NOT_A_PDF').toString('base64'), name: 'bad.pdf' }],
      }),
    });
    expect(streamBad.status).toBe(400);
    const streamJson = (await streamBad.json()) as { error: string };
    expect(streamJson.error).toBe('invalid_documents');
  });

  it('reads workspace .pdf and .docx files on demand via NodeWorkspaceOperations.readFile while skipping them in grepSearch', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'osmat-doc-ws-'));
    tempDirs.push(dir);
    await writeFile(join(dir, 'design.docx'), buildDocxFixture(['Architecture overview', 'Second line']));
    await writeFile(join(dir, 'notes.pdf'), buildSimplePdf([{ body: 'BT (Workspace PDF content) Tj ET' }]));
    await writeFile(join(dir, 'readme.txt'), 'Plain text Architecture overview\n');

    const ws = new NodeWorkspaceOperations(dir);
    const readDocx = await ws.readFile({ path: 'design.docx' });
    expect(readDocx.ok).toBe(true);
    expect(readDocx.content).toContain('[Extracted DOCX document:');
    expect(readDocx.content).toContain('Architecture overview');

    const readPdf = await ws.readFile({ path: 'notes.pdf' });
    expect(readPdf.ok).toBe(true);
    expect(readPdf.content).toContain('[Extracted PDF document:');
    expect(readPdf.content).toContain('Workspace PDF content');

    const handlers = createServerHostToolHandlers({ workspaceRoot: dir, workspace: ws });
    const grep = await handlers.grepSearch!({ query: 'Architecture overview', subPath: '.' });
    expect(grep.matches.map((m) => m.path)).toEqual(['readme.txt']);
  });

  it('decodes UTF-16BE surrogate pairs, ligatures, BMP ranges, array-form beginbfrange, and skips malformed targets without throwing', async () => {
    const bfrangeCmap = [
      'beginbfrange',
      '<0001> <0002> <D83DDE00>',
      '<0003> <0004> <D83DDFFF>',
      '<0005> <0005> <00660069>',
      '<0006> <0008> <0041>',
      '<0009> <000B> [<0066006C> <D83DDE80> <4F60>]',
      '<000C> <000C> <>',
      '<000D> <000D> <004>',
      '<000E> <000E> <D83D>',
      '<000F> <000F> <DC00>',
      '<0010> <0010> <110000>',
      '<0011> <0012> <D7FF>',
      '<0013> <0014> <DBFFDFFF>',
      '<0015> <0016> [<004> <005A>]',
      'endbfrange',
    ].join('\n');

    const bfrangePdf = buildSimplePdf([
      { body: bfrangeCmap, flate: true },
      { body: 'BT /F1 12 Tf <000100020003000400050006000700080009000A000B000C000D000E000F0010001100120013001400150016> Tj ET' },
    ]);

    const expected = `${String.fromCodePoint(0x1f600, 0x1f601, 0x1f7ff, 0x1f800)}fiABCfl${String.fromCodePoint(0x1f680)}你\uD7FF${String.fromCodePoint(0x10ffff)}Z`;

    // 1. Direct extractDocumentText
    const direct = extractDocumentText({ buffer: bfrangePdf, name: 'bfrange.pdf' });
    expect(direct.ok).toBe(true);
    if (direct.ok) {
      expect(direct.text).toBe(expected);
    }

    // 2. HTTP POST /v1/documents/extract
    const dir = await mkdtemp(join(tmpdir(), 'osmat-doc-bfrange-'));
    tempDirs.push(dir);
    const server = createOsmatServer({ port: 0, workspaceRoot: dir, dataDir: join(dir, '.osmat-data') });
    activeServers.push(server);
    const { url } = await server.start(0);

    const httpRes = await fetch(`${url}/v1/documents/extract`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'bfrange.pdf', dataBase64: bfrangePdf.toString('base64') }),
    });
    expect(httpRes.status).toBe(200);
    const httpJson = (await httpRes.json()) as { ok: boolean; text: string };
    expect(httpJson.ok).toBe(true);
    expect(httpJson.text).toBe(expected);

    // 3. Workspace NodeWorkspaceOperations.readFile
    await writeFile(join(dir, 'bfrange.pdf'), bfrangePdf);
    const ws = new NodeWorkspaceOperations(dir);
    const wsRead = await ws.readFile({ path: 'bfrange.pdf' });
    expect(wsRead.ok).toBe(true);
    expect(wsRead.content).toContain('[Extracted PDF document: bfrange.pdf');
    expect(wsRead.content).toContain(expected);
  });

  it('enforces the inclusive 512-entry beginbfrange cap (allows 512, skips 513 and unsafe integer bounds)', async () => {
    const array512 = Array.from({ length: 512 }, (_, idx) => (idx === 511 ? '<0051>' : '<0050>')).join(' ');
    const boundaryCmap = [
      'beginbfrange',
      '<0100> <02FF> <4E00>',
      '<0300> <0500> <5000>',
      `<0600> <07FF> [${array512}]`,
      '<0800> <0A00> [<0052> <0053>]',
      '<1000000000000000> <1000000000000001> <0058>',
      'endbfrange',
    ].join('\n');

    const boundaryPdf = buildSimplePdf([
      { body: boundaryCmap, flate: true },
      { body: 'BT /F1 12 Tf <010002FF03000500060007FF08000801> Tj ET' },
    ]);

    const expected = '\u4E00\u4FFFPQ';

    // 1. Direct extractDocumentText
    const direct = extractDocumentText({ buffer: boundaryPdf, name: 'bfrange-boundary.pdf' });
    expect(direct.ok).toBe(true);
    if (direct.ok) {
      expect(direct.text).toBe(expected);
    }

    // 2. HTTP POST /v1/documents/extract
    const dir = await mkdtemp(join(tmpdir(), 'osmat-doc-bfrange-cap-'));
    tempDirs.push(dir);
    const server = createOsmatServer({ port: 0, workspaceRoot: dir, dataDir: join(dir, '.osmat-data') });
    activeServers.push(server);
    const { url } = await server.start(0);

    const httpRes = await fetch(`${url}/v1/documents/extract`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'bfrange-boundary.pdf', dataBase64: boundaryPdf.toString('base64') }),
    });
    expect(httpRes.status).toBe(200);
    const httpJson = (await httpRes.json()) as { ok: boolean; text: string };
    expect(httpJson.ok).toBe(true);
    expect(httpJson.text).toBe(expected);

    // 3. Workspace NodeWorkspaceOperations.readFile
    await writeFile(join(dir, 'bfrange-boundary.pdf'), boundaryPdf);
    const ws = new NodeWorkspaceOperations(dir);
    const wsRead = await ws.readFile({ path: 'bfrange-boundary.pdf' });
    expect(wsRead.ok).toBe(true);
    expect(wsRead.content).toContain('[Extracted PDF document: bfrange-boundary.pdf');
    expect(wsRead.content).toContain(expected);
  });

  it('preserves attached documents and resolved harnessMode in /v1/runs/stream pre-stream error fallback', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'osmat-doc-fallback-'));
    tempDirs.push(dir);
    const server = createOsmatServer({
      port: 0,
      workspaceDir: dir,
      dataDir: join(dir, '.osmat-data'),
      skipAdbProbe: true,
      autoStartRunner: false,
    });
    activeServers.push(server);
    const { url } = await server.start(0, '127.0.0.1');

    const pdfB64 = buildSimplePdf([{ body: 'BT /F1 12 Tf (Fallback PDF body) Tj ET' }]).toString('base64');
    const spy = vi.spyOn(server.collab, 'prepareRunWorkspace').mockImplementation(() => {
      throw new Error('simulated pre-stream startup failure');
    });

    try {
      const runOmo = await fetch(`${url}/v1/runs/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: 'Analyze attached PDF',
          harnessMode: 'omo-guarded',
          modelId: 'gpt-4o',
          documents: [{ mediaType: 'application/pdf', dataBase64: pdfB64, name: 'spec.pdf', extractedText: 'Fallback PDF body' }],
        }),
      });
      expect(runOmo.status).toBe(200);
      const omoSessionId = runOmo.headers.get('x-osmat-session-id');
      expect(omoSessionId).toBeTruthy();
      const omoSse = await runOmo.text();
      expect(omoSse).toContain('simulated pre-stream startup failure');

      const omoSessionRes = await fetch(`${url}/v1/sessions/${encodeURIComponent(omoSessionId!)}`);
      expect(omoSessionRes.status).toBe(200);
      const { session: omoSession } = (await omoSessionRes.json()) as {
        session: {
          entries: Array<{ kind: string; harnessMode: string; documents?: Array<{ name?: string; dataBase64: string; extractedText?: string }> }>;
        };
      };
      expect(omoSession.entries).toHaveLength(1);
      expect(omoSession.entries[0]!.kind).toBe('user');
      expect(omoSession.entries[0]!.harnessMode).toBe('omo-guarded');
      expect(omoSession.entries[0]!.documents).toHaveLength(1);
      expect(omoSession.entries[0]!.documents![0]).toMatchObject({
        name: 'spec.pdf',
        dataBase64: pdfB64,
        extractedText: 'Fallback PDF body',
      });

      const runAuto = await fetch(`${url}/v1/runs/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: 'Auto mode pre-stream failure',
          harnessMode: 'auto',
          modelId: 'gpt-4o',
          documents: [{ mediaType: 'application/pdf', dataBase64: pdfB64, name: 'auto.pdf' }],
        }),
      });
      expect(runAuto.status).toBe(200);
      const autoSessionId = runAuto.headers.get('x-osmat-session-id');
      expect(autoSessionId).toBeTruthy();
      await runAuto.text();

      const autoSessionRes = await fetch(`${url}/v1/sessions/${encodeURIComponent(autoSessionId!)}`);
      expect(autoSessionRes.status).toBe(200);
      const { session: autoSession } = (await autoSessionRes.json()) as {
        session: {
          entries: Array<{ kind: string; harnessMode: string; documents?: Array<{ name?: string; dataBase64: string }> }>;
        };
      };
      expect(autoSession.entries).toHaveLength(1);
      expect(autoSession.entries[0]!.harnessMode).toBe('pi-sovereign');
      expect(autoSession.entries[0]!.documents).toHaveLength(1);
      expect(autoSession.entries[0]!.documents![0]).toMatchObject({
        name: 'auto.pdf',
        dataBase64: pdfB64,
      });
    } finally {
      spy.mockRestore();
    }
  });
});
