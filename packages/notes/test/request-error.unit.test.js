import assert from 'node:assert/strict';
import test from 'node:test';
import { inspect } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { request } from 'playwright';
import { createNotesAuthenticator } from '../dist/auth.js';
import { HttpSapNoteMcpServer } from '../dist/http-mcp-server.js';
import { logger } from '../dist/logger.js';
import { SapNoteMcpServer } from '../dist/mcp-server.js';
import { safeErrorMessage } from '../dist/request-error.js';
import { SapNotesApiClient } from '../dist/sap-notes-api.js';
import { validateNotesSession } from '../dist/session-validation.js';

const summary = 'apiRequestContext.get: Timeout 15000ms exceeded.';
const secret = 'session=sentinel-cookie-114';
const failure = new Error(summary + '\nCall log:\n  - cookie: ' + secret + '\n  - other request data', {
  cause: new Error(secret)
});
failure.name = 'TimeoutError';
failure.headers = { cookie: secret };

function captureLogs(t) {
  const logs = [];
  for (const level of ['debug', 'info', 'warn', 'error']) {
    t.mock.method(logger, level, (...args) => logs.push(inspect(args)));
  }
  return logs;
}

test('strips the entire call log and masks standalone credential headers', () => {
  assert.equal(safeErrorMessage('timeout\r\n  Call log:\r\n  - other request data'), 'timeout');
  for (const name of ['Cookie', 'set-COOKIE', 'Authorization', 'Proxy-Authorization']) {
    const prefix = 'backend: ' + name + ' \t: ';
    assert.equal(safeErrorMessage(prefix + secret + '\r\nretry later'), prefix + '[REDACTED]\r\nretry later');
  }
  assert.equal(safeErrorMessage('HTTP 503\nretry later'), 'HTTP 503\nretry later');
});

test('the Notes logger protects shared auth messages and raw error arguments on stderr', async t => {
  const stderr = t.mock.method(process.stderr, 'write', () => true);
  const auth = createNotesAuthenticator({
    authMethod: 'password', sapUsername: 'fixture', sapPassword: 'fixture', tokenCacheFile: ''
  });
  auth.launchBrowser = async () => { throw failure; };
  await assert.rejects(auth.ensureSession(), /Timeout 15000ms/);
  logger.warn('Failed to close browser', failure);

  const output = stderr.mock.calls.map(call => call.arguments[0]).join('');
  assert.match(output, /authentication failed: apiRequestContext.get: Timeout/);
  assert.match(output, /Failed to close browser/);
  assert.doesNotMatch(output, /sentinel|Call log/);
});

test('session validation and backend calls discard request metadata, cause and original stack', async t => {
  let disposed = 0;
  const context = {
    get: async () => { throw failure; },
    dispose: async () => { disposed++; }
  };
  t.mock.method(request, 'newContext', async () => context);
  const api = new SapNotesApiClient({});
  api.ensureBackendRequestContext = async () => context;
  for (const run of [() => validateNotesSession(secret), () => api.getSupportPackageContent('SAPKE608G4', secret)]) {
    await assert.rejects(run(), error => {
      assert.notEqual(error, failure);
      assert.equal(error.name, failure.name);
      assert.equal(error.message, summary);
      assert.equal(error.cause, undefined);
      assert.equal(error.headers, undefined);
      assert.doesNotMatch(error.stack, /sentinel|Call log/);
      return true;
    });
  }
  assert.equal(disposed, 1, 'only the validation context is single-use');
});

test('backend failures preserve fallbacks without logging request or response credentials', async t => {
  const logs = captureLogs(t);
  const api = new SapNotesApiClient({});
  api.ensureBackendRequestContext = async () => ({ get: async () => { throw failure; } });
  const cookie = secret + '; padding=' + 'x'.repeat(50);
  const direct = t.mock.method(globalThis, 'fetch', async () =>
    new Response('unavailable', { status: 503, headers: { 'Set-Cookie': 'session=sentinel-response' } }));
  api.getCoveoTokenWithPlaywright = async () => { throw new Error('offline'); };
  api.searchViaInternalAPI = async () => [{ id: '1234567' }];
  api.getNoteWithPlaywright = async () => ({ id: '1234567' });

  assert.equal((await api.searchNotes('test', cookie)).results[0].id, '1234567');
  assert.equal(direct.mock.calls[0].arguments[1].headers.Cookie, cookie);
  assert.equal((await api.getNote('1234567', cookie)).id, '1234567');
  const output = logs.join('\n');
  assert.match(output, /backend search failed.*Timeout/);
  assert.match(output, /backend Detail failed.*Timeout/);
  assert.doesNotMatch(output, /sentinel|Call log/);
});

for (const Server of [SapNoteMcpServer, HttpSapNoteMcpServer]) {
  test(Server.name + ' protects logs and MCP results even when auth throws a raw error', async t => {
    const logs = captureLogs(t);
    const server = new Server();
    server.authenticator.ensureSession = async () => { throw failure; };
    const mcp = server.mcpServer ?? server.createMcpServer();
    const client = new Client({ name: 'request-error-test', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    t.after(async () => { await client.close(); await mcp.close(); });
    await Promise.all([client.connect(a), mcp.connect(b)]);

    const tools = [
      ['search', { q: 'test' }],
      ['fetch', { id: '1234567' }],
      ['support_package_notes', { package: 'SAPKE608G4' }]
    ];
    if (Server === SapNoteMcpServer) {
      tools.push(['fetch_attachment', { url: 'https://documents.support.sap.com/attachment.htm' }]);
    }
    for (const [name, args] of tools) {
      const result = await client.callTool({ name, arguments: args });
      assert.equal(result.isError, true);
      assert.ok(result.content[0].text.includes(summary), name);
      assert.doesNotMatch(JSON.stringify(result), /sentinel|Call log/);
    }
    assert.match(logs.join('\n'), /Timeout 15000ms/);
    assert.doesNotMatch(logs.join('\n'), /sentinel|Call log/);
  });
}
