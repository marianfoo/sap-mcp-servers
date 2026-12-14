import type { SapNoteResult, SapNoteSearchResponse } from './sap-notes-api.js';
import type { NoteSearchOutput } from './schemas/sap-notes.js';

type Row = Record<string, unknown>;

function record(value: unknown): value is Row {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
  const first = Array.isArray(value) ? value[0] : value;
  return typeof first === 'string' ? first.trim() || undefined : undefined;
}

function noteId(value: unknown): string | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return;
  const digits = String(value).trim();
  if (!/^\d{1,10}$/.test(digits)) return;
  return digits.replace(/^0+/, '') || undefined;
}

// Only recognized SAP note routes can supply an ID. A title, search
// snippet or opaque Coveo key can contain dates and unrelated numbers.
function noteLink(value: unknown) {
  if (typeof value !== 'string') return;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return;
  }
  if (url.username || url.password) return;
  let path: string;
  if (url.origin === 'https://me.sap.com') {
    path = url.pathname;
  } else if (url.origin === 'https://launchpad.support.sap.com' && url.pathname === '/') {
    path = url.hash.slice(1).split('?')[0];
  } else {
    return;
  }
  const match = /^\/notes\/(\d{1,10})(?:\/[a-z]{1,2})?\/?$/i.exec(path);
  const id = noteId(match?.[1]);
  if (id) return { id, url: url.href };
}

function identity(rawId: unknown, altUrl: unknown, clickUri?: unknown) {
  const primary = noteId(rawId);
  if (rawId != null && rawId !== '' && !primary) return;
  const alt = noteLink(altUrl);
  const click = noteLink(clickUri);
  const id = primary ?? alt?.id ?? click?.id;
  if (!id || (alt && alt.id !== id) || (click && click.id !== id)) return;
  return { id, url: alt?.url ?? click?.url ?? `https://me.sap.com/notes/${id}` };
}

export function directResult(requested: string, note: SapNoteResult): SapNoteResult {
  const verified = identity(note.id, note.url);
  if (!verified || verified.id !== noteId(requested)) {
    throw new Error('Direct lookup did not confirm the requested SAP Note ID.');
  }
  // Never emit full note contents in a search result.
  const { title, summary, component, releaseDate, language } = note;
  return { ...verified, title, summary, component, releaseDate, language };
}

function parseHit(item: unknown): SapNoteResult | undefined {
  if (!record(item)) return;
  const raw = record(item.raw) ? item.raw : {};
  const verified = identity(raw.mh_id, raw.mh_alt_url, item.clickUri);
  if (!verified) return;
  const date = typeof raw.date === 'number' || typeof raw.date === 'string'
    ? new Date(raw.date) : undefined;
  return {
    ...verified,
    title: text(item.title) ?? 'Unknown Title',
    summary: text(item.excerpt) ?? text(raw.mh_description) ?? 'No summary available',
    language: text(raw.language) ?? text(raw.syslanguage) ?? 'EN',
    releaseDate: date && Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10) : 'Unknown',
    component: text(raw.mh_app_component) ?? text(raw.mh_all_hierarchical_component)
  };
}

export function parseSearchPage(data: unknown, query: string): SapNoteSearchResponse {
  if (!record(data) || !Array.isArray(data.results)) {
    throw new Error('Invalid Coveo response: expected a results array.');
  }
  const rows: unknown[] = data.results;
  const total = data.totalCount === undefined ? rows.length : data.totalCount;
  // This client always requests the first page.
  if (typeof total !== 'number' || !Number.isSafeInteger(total) || total < rows.length ||
      (rows.length === 0 && total > 0)) {
    throw new Error('Invalid Coveo result count for the first page.');
  }
  const results = rows.map(parseHit).filter(hit => hit !== undefined);
  const skippedResults = rows.length - results.length;
  if (skippedResults && !results.length) {
    throw new Error('No matching result had a verifiable SAP Note ID.');
  }
  return { results, totalResults: total, query, ...(skippedResults ? { skippedResults } : {}) };
}

// Keep the stdio and HTTP representations identical.
export function formatSearch(response: SapNoteSearchResponse) {
  const output: NoteSearchOutput = {
    ...response,
    results: response.results.map(note => ({ ...note, component: note.component ?? null }))
  };
  const lines = [
    `Search matches: ${output.totalResults}. Returned: ${output.results.length}. Query: "${output.query}"`
  ];
  if (output.skippedResults) {
    lines.push(`Skipped ${output.skippedResults} result(s) on this page with missing or conflicting SAP Note IDs.`);
  }
  for (const note of output.results) {
    lines.push('', `**SAP Note ${note.id}**`, `Title: ${note.title}`, `Summary: ${note.summary}`,
      `Component: ${note.component ?? 'Not specified'}`, `Release Date: ${note.releaseDate}`,
      `Language: ${note.language}`, `URL: ${note.url}`);
  }
  return { content: [{ type: 'text' as const, text: lines.join('\n') }], structuredContent: output };
}
