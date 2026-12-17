import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { SapNoteMcpServer } from '../dist/mcp-server.js';
import { extractAttachmentText } from '../dist/attachment-text.js';

/** Minimal valid PDF with one line of Helvetica text per page (correct xref offsets). */
function syntheticPdf(pageTexts) {
  const objects = [];
  const pageIds = pageTexts.map((_, i) => 4 + i * 2);
  objects[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  objects[2] = `<< /Type /Pages /Kids [${pageIds.map(id => `${id} 0 R`).join(' ')}] /Count ${pageTexts.length} >>`;
  objects[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';
  pageTexts.forEach((line, i) => {
    const stream = `BT /F1 12 Tf 72 720 Td (${line}) Tj ET`;
    objects[pageIds[i]] = '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] ' +
      `/Resources << /Font << /F1 3 0 R >> >> /Contents ${pageIds[i] + 1} 0 R >>`;
    objects[pageIds[i] + 1] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
  });
  let pdf = '%PDF-1.4\n';
  const offsets = [];
  for (let id = 1; id < objects.length; id++) {
    offsets[id] = pdf.length;
    pdf += `${id} 0 obj\n${objects[id]}\nendobj\n`;
  }
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
  for (let id = 1; id < objects.length; id++) pdf += `${String(offsets[id]).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}

async function fixture(t, { body, contentType, suggestedFilename = 'cookbook.pdf' }) {
  const dir = await mkdtemp(join(tmpdir(), 'sap-attachment-text-'));
  const server = new SapNoteMcpServer();
  server.withAuthRetry = fn => fn('synthetic');
  server.sapNotesClient.fetchAttachment = async () => ({ body, contentType, bytes: body.length, suggestedFilename });
  const client = new Client({ name: 'attachment-text-test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(a), server.mcpServer.connect(b)]);
  t.after(async () => { await client.close(); await server.mcpServer.close(); await rm(dir, { recursive: true, force: true }); });
  return args => client.callTool({ name: 'fetch_attachment',
    arguments: { url: 'https://documents.support.sap.com/attachment.htm', outputDir: dir, ...args } });
}

test('extractText returns PDF text page by page and still saves the file', async t => {
  const body = syntheticPdf(['Step one: run report RSFOO', 'Step two: check table TFOO']);
  const call = await fixture(t, { body, contentType: 'application/pdf' });
  const result = await call({ extractText: true });
  assert.ok(!result.isError, result.content?.[0]?.text);
  const out = result.structuredContent;
  assert.equal(out.pages, 2);
  assert.equal(out.textTruncated, false);
  assert.match(out.text, /--- Page 1 ---\nStep one: run report RSFOO/);
  assert.match(out.text, /--- Page 2 ---\nStep two: check table TFOO/);
  assert.match(result.content[0].text, /pages {7}: 2/);
  assert.match(result.content[0].text, /Step two: check table TFOO/);
  assert.deepEqual(await readFile(out.path), body);
});

test('without extractText the result is unchanged (no text fields)', async t => {
  const call = await fixture(t, { body: syntheticPdf(['Hidden']), contentType: 'application/pdf' });
  const out = (await call({})).structuredContent;
  for (const key of ['text', 'pages', 'textTruncated', 'textError']) assert.equal(key in out, false, key);
});

test('maxChars cuts the text and flags it', async t => {
  const long = 'A'.repeat(1500);
  const call = await fixture(t, { body: Buffer.from(long), contentType: 'text/plain; charset=utf-8', suggestedFilename: 'readme.txt' });
  const result = await call({ extractText: true, maxChars: 1000 });
  assert.equal(result.structuredContent.text.length, 1000);
  assert.equal(result.structuredContent.textTruncated, true);
  assert.match(result.content[0].text, /truncated at 1[,.]?000 characters/);
});

test('maxChars below the minimum is rejected', async t => {
  const call = await fixture(t, { body: Buffer.from('x'), contentType: 'text/plain' });
  const result = await call({ extractText: true, maxChars: 10 });
  assert.equal(result.isError, true);
});

test('a truncated PDF still reports the full page count', async () => {
  const body = syntheticPdf(Array(30).fill('A'.repeat(40)));
  const result = await extractAttachmentText(body, 'application/pdf', 1000);
  assert.equal(result.pages, 30);
  assert.equal(result.truncated, true);
  assert.equal(result.text.length, 1000);
  assert.doesNotMatch(result.text, /Page 30/);
});

test('UTF-8 truncation preserves complete characters and distinguishes exact fits', async () => {
  const prefix = '界'.repeat(999);
  const exact = await extractAttachmentText(Buffer.from(prefix + '界'), 'text/plain', 1000);
  assert.equal(exact.truncated, false);
  assert.equal(exact.text, prefix + '界');
  const cut = await extractAttachmentText(Buffer.from(prefix + '🙂more'), 'text/plain', 1000);
  assert.equal(cut.truncated, true);
  assert.equal(cut.text, prefix);
});

test('a PDF sent as application/octet-stream is recognized by its magic bytes', async () => {
  const result = await extractAttachmentText(syntheticPdf(['Octet PDF']), 'application/octet-stream');
  assert.equal(result.pages, 1);
  assert.match(result.text, /Octet PDF/);
});

test('JSON and XML are returned as UTF-8 text, images are not', async () => {
  assert.equal((await extractAttachmentText(Buffer.from('{"ä":1}'), 'application/json')).text, '{"ä":1}');
  assert.equal((await extractAttachmentText(Buffer.from('<a/>'), 'application/vnd.sap+xml')).text, '<a/>');
  assert.equal(await extractAttachmentText(Buffer.from([0x89, 0x50, 0x4e, 0x47]), 'image/png'), undefined);
});

test('unsupported or unreadable files are saved and explained, not failed', async t => {
  const png = await fixture(t, { body: Buffer.from([0x89, 0x50, 0x4e, 0x47]), contentType: 'image/png', suggestedFilename: 'shot.png' });
  let result = await png({ extractText: true });
  assert.ok(!result.isError);
  assert.match(result.structuredContent.textError, /not supported for image\/png/);
  assert.equal('text' in result.structuredContent, false);

  const broken = await fixture(t, { body: Buffer.from('%PDF-1.4 garbage'), contentType: 'application/pdf', suggestedFilename: 'broken.pdf' });
  result = await broken({ extractText: true });
  assert.ok(!result.isError, result.content?.[0]?.text);
  assert.match(result.structuredContent.textError, /^Text extraction failed/);
  assert.deepEqual(await readFile(result.structuredContent.path), Buffer.from('%PDF-1.4 garbage'));
});
