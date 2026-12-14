import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SapNotesApiClient } from '../dist/sap-notes-api.js';

const note = {
  id: '2744792', component: 'BC', title: 'Verified note title', summary: 'Verified summary',
  releaseDate: '2026-01-01', language: 'EN', url: 'https://me.sap.com/notes/2744792'
};

function failingClient() {
  const client = new SapNotesApiClient({});
  client.getCoveoToken = async () => { throw new Error('Coveo unavailable'); };
  client.internalRequests = 0;
  client.makeRequest = async () => {
    client.internalRequests++;
    return new Response('<html>Request 12345678, timestamp 20261014, error 654321</html>', {
      headers: { 'content-type': 'text/html' }
    });
  };
  return client;
}

test('Coveo token failure rejects keyword search without speculative requests', async () => {
  const client = failingClient();
  client.getNote = async () => { assert.fail('Keyword query must not fetch a note'); };
  await assert.rejects(client.searchNotes('OData error', 'test-cookie'), /Search temporarily unavailable/);
  assert.equal(client.internalRequests, 0);
});

test('HTML containing arbitrary numbers cannot become search results', async (t) => {
  const client = failingClient();
  client.getCoveoToken = async () => 'test-token';
  t.mock.method(globalThis, 'fetch', async () => new Response(
    '<html>Request 12345678, timestamp 20261014, error 654321</html>',
    { status: 503, headers: { 'content-type': 'text/html' } }
  ));
  await assert.rejects(client.searchNotes('OData error', 'test-cookie'), /Search temporarily unavailable/);
  assert.equal(client.internalRequests, 0);
});

test('explicit note ID still returns metadata from direct retrieval', async () => {
  const client = failingClient();
  client.getNote = async (id) => { assert.equal(id, note.id); return note; };
  const response = await client.searchNotes(note.id, 'test-cookie');
  assert.equal(response.totalResults, 1);
  assert.deepEqual(response.results, [note]);
});

test('failed direct retrieval reports unavailable search', async () => {
  const client = failingClient();
  client.getNote = async () => { throw new Error('Note unavailable'); };
  await assert.rejects(client.searchNotes(note.id, 'test-cookie'), /Search temporarily unavailable/);
  assert.equal(client.internalRequests, 0);
});

test('successful Coveo search with zero matches remains an empty result', async (t) => {
  const client = failingClient();
  client.getCoveoToken = async () => 'test-token';
  t.mock.method(globalThis, 'fetch', async () => Response.json({ results: [], totalCount: 0 }));
  assert.deepEqual(await client.searchNotes('OData error', 'test-cookie'), {
    results: [], totalResults: 0, query: 'OData error'
  });
});

// Minimal public metadata from a real SAP for Me result. Mutate it below
// to exercise malformed responses without storing authenticated documents.
const hit = {
  raw: { mh_id: '587202', mh_alt_url: 'https://me.sap.com/notes/587202/E', documenttype: 'SAP Note' }
};

function searchClient(t, body) {
  const client = failingClient();
  client.getCoveoToken = async () => 'test-token';
  t.mock.method(globalThis, 'fetch', async () => Response.json(body));
  return client;
}

test('trusted metadata wins over a date in the title and an opaque permanent ID', async (t) => {
  const item = { ...hit, title: 'Update 20261014', raw: { ...hit.raw, permanentid: 'abc-1234567' } };
  const page = await searchClient(t, { results: [item] }).searchNotes('test', '');
  assert.equal(page.results[0].id, '587202');
  assert.equal(page.results[0].url, hit.raw.mh_alt_url);
  assert.equal(page.results[0].language, 'EN');
});

test('accept a SAP Note link when mh_id is absent and compare padded IDs numerically', async (t) => {
  const items = [
    { raw: { mh_alt_url: hit.raw.mh_alt_url } },
    { raw: { mh_id: '0000587202' }, clickUri: hit.raw.mh_alt_url },
    { raw: { mh_id: 587202 }, clickUri: 'https://example.org/notes/999999' }
  ];
  const page = await searchClient(t, { results: items }).searchNotes('test', '');
  assert.deepEqual(page.results.map(n => n.id), ['587202', '587202', '587202']);
  assert.ok(page.results.every(n => n.url.startsWith('https://me.sap.com/notes/587202')));
});

test('mixed page keeps verified hits and counts only skipped rows on this page', async (t) => {
  const results = [
    hit, null, {}, { title: 'Date 20261014' }, { raw: { permanentid: 'doc-1234567' } },
    { raw: { mh_id: 'ABC587202' } }, { raw: { mh_id: '000000' } },
    { raw: { ...hit.raw, mh_id: '123456' } },
    { ...hit, clickUri: 'https://launchpad.support.sap.com/#/notes/123456' },
    { clickUri: 'https://me.sap.com.example.org/notes/123456' }
  ];
  const page = await searchClient(t, { totalCount: 85, results }).searchNotes('test', '');
  assert.equal(page.totalResults, 85);
  assert.equal(page.skippedResults, 9);
  assert.deepEqual(page.results.map(n => n.id), ['587202']);
});

for (const [label, body] of [
  ['missing results', { error: 'unavailable' }],
  ['non-array results', { results: {} }],
  ['no usable identifiers', { results: [{ title: '20261014' }, { raw: { mh_id: ['123456'] } }] }],
  ['empty first page with positive total', { results: [], totalCount: 42 }],
  ['malformed total', { results: [hit], totalCount: 'invalid' }]
]) {
  test(label + ' rejects instead of reporting a successful search', async (t) => {
    await assert.rejects(searchClient(t, body).searchNotes('test', ''), /Search temporarily unavailable/);
  });
}

test('a malformed page still permits direct lookup of an explicit ID', async (t) => {
  const client = searchClient(t, { results: [{ title: '20261014' }] });
  client.getNote = async id => { assert.equal(id, note.id); return note; };
  const page = await client.searchNotes(note.id, '');
  assert.deepEqual(page.results, [note]);
});

test('a direct lookup cannot silently substitute a different note', async () => {
  const client = failingClient();
  client.getNote = async () => ({ ...note, id: '587202' });
  await assert.rejects(client.searchNotes(note.id, ''), /Search temporarily unavailable/);
});

test('KBA metadata and note metadata use the same validated link format', async (t) => {
  const kba = { raw: {
    mh_id: '3443031', documenttype: 'SAP Knowledge Base Article',
    mh_alt_url: 'https://me.sap.com/notes/3443031/E'
  } };
  const page = await searchClient(t, { results: [kba, hit] }).searchNotes('test', '');
  assert.deepEqual(page.results.map(n => n.id), ['3443031', '587202']);
  assert.equal(page.skippedResults, undefined);
});

test('direct fallback after zero matches emits only search metadata', async (t) => {
  const client = searchClient(t, { totalCount: 0, results: [] });
  client.getNote = async () => ({ ...note, content: 'full document' });
  assert.deepEqual((await client.searchNotes(note.id, '')).results, [note]);
});

test('HTTP auth failures remain visible to the session retry handler', async (t) => {
  const client = failingClient();
  client.getCoveoToken = async () => 'test-token';
  t.mock.method(globalThis, 'fetch', async () => new Response('private response', { status: 401 }));
  await assert.rejects(client.searchNotes('test', ''), error =>
    /401/.test(error.message) && !error.message.includes('private response'));
});

// Drive both tool registrations through the SDK. No listening socket or SAP login.
for (const mode of ['stdio', 'http']) {
  test(mode + ' reports partial pages, empty pages and invalid responses consistently', async (t) => {
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
    const { SapNoteMcpServer } = await import('../dist/mcp-server.js');
    const { HttpSapNoteMcpServer } = await import('../dist/http-mcp-server.js');
    const app = mode === 'stdio' ? new SapNoteMcpServer() : new HttpSapNoteMcpServer();
    const server = mode === 'stdio' ? app.mcpServer : app.createMcpServer();
    const client = new Client({ name: 'search-test', version: '1' });
    const [left, right] = InMemoryTransport.createLinkedPair();
    t.after(async () => { await client.close(); await server.close(); });
    app.withAuthRetry = async fn => fn('test-cookie');
    app.sapNotesClient.getCoveoToken = async () => 'test-token';
    let body = { totalCount: 100, results: [hit, { title: 'Update 20261014' }] };
    t.mock.method(globalThis, 'fetch', async () => Response.json(body));
    await server.connect(right);
    await client.connect(left);
    const search = () => client.callTool({ name: 'sap_note_search', arguments: { q: 'sample' } });
    const page = await search();
    assert.ok(!page.isError);
    assert.equal(page.structuredContent.totalResults, 100);
    assert.equal(page.structuredContent.skippedResults, 1);
    assert.deepEqual(page.structuredContent.results.map(n => n.id), ['587202']);
    assert.match(page.content[0].text, /matches: 100.*Returned: 1/);
    assert.match(page.content[0].text, /Skipped 1/);
    assert.doesNotMatch(page.content[0].text, /20261014|notes\/unknown/);
    body = { totalCount: 0, results: [] };
    const empty = await search();
    assert.deepEqual(empty.structuredContent.results, []);
    assert.ok(!empty.isError);
    body = { error: 'failed' };
    const failed = await search();
    assert.equal(failed.isError, true);
    assert.match(failed.content[0].text, /Search temporarily unavailable/);
  });
}
