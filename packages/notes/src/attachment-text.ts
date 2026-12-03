import { extractText, getDocumentProxy } from 'unpdf';
import { DEFAULT_ATTACHMENT_TEXT_CHARS } from './schemas/sap-notes.js';

export interface AttachmentText {
  /** Extracted text; PDF pages are separated by "--- Page N ---" markers. */
  text: string;
  /** Number of PDF pages, when the attachment is a PDF. */
  pages?: number;
  /** True when the text was cut at maxChars. */
  truncated: boolean;
}

const TEXT_TYPES = /^text\/|^application\/(?:[\w.+-]+\+)?(?:json|xml)$/i;

function isPdf(body: Uint8Array, contentType: string): boolean {
  if (/^application\/pdf\b/i.test(contentType)) return true;
  // Some SAP document hosts send PDFs as application/octet-stream; trust the magic bytes.
  return body.length >= 5 && Buffer.from(body.subarray(0, 5)).toString('latin1') === '%PDF-';
}

/**
 * Extract readable text from a downloaded attachment.
 *
 * PDFs are parsed with unpdf (pdf.js, no native dependencies; images and diagrams are not included).
 * text/*, JSON and XML are decoded as UTF-8. Returns undefined for other types (images, archives, ...).
 */
export async function extractAttachmentText(
  body: Uint8Array,
  contentType: string,
  maxChars: number = DEFAULT_ATTACHMENT_TEXT_CHARS
): Promise<AttachmentText | undefined> {
  const type = contentType.split(';')[0].trim();
  let text: string;
  let pages: number | undefined;

  if (isPdf(body, type)) {
    // pdf.js may detach the buffer it is given, so pass a copy.
    // verbosity 0: errors only; pdf.js warnings would otherwise clutter stderr.
    const pdf = await getDocumentProxy(new Uint8Array(body), { verbosity: 0 });
    const result = await extractText(pdf, { mergePages: false });
    pages = result.totalPages;
    text = result.text.map((page, index) => `--- Page ${index + 1} ---\n${page.trim()}`).join('\n\n');
  } else if (TEXT_TYPES.test(type)) {
    text = Buffer.from(body).toString('utf8');
  } else {
    return undefined;
  }

  const truncated = text.length > maxChars;
  return { text: truncated ? text.slice(0, maxChars) : text, pages, truncated };
}
