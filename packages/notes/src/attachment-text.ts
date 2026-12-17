import { getDocumentProxy } from 'unpdf';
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
    // Keep PDF.js warnings off the MCP stdio transport.
    const pdf = await getDocumentProxy(new Uint8Array(body), { verbosity: 0 });
    try {
      pages = pdf.numPages;
      text = '';
      for (let n = 1; n <= pages; n++) {
        text += `${n > 1 ? '\n\n' : ''}--- Page ${n} ---\n`;
        if (text.length > maxChars) break;
        const page = await pdf.getPage(n);
        const { items } = await page.getTextContent();
        text += items.map(item => 'str' in item ? item.str + (item.hasEOL ? '\n' : '') : '').join('').trim();
        page.cleanup();
        if (text.length > maxChars) break;
      }
    } finally {
      // unpdf leaves the lifetime of a caller-created document to us.
      await pdf.loadingTask.destroy();
    }
  } else if (TEXT_TYPES.test(type)) {
    // UTF-8 needs at most three bytes per UTF-16 code unit. Read one extra
    // byte to distinguish an exact fit from a truncated result.
    text = Buffer.from(body.subarray(0, maxChars * 3 + 1)).toString('utf8');
  } else {
    return undefined;
  }

  const truncated = text.length > maxChars;
  // Avoid returning an unpaired surrogate if the limit splits an emoji.
  if (truncated) text = text.slice(0, maxChars).replace(/[\uD800-\uDBFF]$/, '');
  return { text, pages, truncated };
}
