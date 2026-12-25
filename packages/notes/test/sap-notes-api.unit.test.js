import assert from 'node:assert/strict';
import test from 'node:test';
import { SapNotesApiClient } from '../dist/sap-notes-api.js';
import { SapNoteMcpServer } from '../dist/mcp-server.js';
import { HttpSapNoteMcpServer } from '../dist/http-mcp-server.js';
import { NoteGetOutputSchema } from '../dist/schemas/sap-notes.js';

function createClient() {
  return new SapNotesApiClient({});
}

function buildDetail(client, sapNote, noteId = '3096734') {
  return client.buildNoteDetail(sapNote, noteId);
}

test('the Coveo search request does not carry the SAP session cookies', async t => {
  const client = createClient();
  const cookieValue = 'fake-sap-session-value';
  t.mock.method(client, 'searchViaBackend', async () => { throw new Error('Backend unavailable'); });
  t.mock.method(client, 'getCoveoToken', async () => 'fake-coveo-token');
  const fetch = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ results: [{ raw: { mh_id: '123456' } }], totalCount: 1 }));

  const { results } = await client.searchNotes('test', `SAP_SESSIONID=${cookieValue}`);

  assert.deepEqual(results.map(note => note.id), ['123456']);
  assert.equal(fetch.mock.callCount(), 1);
  const [url, init] = fetch.mock.calls[0].arguments;
  const headers = new Headers(init.headers);
  assert.equal(new URL(url).pathname, '/rest/search/v2');
  assert.equal(headers.get('authorization'), 'Bearer fake-coveo-token');
  assert.equal(headers.has('cookie'), false);
  assert.ok(!JSON.stringify([url, [...headers], init.body]).includes(cookieValue));
});

test('a backend rate limit never becomes a successful placeholder note', async () => {
  const client = createClient();
  let fallbackCalls = 0;
  client.fetchBackendJson = async () => {
    throw new Error('SAP backend request failed (429) for /backend/raw/sapnotes/Detail');
  };
  client.getNoteWithPlaywright = async () => null;
  client.makeRawRequest = async () => new Response('Too Many Requests', { status: 429 });
  client.makeRequest = async () => {
    fallbackCalls++;
    return new Response('<html><title>Too Many Requests</title></html>', {
      status: 200,
      headers: { 'content-type': 'text/html' }
    });
  };

  await assert.rejects(client.getNote('3772838', 'token'), /HTTP 429: SAP Notes rate limited/);
  assert.equal(fallbackCalls, 0, 'do not amplify a rate limit with more requests');
});

test('a search rate limit does not start Coveo fallback requests', async () => {
  const client = createClient();
  let fallbackCalls = 0;
  client.fetchBackendJson = async () => {
    throw new Error('SAP backend request failed (429) for search');
  };
  client.getCoveoToken = async () => { fallbackCalls++; throw new Error('Unexpected Coveo request'); };
  client.searchViaInternalAPI = async () => { fallbackCalls++; return []; };

  await assert.rejects(client.searchNotes('test', 'token'), /429/);
  assert.equal(fallbackCalls, 0);
});

test('the launchpad SAML page is neither a note nor a session expiry', async () => {
  const client = createClient();
  client.fetchBackendJson = async () => ({
    Response: { Error: { Code: 'DOES_NOT_EXIST', Message: 'Note not found' } }
  });
  client.getNoteWithPlaywright = async () => null;
  client.makeRawRequest = async () => new Response('Not found', { status: 404 });
  client.makeRequest = async () => new Response(
    '<html><body onload="document.cookie=\'a=b\';document.forms[0].submit()">' +
      '<form method="post" action="https://authn.hana.ondemand.com/saml2/sp/mds"></form></body></html>',
    { status: 200, headers: { 'content-type': 'text/html;charset=utf-8' } }
  );

  assert.equal(await client.getNote('3772838', 'token'), null);
});

test('a rate limit from the raw endpoint also stops fallback requests', async () => {
  const client = createClient();
  let fallbackCalls = 0;
  client.fetchBackendJson = async () => { throw new Error('Backend unavailable'); };
  client.getNoteWithPlaywright = async () => null;
  client.makeRawRequest = async () => { throw new Error('HTTP 429: Too Many Requests'); };
  client.makeRequest = async () => { fallbackCalls++; return new Response('{}'); };

  await assert.rejects(client.getNote('3772838', 'token'), /HTTP 429: SAP Notes rate limited/);
  assert.equal(fallbackCalls, 0);
});

test('a rate limit never forces a re-login for a note number containing 401', async () => {
  for (const Server of [SapNoteMcpServer, HttpSapNoteMcpServer]) {
    const client = createClient();
    let calls = 0;
    client.fetchBackendJson = async () => {
      calls++;
      throw new Error('SAP backend request failed (429) for /backend/raw/sapnotes/Detail');
    };
    let invalidations = 0;
    const server = {
      authenticator: {
        ensureSession: async () => ({ cookieHeader: 'token' }),
        invalidateAuth: () => { invalidations++; }
      }
    };

    await assert.rejects(
      Server.prototype.withAuthRetry.call(server, token => client.getNote('3401234', token)),
      /HTTP 429/
    );
    assert.equal(invalidations, 0, Server.name);
    assert.equal(calls, 1, Server.name);
  }
});

test('an actual HTTP 401 still renews the session once', async () => {
  for (const Server of [SapNoteMcpServer, HttpSapNoteMcpServer]) {
    let sessions = 0;
    let invalidations = 0;
    const server = {
      authenticator: {
        ensureSession: async () => ({ cookieHeader: `token-${++sessions}` }),
        invalidateAuth: () => { invalidations++; }
      }
    };
    const result = await Server.prototype.withAuthRetry.call(server, async token => {
      if (token === 'token-1') throw new Error('HTTP 401: Unauthorized');
      return token;
    });

    assert.equal(result, 'token-2', Server.name);
    assert.equal(invalidations, 1, Server.name);
  }
});

test('raw and OData JSON without note text do not become successful notes', async () => {
  const client = createClient();
  client.fetchBackendJson = async () => { throw new Error('Backend unavailable'); };
  client.getNoteWithPlaywright = async () => null;
  client.makeRawRequest = async () => new Response(JSON.stringify({ id: '3772838' }), {
    headers: { 'content-type': 'application/json' }
  });
  client.makeRequest = async () => new Response(JSON.stringify({ d: { SapNote: '3772838' } }), {
    headers: { 'content-type': 'application/json' }
  });

  assert.equal(await client.getNote('3772838', 'token'), null);
});

test('raw JSON with real note text remains a valid fallback', async () => {
  const client = createClient();
  client.fetchBackendJson = async () => { throw new Error('Backend unavailable'); };
  client.getNoteWithPlaywright = async () => null;
  client.makeRawRequest = async () => new Response(JSON.stringify({
    id: '3772838', Content: 'Actual note text'
  }), { headers: { 'content-type': 'application/json' } });
  client.makeRequest = async () => { throw new Error('Unexpected fallback'); };

  const note = await client.getNote('3772838', 'token');
  assert.equal(note?.content, 'Actual note text');
});

test('browser JSON with an ID but no note text is ignored', async () => {
  const client = createClient();
  const page = {
    goto: async () => ({ ok: () => true, status: () => 200 }),
    waitForTimeout: async () => {},
    content: async () => '<html><body>{"id":"3772838"}</body></html>',
    title: async () => 'SAP Note',
    url: () => 'https://me.sap.com/backend/raw/sapnotes/Detail',
    locator: () => ({ textContent: async () => '{"id":"3772838"}' }),
    close: async () => {}
  };
  client.ensurePersistentBrowser = async () => {};
  client.browserContext = { newPage: async () => page };
  client.savePersistentStorageState = async () => {};

  assert.equal(await client.getNoteWithPlaywright('3772838', 'token'), null);
});

test('browser HTML with a generic content element is not a SAP Note', async () => {
  const client = createClient();
  const page = {
    goto: async () => ({ ok: () => true, status: () => 200 }),
    waitForTimeout: async () => {},
    content: async () => '<html><body><div class="content">Service temporarily unavailable</div></body></html>',
    title: async () => 'Service page',
    url: () => 'https://me.sap.com/backend/raw/sapnotes/Detail',
    locator: () => ({ textContent: async () => 'Service temporarily unavailable' }),
    evaluate: async () => ({ id: '3772838', title: '', summary: '', content: 'Service temporarily unavailable', found: true }),
    close: async () => {}
  };
  client.ensurePersistentBrowser = async () => {};
  client.browserContext = { newPage: async () => page };
  client.savePersistentStorageState = async () => {};

  assert.equal(await client.getNoteWithPlaywright('3772838', 'token'), null);
});

test('a real backend Detail note still succeeds', async () => {
  const client = createClient();
  client.fetchBackendJson = async () => ({
    Response: { SAPNote: {
      Header: { Number: { value: '3772838' } },
      Title: { value: 'Real note' },
      LongText: { value: '<p>Real content</p>' }
    } }
  });
  client.getNoteWithPlaywright = async () => { throw new Error('Unexpected fallback'); };

  const note = await client.getNote('3772838', 'token');
  assert.equal(note?.title, 'Real note');
  assert.equal(note?.content, '<p>Real content</p>');
});

test('Detail metadata extraction maps the real plain table shapes', () => {
  const client = createClient();
  const detail = buildDetail(client, {
    Header: {
      Number: { value: '3096734' },
      Type: { value: 'SAP Note' },
      Language: { value: 'EN' },
      ReleasedOn: { value: '2024-01-15' }
    },
    Title: { value: 'Metadata fixture' },
    LongText: { value: '<p>Fixture content</p>' },
    Validity: {
      Items: [{ SoftwareComponent: 'SAP_BASIS', From: '700', To: '702' }]
    },
    SupportPackage: {
      Items: [{
        SoftwareComponentVersion: 'SAP_BASIS 700',
        SupportPackage: 'SAPKB70041',
        URL: '/supportpackage/SAPKB70041'
      }]
    },
    SupportPackagePatch: {
      Items: [{ SoftwareComponentVersion: 'SAP_BASIS 700', SupportPackagePatch: 'PATCH-1', Level: 2 }]
    },
    References: {
      RefTo: {
        Items: [{ RefNumber: ' 123456 ', RefTitle: ' Referenced note ', RefComponent: 'BC-TEST' }]
      },
      RefBy: {
        Items: [{ RefNumber: '654321', RefTitle: 'Referencing note' }]
      }
    },
    Preconditions: {
      Items: [
        { Number: ' 3439654 ', Title: 'Prerequisite', Component: 'CA-MDG-AF-HP', ValidFrom: '803', ValidTo: '803' },
        { Number: '3439654 ', Title: 'Prerequisite', Component: 'CA-MDG-AF-HP', ValidFrom: '804', ValidTo: '804' }
      ]
    },
    SideEffects: {
      SideEffectsCausing: {
        Items: [{ RefNumber: '987591', RefTitle: 'Causing note' }]
      },
      SideEffectsSolving: {
        Items: [{ RefNumber: '998760', RefTitle: 'Solving note' }]
      }
    },
    CorrectionInstructions: {
      Items: [{ SoftwareComponent: 'SAP_BASIS', NumberOfCorrin: 11, URL: '/corrins/0003096734/41' }]
    },
    CorrectionsInfo: {
      Corrections: { value: 11 },
      ManualActivities: { value: 0 },
      Prerequisites: { value: 0 }
    },
    ManualActions: { value: '<p>Run the report</p>' },
    Attachments: {
      Items: [{ FileName: 'steps.pdf', URL: 'https://example.test/steps.pdf' }]
    },
    Actions: {
      Download: { url: 'https://example.test/snote' },
      Print: { url: 'https://example.test/print?token=secret' }
    }
  });

  assert.deepEqual(detail.validity, [{
    softwareComponent: 'SAP_BASIS',
    versionFrom: '700',
    versionTo: '702'
  }]);
  assert.deepEqual(detail.supportPackages, [{
    softwareComponent: 'SAP_BASIS 700',
    name: 'SAPKB70041',
    level: undefined
  }]);
  assert.deepEqual(detail.supportPackagePatches, [{
    softwareComponent: 'SAP_BASIS 700',
    name: 'PATCH-1',
    level: '2'
  }]);
  assert.deepEqual(detail.references, {
    referencesTo: [{ noteNumber: '123456', title: 'Referenced note', noteType: 'BC-TEST' }],
    referencedBy: [{ noteNumber: '654321', title: 'Referencing note', noteType: undefined }]
  });
  assert.deepEqual(detail.prerequisites, [{ noteNumber: '3439654', title: 'Prerequisite' }]);
  assert.deepEqual(detail.sideEffects, {
    causing: [{ noteNumber: '987591', title: 'Causing note', noteType: undefined }],
    solving: [{ noteNumber: '998760', title: 'Solving note', noteType: undefined }]
  });
  assert.deepEqual(detail.correctionsSummary, [{
    softwareComponent: 'SAP_BASIS',
    pakId: '41',
    count: 11
  }]);
  assert.deepEqual(detail.correctionsInfo, {
    totalCorrections: 11,
    totalManualActivities: 0,
    totalPrerequisites: 0
  });
  assert.equal(detail.manualActions, '<p>Run the report</p>');
  assert.deepEqual(detail.attachments, [{
    filename: 'steps.pdf',
    url: 'https://example.test/steps.pdf'
  }]);
  assert.equal(detail.downloadUrl, 'https://example.test/snote');
  assert.equal('pdfUrl' in detail, false, 'token-bearing PDF URLs must not be exposed');
});

test('Detail metadata extraction keeps wrapped fallbacks and omits empty or invalid values', () => {
  const client = createClient();
  const detail = buildDetail(client, {
    Validity: { Items: [{}] },
    SupportPackage: {
      Items: [{ Name: { value: 'SAP_BASIS' }, SupportPackageName: { value: 'SAPKBTEST' } }]
    },
    References: { RefTo: { Items: [{}] }, RefBy: { Items: [] } },
    SideEffects: { SideEffectsCausing: { Items: [{}] } },
    CorrectionInstructions: {
      Items: [{ SoftwareComponent: 'SAP_BASIS', Count: 'not-a-number', PakId: '41' }]
    },
    CorrectionsInfo: { Corrections: { value: 'not-a-number' } },
    Attachments: { Items: [{}] }
  });

  assert.deepEqual(detail.supportPackages, [{
    softwareComponent: 'SAP_BASIS',
    name: 'SAPKBTEST',
    level: undefined
  }]);
  assert.equal(detail.validity, undefined);
  assert.equal(detail.references, undefined);
  assert.equal(detail.sideEffects, undefined);
  assert.deepEqual(detail.correctionsSummary, [{ softwareComponent: 'SAP_BASIS', pakId: '41' }]);
  assert.equal(detail.correctionsInfo, undefined);
  assert.equal(detail.attachments, undefined);
});

test('CorrIns requests use the authenticated backend context and escape OData strings', async () => {
  const client = createClient();
  const calls = [];
  client.fetchBackendJson = async (path, token, params) => {
    calls.push({ path, token, params });
    return calls.length === 1 ? { d: { results: [{ Aleid: '1' }] } } : { d: { Name: "O'Hare" } };
  };

  assert.deepEqual(
    await client.fetchCorrInsSet('0003096734', "4'1", 'sap-token'),
    [{ Aleid: '1' }]
  );
  assert.deepEqual(
    await client.fetchCorrInsNavigation({
      Aleid: '1',
      PakId: '41',
      Insta: 'A',
      Vernr: '1',
      Name: "O'Hare",
      VerFrom: '700',
      VerTo: '702'
    }, 'TADIR', 'sap-token'),
    [{ Name: "O'Hare" }]
  );

  assert.equal(
    calls[0].params.$filter,
    "SapNotesNumber eq '0003096734' and PakId eq '4''1'"
  );
  assert.match(calls[1].path, /Name='O''Hare'/);
  assert.equal(calls[0].token, 'sap-token');
  assert.equal(calls[1].token, 'sap-token');
  for (const call of calls) {
    assert.equal(call.params.$skip, '0');
    assert.equal(call.params.$top, '100');
    assert.equal(call.params.$inlinecount, 'allpages');
    assert.equal('$format' in call.params, false);
  }
});

test('CorrIns requests retrieve every advertised OData page', async () => {
  const client = createClient();
  const calls = [];
  client.fetchBackendJson = async (_path, _token, params) => {
    calls.push(params);
    const skip = Number(params.$skip);
    const length = skip === 0 ? 100 : 1;
    return {
      d: {
        __count: '101',
        results: Array.from({ length }, (_, index) => ({ Aleid: String(skip + index) }))
      }
    };
  };

  const rows = await client.fetchCorrInsSet('0003096734', '41', 'sap-token');

  assert.equal(rows.length, 101);
  assert.equal(rows[100].Aleid, '100');
  assert.deepEqual(calls.map(call => call.$skip), ['0', '100']);
  assert.ok(calls.every(call => call.$top === '100'));
  assert.ok(calls.every(call => !('$format' in call)));
});

test('CorrIns paging rejects a full page without a valid advertised count', async () => {
  const client = createClient();
  client.fetchBackendJson = async () => ({
    d: {
      __count: 'not-a-number',
      results: Array.from({ length: 100 }, (_, index) => ({ Aleid: String(index) }))
    }
  });

  await assert.rejects(
    client.fetchCorrInsSet('0003096734', '41', 'sap-token'),
    /omitted a valid __count/
  );
});

test('correction details normalize TCI URLs and reject non-HTTPS values', async () => {
  const client = createClient();
  client.fetchCorrInsSet = async () => [{
    Name: ' S4CORE ',
    VerFrom: 106,
    VerTo: 106,
    SapNotesNumber: ' 0003195213 ',
    SapNotesTitle: ' TCI fixture ',
    DownloadURL: ' https://softwaredownloads.sap.com/file.SAR '
  }, {
    Name: 'S4CORE',
    VerFrom: '107',
    VerTo: '107',
    SapNotesNumber: '0003195213',
    SapNotesTitle: 'Unsafe fixture',
    DownloadURL: 'javascript:alert(1)'
  }];
  client.fetchCorrInsNavigation = async () => [];

  const corrections = await client.getCorrectionDetails(
    '3195213',
    [{ softwareComponent: 'S4CORE', pakId: '19773' }],
    'sap-token'
  );

  assert.deepEqual(corrections, [{
    softwareComponent: 'S4CORE',
    versionFrom: '106',
    versionTo: '106',
    sapNotesNumber: '0003195213',
    sapNotesTitle: 'TCI fixture',
    downloadUrl: 'https://softwaredownloads.sap.com/file.SAR'
  }, {
    softwareComponent: 'S4CORE',
    versionFrom: '107',
    versionTo: '107',
    sapNotesNumber: '0003195213',
    sapNotesTitle: 'Unsafe fixture'
  }]);
  assert.deepEqual(NoteGetOutputSchema.correctionDetails.parse(corrections), corrections);
});

test('correction-detail lookup propagates session expiry for the auth retry', async () => {
  const client = createClient();
  client.fetchCorrInsSet = async () => {
    throw new Error('SESSION_EXPIRED: fixture');
  };

  await assert.rejects(
    client.getCorrectionDetails('3096734', [{ softwareComponent: 'SAP_BASIS', pakId: '41' }], 'token'),
    /SESSION_EXPIRED/
  );
});

test('the fetch output contract includes support package patches but no token-bearing PDF URL', () => {
  assert.ok(NoteGetOutputSchema.supportPackagePatches);
  assert.equal(NoteGetOutputSchema.pdfUrl, undefined);
});
