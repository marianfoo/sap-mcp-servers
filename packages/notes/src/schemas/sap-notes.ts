import { z } from 'zod';

/** Default and upper bound for the characters of extracted attachment text (fetch_attachment). */
export const DEFAULT_ATTACHMENT_TEXT_CHARS = 100_000;
export const MAX_ATTACHMENT_TEXT_CHARS = 1_000_000;

const JSON_SCHEMA_2020_12 = 'https://json-schema.org/draft/2020-12/schema';

/**
 * MCP SDK 1.30 otherwise serializes Zod v4 tool schemas as draft-07.
 * Root metadata overrides that dialect marker while preserving the Zod schema
 * used for request and response validation. These tool schemas use keywords
 * whose semantics are unchanged between draft-07 and 2020-12.
 */
function mcpObjectSchema<Shape extends z.ZodRawShape>(shape: Shape) {
  return z.object(shape).meta({ $schema: JSON_SCHEMA_2020_12 });
}

/**
 * ============================================
 * SAP NOTE SCHEMAS
 * ============================================
 *
 * Tool names: "search" and "fetch"
 * Zod schemas with descriptions for MCP SDK tool registration.
 */

// ─── SEARCH ────────────────────────────────────────────────────────────────

/**
 * Input schema for the "search" tool
 */
export const NoteSearchInputSchema = {
  q: z
    .string()
    .min(2, "Query must be at least 2 characters")
    .max(200, "Query must be less than 200 characters")
    .describe(
      `Search query for SAP Notes. Use specific SAP terminology: error codes, transaction codes, component names, or concise issue descriptions (2-6 words).

Examples:
• "OData gateway error 415"
• "MM02 material master dump"
• "ABAP CX_SY_ZERODIVIDE"
• "S/4HANA migration performance"
• "2744792" — direct note ID lookup
• "Fiori launchpad not loading"

Formula: [Error/Transaction] + [Module] + [Issue]
Avoid vague queries like "SAP problem" or "not working".`
    ),

  lang: z
    .enum(['EN', 'DE'])
    .default('EN')
    .describe(
      `Language for results. EN (default, broadest coverage) or DE (German).`
    ),
};

export const NoteSearchInputMcpSchema = mcpObjectSchema(NoteSearchInputSchema);

/**
 * Output schema — single search result
 */
export const NoteSearchResultSchema = {
  id: z
    .string()
    .min(1)
    .describe('SAP Note ID. Pass to fetch() for full content.'),

  title: z.string().describe('Note title summarizing the issue or topic.'),

  summary: z.string().describe('1-3 sentence overview of the note.'),

  component: z
    .string()
    .nullable()
    .describe('SAP component (e.g. "CA-UI5", "MM-IM"). null if unspecified.'),

  releaseDate: z.string().describe('Publication or last-update date (ISO 8601).'),

  language: z.string().describe('Content language: EN or DE.'),

  url: z
    .string()
    .url()
    .describe('URL to view the note on SAP Support Portal (S-user required).'),
};

/**
 * Output schema — complete search response
 */
export const NoteSearchOutputSchema = {
  totalResults: z
    .number()
    .int()
    .min(0)
    .describe('Total matching notes. 0 → try different terms.'),

  query: z.string().describe('Executed search query (for reference).'),

  results: z
    .array(z.object(NoteSearchResultSchema))
    .describe('Matching notes ranked by relevance. Fetch the top 2-3, not all.'),
};

export const NoteSearchOutputMcpSchema = mcpObjectSchema(NoteSearchOutputSchema);

// ─── FETCH ─────────────────────────────────────────────────────────────────

/**
 * Input schema for the "fetch" tool
 */
export const NoteGetInputSchema = {
  id: z
    .string()
    .min(1, "Note ID cannot be empty")
    .regex(/^[0-9A-Za-z]+$/, "Note ID must be alphanumeric")
    .describe(
      `SAP Note ID (digits, e.g. "2744792"). Extract from user text if needed ("Note 2744792" → "2744792").`
    ),

  lang: z
    .enum(['EN', 'DE'])
    .default('EN')
    .describe('Language for content. EN (default) or DE.'),

  includeCorrections: z
    .boolean()
    .default(false)
    .describe(
      `When true, fetches detailed correction instructions via an additional OData call (software components, ABAP objects modified, prerequisites per correction). This adds a few seconds. Use when the user asks about patches, SNOTE corrections, or which objects a note changes.`
    ),
};

export const NoteGetInputMcpSchema = mcpObjectSchema(NoteGetInputSchema);

/**
 * Output schema for the "fetch" tool
 */
export const NoteGetOutputSchema = {
  id: z.string().describe('SAP Note ID.'),

  title: z.string().describe('Full note title.'),

  summary: z.string().describe('High-level overview of problem and solution.'),

  component: z
    .string()
    .nullable()
    .describe('SAP component code (e.g. "FI-GL-GL"). null if unspecified.'),

  componentText: z
    .string()
    .nullable()
    .optional()
    .describe('Human-readable component description.'),

  priority: z
    .string()
    .nullable()
    .describe('Priority: Very High / High / Medium / Low / Recommendation. null if unset.'),

  category: z
    .string()
    .nullable()
    .describe('Category: Correction, Consulting, Performance, Security, etc. null if unset.'),

  version: z
    .string()
    .nullable()
    .optional()
    .describe('Note version number.'),

  status: z
    .string()
    .nullable()
    .optional()
    .describe('Release status of the note.'),

  releaseDate: z.string().describe('Publication / last-update date (ISO 8601).'),

  language: z.string().describe('Content language: EN or DE.'),

  url: z
    .string()
    .url()
    .describe('SAP Support Portal URL. Share with users.'),

  content: z
    .string()
    .describe(
      `Full note content (cleaned text). Contains sections like Symptom, Reason, Solution, Affected Releases. Summarize Symptom + Solution for the user; preserve code snippets and config steps.`
    ),

  // Enriched metadata (all optional — available when the Detail API returns them)
  validity: z
    .array(z.object({
      softwareComponent: z.string(),
      versionFrom: z.string(),
      versionTo: z.string(),
    }))
    .optional()
    .describe('Software component version ranges this note applies to.'),

  supportPackages: z
    .array(z.object({
      softwareComponent: z.string(),
      name: z.string(),
      level: z.string().optional(),
    }))
    .optional()
    .describe('Support Packages that include this fix.'),

  supportPackagePatches: z
    .array(z.object({
      softwareComponent: z.string(),
      name: z.string(),
      level: z.string().optional(),
    }))
    .optional()
    .describe('Support Package patches that include this fix.'),

  references: z
    .object({
      referencesTo: z.array(z.object({
        noteNumber: z.string(),
        title: z.string(),
        noteType: z.string().optional(),
      })).optional(),
      referencedBy: z.array(z.object({
        noteNumber: z.string(),
        title: z.string(),
        noteType: z.string().optional(),
      })).optional(),
    })
    .optional()
    .describe('Cross-references to/from other SAP Notes.'),

  prerequisites: z
    .array(z.object({
      noteNumber: z.string(),
      title: z.string(),
    }))
    .optional()
    .describe('Prerequisite notes that must be applied first.'),

  sideEffects: z
    .object({
      causing: z.array(z.object({ noteNumber: z.string(), title: z.string() })).optional(),
      solving: z.array(z.object({ noteNumber: z.string(), title: z.string() })).optional(),
    })
    .optional()
    .describe('Notes causing or solving side effects related to this note.'),

  correctionsInfo: z
    .object({
      totalCorrections: z.number().int().nonnegative().optional(),
      totalManualActivities: z.number().int().nonnegative().optional(),
      totalPrerequisites: z.number().int().nonnegative().optional(),
    })
    .optional()
    .describe('Summary counts: corrections, manual activities, prerequisites.'),

  correctionsSummary: z
    .array(z.object({
      softwareComponent: z.string(),
      pakId: z.string(),
      count: z.number().int().nonnegative().optional(),
    }))
    .optional()
    .describe('Per-software-component correction instruction summary.'),

  correctionDetails: z
    .array(z.object({
      softwareComponent: z.string(),
      versionFrom: z.string(),
      versionTo: z.string(),
      sapNotesNumber: z.string(),
      sapNotesTitle: z.string(),
      objects: z.array(z.object({
        objectName: z.string(),
        objectType: z.string(),
      })).optional(),
      prerequisites: z.array(z.object({
        noteNumber: z.string(),
        title: z.string(),
      })).optional(),
      downloadUrl: z.string().url().optional(),
    }))
    .optional()
    .describe('Detailed correction instructions (only when includeCorrections=true). Lists affected ABAP objects, per-correction prerequisites, and an HTTPS transport-package URL for TCI entries.'),

  manualActions: z
    .string()
    .optional()
    .describe('Manual activity instructions (HTML) if the note requires manual steps.'),

  attachments: z
    .array(z.object({
      filename: z.string(),
      url: z.string().optional(),
    }))
    .optional()
    .describe('File attachments included with the note.'),

  downloadUrl: z
    .string()
    .optional()
    .describe('SNOTE download URL for automatic correction import.'),
};

export const NoteGetOutputMcpSchema = mcpObjectSchema(NoteGetOutputSchema);

// ─── TOOL DESCRIPTIONS ─────────────────────────────────────────────────────

export const SAP_NOTE_SEARCH_DESCRIPTION = `Search the SAP Knowledge Base for SAP Notes — official articles documenting bugs, fixes, patches, corrections, security vulnerabilities, and known issues.

USE WHEN the user mentions errors, bugs, fixes, patches, dumps, unexpected behavior, or references a specific SAP Note number.

DO NOT USE for "how to configure/set up" questions (use sap_help_search), tutorials, or general "what is" questions.

WORKFLOW:
1. search(q="OData 415 error CAP") → ranked results
2. fetch(id="2744792") → full content with solution
3. Synthesize answer

QUERY TIPS — be specific:
  Good: "error 415 CAP action", "CX_SY_ZERODIVIDE ABAP", "S/4HANA migration performance"
  Bad: "SAP problem", "not working", "help"`;

export const SAP_NOTE_GET_DESCRIPTION = `Fetch the complete content and metadata of a specific SAP Note by its ID. Returns the full note text (Symptom, Solution, Affected Releases), plus enriched metadata: validity ranges, support packages, references, prerequisites, side effects, correction instruction summaries, and attachments.

Set includeCorrections=true to also retrieve detailed correction instructions via an additional OData call — this lists every affected ABAP object (TADIR entries) and per-correction prerequisites. Adds a few seconds; use when the user asks about SNOTE corrections, patching, or which objects are changed.

USE AFTER search() returns relevant note IDs. Fetch only the top 2-3 results, not all.

PARAMETER: id — alphanumeric Note ID only (e.g. "2744792"). Strip any "Note" or "SAP Note" prefix.`;

// ─── FETCH ATTACHMENT ──────────────────────────────────────────────────────

/**
 * Input schema for the "fetch_attachment" tool
 */
export const NoteAttachmentInputSchema = {
  url: z
    .string()
    .url()
    .describe(
      `Attachment URL exactly as returned in the "attachments" array of fetch(). Must be an SAP document host (e.g. https://documents.support.sap.com/customerkba/...). Do not construct or guess these URLs — take them from fetch() output.`
    ),

  outputDir: z
    .string()
    .optional()
    .describe(
      `Local directory to write the file into. It must already exist. By default, creates a private directory under the OS temp directory. Existing files are never overwritten.`
    ),

  filename: z
    .string()
    .optional()
    .describe(
      `Filename to save as. Defaults to the server's Content-Disposition filename, then the URL basename. Directory components are removed. Existing files are never overwritten.`
    ),

  extractText: z
    .boolean()
    .optional()
    .describe(
      `Also return the attachment's text (default false). Supported: PDF (text layer per page, marked "--- Page N ---"; images and diagrams are not included), text/*, JSON and XML. Other types are saved only. Use when the user wants the content of a PDF (e.g. a cookbook or guide) summarized or searched.`
    ),

  maxChars: z
    .number()
    .int()
    .min(1000)
    .max(MAX_ATTACHMENT_TEXT_CHARS)
    .optional()
    .describe(
      `Maximum characters of extracted text to return (default ${DEFAULT_ATTACHMENT_TEXT_CHARS}). Longer text is cut and textTruncated is set; the full file stays on disk.`
    )
};

/**
 * Output schema for the "fetch_attachment" tool
 */
export const NoteAttachmentOutputSchema = {
  path: z.string().describe('Absolute path of the saved file.'),

  filename: z.string().describe('Filename the attachment was saved as.'),

  contentType: z.string().describe('Content-Type reported by SAP (e.g. "image/png", "application/pdf").'),

  bytes: z.number().int().nonnegative().describe('Size of the saved file in bytes.'),

  sha256: z.string().describe('SHA-256 of the saved bytes, for integrity checking and de-duplication.'),

  text: z.string().optional().describe('Extracted text (only with extractText=true and a supported type).'),

  pages: z.number().int().nonnegative().optional().describe('Number of PDF pages (only when text was extracted from a PDF).'),

  textTruncated: z.boolean().optional().describe('True when the extracted text was cut at maxChars.'),

  textError: z.string().optional().describe('Why no text was returned although extractText=true (unsupported type or unreadable file). The file is still saved.')
};

export const NoteAttachmentInputMcpSchema = mcpObjectSchema(NoteAttachmentInputSchema);
export const NoteAttachmentOutputMcpSchema = mcpObjectSchema(NoteAttachmentOutputSchema);

export const SAP_NOTE_ATTACHMENT_DESCRIPTION = `Download a file attached to an SAP Note and save it to the local filesystem (stdio only).

USE AFTER fetch() returns an "attachments" array — pass one of those URLs verbatim. Attachments are the screenshots, PDFs, spreadsheets and archives referenced by a Note's text; the Note body often points at them with placeholders such as [image.png].

Returns the saved path, content type, byte size and SHA-256. With extractText=true it also returns the file's text (PDF page by page, text/JSON/XML as is), so the content can be summarized without opening the file; images and diagrams inside PDFs are not included. Only SAP document hosts are accepted, including redirects. Existing files are never overwritten. Downloads are limited to 100 MiB and 60 seconds.

NOTE: an unauthenticated or expired session returns HTTP 200 with a small HTML login stub rather than an error. This tool detects that and fails instead of silently saving the stub — so a successful result means real file bytes.`;

// ─── TYPE EXPORTS ──────────────────────────────────────────────────────────

export type NoteSearchInput = z.infer<z.ZodObject<typeof NoteSearchInputSchema>>;
export type NoteSearchOutput = z.infer<z.ZodObject<typeof NoteSearchOutputSchema>>;
export type NoteSearchResult = z.infer<z.ZodObject<typeof NoteSearchResultSchema>>;
export type NoteGetInput = z.infer<z.ZodObject<typeof NoteGetInputSchema>>;
export type NoteGetOutput = z.infer<z.ZodObject<typeof NoteGetOutputSchema>>;
export type NoteAttachmentInput = z.infer<z.ZodObject<typeof NoteAttachmentInputSchema>>;
export type NoteAttachmentOutput = z.infer<z.ZodObject<typeof NoteAttachmentOutputSchema>>;
