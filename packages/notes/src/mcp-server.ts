#!/usr/bin/env node
import { config } from 'dotenv';
import { fileURLToPath } from 'url';
import { basename, dirname, join, isAbsolute, resolve } from 'path';
import { homedir, tmpdir } from 'os';
import { existsSync, realpathSync, statSync } from 'fs';
import { mkdtemp, open, rm } from 'fs/promises';
import { createHash } from 'crypto';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { ServerConfig } from './types.js';
import type { SapWebAuthenticator } from '@marianfoo/sap-mcp-auth';
import { createNotesAuthenticator } from './auth.js';
import { SapNotesApiClient } from './sap-notes-api.js';
import { validateAttachmentUrl } from './attachment-download.js';
import { logger } from './logger.js';
import { SERVER_VERSION } from './version.js';
import { resolveHeadful } from './headful.js';
import {
  NoteSearchInputMcpSchema,
  NoteSearchOutputMcpSchema,
  NoteGetInputMcpSchema,
  NoteGetOutputMcpSchema,
  SAP_NOTE_SEARCH_DESCRIPTION,
  SAP_NOTE_GET_DESCRIPTION,
  NoteAttachmentInputMcpSchema,
  NoteAttachmentOutputMcpSchema,
  SAP_NOTE_ATTACHMENT_DESCRIPTION,
  DEFAULT_ATTACHMENT_TEXT_CHARS
} from './schemas/sap-notes.js';
import { extractAttachmentText } from './attachment-text.js';
import { parseNoteContent } from './html-utils.js';
import { registerSupportPackageTool } from './support-package-tool.js';

// Get the directory of this module for resolving paths
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

function resolveOptionalPath(value: string | undefined): string | undefined {
  if (!value) return undefined;

  let resolvedPath = value;
  if (resolvedPath.startsWith('~')) {
    const home = process.env.HOME || homedir();
    resolvedPath = join(home, resolvedPath.slice(2));
  }

  if (!isAbsolute(resolvedPath)) {
    resolvedPath = join(__dirname, '..', resolvedPath);
  }

  return resolve(resolvedPath);
}

// Load environment variables from an explicit file, the launch CWD, then the project root.
const configuredEnvFile = process.env.ENV_FILE;
if (configuredEnvFile) {
  config({ path: resolveOptionalPath(configuredEnvFile), quiet: true });
} else {
  config({ quiet: true });
  config({ path: join(__dirname, '..', '.env'), quiet: true });
}

/**
 * SAP Note MCP Server using the MCP SDK
 * This implementation uses enhanced tool descriptions for improved LLM accuracy
 */
class SapNoteMcpServer {
  private config: ServerConfig;
  private authenticator: SapWebAuthenticator;
  private sapNotesClient: SapNotesApiClient;
  private mcpServer: McpServer;

  constructor() {
    this.config = this.loadConfig();
    this.authenticator = createNotesAuthenticator(this.config);
    this.sapNotesClient = new SapNotesApiClient(this.config);
    
    // Create MCP server with official SDK
    this.mcpServer = new McpServer({
      name: 'sap-note-search-mcp',
      version: SERVER_VERSION
    });

    this.setupTools();
  }

  /**
   * Load configuration from environment variables
   */
  private loadConfig(): ServerConfig {
    // Determine auth method
    const authMethod = (process.env.AUTH_METHOD || 'auto') as 'certificate' | 'password' | 'auto';
    const sapUsername = process.env.SAP_USERNAME;
    const sapPassword = process.env.SAP_PASSWORD;
    const pfxPath = resolveOptionalPath(process.env.PFX_PATH) || '';
    const pfxPassphrase = process.env.PFX_PASSPHRASE || '';
    const hasCertConfig = !!(pfxPath && pfxPassphrase);
    const hasPasswordConfig = !!(sapUsername && sapPassword);
    const projectRoot = join(__dirname, '..');
    const tokenCacheFile = resolveOptionalPath(
      process.env.SAP_NOTES_TOKEN_CACHE_FILE ||
      process.env.TOKEN_CACHE_FILE ||
      join(projectRoot, 'token-cache.json')
    )!;
    const ssoStorageStateFile = resolveOptionalPath(
      process.env.SAP_SSO_STORAGE_STATE ||
      join(process.env.HOME || homedir(), '.sap-mcp', 'sso-storage-state.json')
    );
    const hasSsoStorageState = !!(ssoStorageStateFile && existsSync(ssoStorageStateFile));

    // Validate that at least one auth method is configured
    if (!hasCertConfig && !hasPasswordConfig && !ssoStorageStateFile) {
      throw new Error(
        'No authentication configured. Set either SAP_USERNAME + SAP_PASSWORD for password auth, ' +
        'PFX_PATH + PFX_PASSPHRASE for certificate auth, or SAP_SSO_STORAGE_STATE for shared SSO.'
      );
    }

    const { headful, overridden } = resolveHeadful();
    if (overridden) {
      logger.warn(`HEADFUL=true is ignored here (${overridden}); the login browser runs headless`);
    }

    logger.warn('Configuration loaded:', {
      authMethod,
      hasPassword: hasPasswordConfig,
      hasCertificate: hasCertConfig,
      hasSsoStorageState,
      ssoStorageStateFile,
      headful
    });

    return {
      pfxPath,
      pfxPassphrase,
      sapUsername,
      sapPassword,
      authMethod,
      mfaTimeout: parseInt(process.env.MFA_TIMEOUT || '120000'),
      maxJwtAgeH: parseInt(process.env.MAX_JWT_AGE_H || '12'),
      headful,
      logLevel: process.env.LOG_LEVEL || 'info',
      tokenCacheFile,
      ssoStorageStateFile,
      sapLoginUrl: process.env.SAP_LOGIN_URL || 'https://me.sap.com/home'
    };
  }

  /**
   * Execute an API call with automatic auth retry on session expiry.
   * If the call fails with a session/auth error, invalidates the token and retries once.
   */
  private async withAuthRetry<T>(fn: (token: string) => Promise<T>): Promise<T> {
    const { cookieHeader } = await this.authenticator.ensureSession();
    try {
      return await fn(cookieHeader);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.includes('SESSION_EXPIRED') || /\b401\b/.test(msg) || msg.includes('Unauthorized') || msg.includes('session expired')) {
        logger.warn('Session expired, re-authenticating and retrying...');
        this.authenticator.invalidateAuth();
        const { cookieHeader: newCookie } = await this.authenticator.ensureSession();
        return await fn(newCookie);
      }
      throw error;
    }
  }

  /**
   * Setup MCP tools using the official SDK
   */
  private setupTools(): void {
    // SAP Note Search Tool
    this.mcpServer.registerTool(
      'search',
      {
        title: 'Search SAP Notes',
        description: SAP_NOTE_SEARCH_DESCRIPTION,
        inputSchema: NoteSearchInputMcpSchema,
        outputSchema: NoteSearchOutputMcpSchema
      },
      async ({ q, lang = 'EN' }) => {
        logger.info(`🔎 [search] Starting search for query: "${q}"`);

        try {
          const searchResponse = await this.withAuthRetry(token =>
            this.sapNotesClient.searchNotes(q, token, 10)
          );

          // Format results
          const output = {
            totalResults: searchResponse.totalResults,
            query: searchResponse.query,
            results: searchResponse.results.map(note => ({
              id: note.id,
              title: note.title,
              summary: note.summary,
              component: note.component || null,
              releaseDate: note.releaseDate,
              language: note.language,
              url: note.url
            }))
          };

          // Format display text
          let resultText = `Found ${output.totalResults} SAP Note(s) for query: "${output.query}"\n\n`;

          for (const note of output.results) {
            resultText += `**SAP Note ${note.id}**\n`;
            resultText += `Title: ${note.title}\n`;
            resultText += `Summary: ${note.summary}\n`;
            resultText += `Component: ${note.component || 'Not specified'}\n`;
            resultText += `Release Date: ${note.releaseDate}\n`;
            resultText += `Language: ${note.language}\n`;
            resultText += `URL: ${note.url}\n\n`;
          }

          logger.info(`✅ [search] Successfully completed search, returning ${output.totalResults} results`);

          return {
            content: [{ type: 'text', text: resultText }],
            structuredContent: output
          };

        } catch (error) {
          logger.error('❌ Search failed:', error);
          const errorMessage = error instanceof Error ? error.message : 'Unknown search error';

          return {
            content: [{
              type: 'text',
              text: `Search failed: ${errorMessage}`
            }],
            isError: true
          };
        }
      }
    );

    // SAP Note Fetch Tool
    this.mcpServer.registerTool(
      'fetch',
      {
        title: 'Fetch SAP Note',
        description: SAP_NOTE_GET_DESCRIPTION,
        inputSchema: NoteGetInputMcpSchema,
        outputSchema: NoteGetOutputMcpSchema
      },
      async ({ id, lang = 'EN', includeCorrections = false }) => {
        logger.info(`📄 [fetch] Getting note details for ID: ${id} (includeCorrections=${includeCorrections})`);

        try {
          const noteDetail = await this.withAuthRetry(token =>
            this.sapNotesClient.getNote(id, token)
          );

          if (!noteDetail) {
            return {
              content: [{
                type: 'text',
                text: `SAP Note ${id} not found or not accessible.`
              }],
              isError: true
            };
          }

          // Optionally fetch correction instruction details via OData
          if (includeCorrections && noteDetail.correctionsSummary && noteDetail.correctionsSummary.length > 0) {
            try {
              const corrections = await this.withAuthRetry(token =>
                this.sapNotesClient.getCorrectionDetails(id, noteDetail.correctionsSummary!, token)
              );
              if (corrections && corrections.length > 0) {
                (noteDetail as any).correctionDetails = corrections;
              }
            } catch (corrError) {
              logger.warn(`⚠️ Correction details fetch failed (non-fatal): ${corrError instanceof Error ? corrError.message : String(corrError)}`);
            }
          }

          // Parse HTML content into clean text with sections
          const parsed = parseNoteContent(noteDetail.content);

          // Structure the output — use plain text instead of raw HTML
          const output: Record<string, any> = {
            id: noteDetail.id,
            title: noteDetail.title,
            summary: noteDetail.summary,
            component: noteDetail.component || null,
            componentText: noteDetail.componentText || null,
            priority: noteDetail.priority || null,
            category: noteDetail.category || null,
            version: noteDetail.version != null ? String(noteDetail.version) : null,
            status: noteDetail.status || null,
            releaseDate: noteDetail.releaseDate,
            language: noteDetail.language,
            url: noteDetail.url,
            content: parsed.plainText || noteDetail.content
          };

          // Add enriched metadata only when present
          if (noteDetail.validity?.length) output.validity = noteDetail.validity;
          if (noteDetail.supportPackages?.length) output.supportPackages = noteDetail.supportPackages;
          if (noteDetail.supportPackagePatches?.length) output.supportPackagePatches = noteDetail.supportPackagePatches;
          if (noteDetail.references) output.references = noteDetail.references;
          if (noteDetail.prerequisites?.length) output.prerequisites = noteDetail.prerequisites;
          if (noteDetail.sideEffects) output.sideEffects = noteDetail.sideEffects;
          if (noteDetail.correctionsInfo) output.correctionsInfo = noteDetail.correctionsInfo;
          if (noteDetail.correctionsSummary?.length) output.correctionsSummary = noteDetail.correctionsSummary;
          if ((noteDetail as any).correctionDetails?.length) output.correctionDetails = (noteDetail as any).correctionDetails;
          if (noteDetail.manualActions) output.manualActions = noteDetail.manualActions;
          if (noteDetail.attachments?.length) output.attachments = noteDetail.attachments;
          if (noteDetail.downloadUrl) output.downloadUrl = noteDetail.downloadUrl;

          // Format display text
          let resultText = `**SAP Note ${output.id} - ${output.title}**\n\n`;
          resultText += `Component: ${output.componentText || output.component || 'Not specified'} | `;
          resultText += `Priority: ${output.priority || 'Not specified'} | `;
          resultText += `Category: ${output.category || 'Not specified'} | `;
          resultText += `Released: ${output.releaseDate}`;
          if (output.version) resultText += ` | Version: ${output.version}`;
          resultText += `\nURL: ${output.url}\n\n`;
          resultText += output.content + '\n';

          // Append enriched metadata summary
          if (output.validity?.length) {
            resultText += `\n**Validity:** ${output.validity.map((v: any) => `${v.softwareComponent} ${v.versionFrom}-${v.versionTo}`).join(', ')}\n`;
          }
          if (output.correctionsInfo) {
            const ci = output.correctionsInfo;
            resultText += `\n**Corrections:** ${ci.totalCorrections ?? '?'} corrections, ${ci.totalManualActivities ?? 0} manual activities, ${ci.totalPrerequisites ?? 0} prerequisites\n`;
          }
          if (output.prerequisites?.length) {
            resultText += `\n**Prerequisites:** ${output.prerequisites.map((p: any) => `Note ${p.noteNumber}`).join(', ')}\n`;
          }
          if (output.correctionDetails?.length) {
            resultText += `\n**Correction Details (${output.correctionDetails.length} entries):**\n`;
            for (const cd of output.correctionDetails) {
              resultText += `  • ${cd.softwareComponent} ${cd.versionFrom}-${cd.versionTo}`;
              if (cd.objects?.length) {
                resultText += ` — ${cd.objects.length} objects (${cd.objects.slice(0, 3).map((o: any) => `${o.objectType} ${o.objectName}`).join(', ')}${cd.objects.length > 3 ? '...' : ''})`;
              }
              resultText += '\n';
            }
          }

          logger.info(`✅ [fetch] Successfully retrieved note ${id}`);

          return {
            content: [{ type: 'text', text: resultText }],
            structuredContent: output
          };

        } catch (error) {
          logger.error(`❌ Note retrieval failed for ${id}:`, error);
          const errorMessage = error instanceof Error ? error.message : 'Unknown retrieval error';

          return {
            content: [{
              type: 'text',
              text: `Failed to retrieve SAP Note ${id}: ${errorMessage}`
            }],
            isError: true
          };
        }
      }
    );

    registerSupportPackageTool(this.mcpServer, this.sapNotesClient, fn => this.withAuthRetry(fn));

    this.mcpServer.registerTool(
      'fetch_attachment',
      {
        title: 'Download SAP Note Attachment',
        description: SAP_NOTE_ATTACHMENT_DESCRIPTION,
        inputSchema: NoteAttachmentInputMcpSchema,
        outputSchema: NoteAttachmentOutputMcpSchema,
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true }
      },
      async ({ url, outputDir, filename, extractText, maxChars }) => {
        logger.info('Downloading SAP Note attachment');

        try {
          validateAttachmentUrl(url);
          const requestedDir = outputDir?.trim() ? resolve(outputDir.trim()) : undefined;
          if (requestedDir && !statSync(requestedDir, { throwIfNoEntry: false })?.isDirectory()) {
            throw new Error(`Output directory does not exist or is not a directory: ${requestedDir}`);
          }
          const { body, contentType, bytes, suggestedFilename } = await this.withAuthRetry(token =>
            this.sapNotesClient.fetchAttachment(url, token)
          );

          // Name precedence: caller > server Content-Disposition > URL path.
          // The URL path is frequently a generic endpoint name (for example
          // "attachment.htm"), so preferring it would save a PDF as .htm.
          let fromUrl = new URL(url).pathname.split('/').pop() || 'attachment';
          try { fromUrl = decodeURIComponent(fromUrl); } catch { /* Keep literal or legacy percent escapes. */ }
          const chosen = filename?.trim() || suggestedFilename?.trim() || fromUrl;
          // Never let a supplied name escape the target directory.
          const safeName = basename(chosen.replace(/\\/g, '/')).replace(/[<>:"|?*\x00-\x1f]/g, '_');
          if (!safeName || safeName === '.' || safeName === '..') throw new Error('Invalid attachment filename');

          const privateTemp = !requestedDir;
          const dir = requestedDir ?? await mkdtemp(join(tmpdir(), 'sap-note-attachment-'));

          const target = join(dir, safeName);
          try {
            // Exclusive creation prevents overwrites, including existing symlinks.
            const file = await open(target, 'wx', 0o600);
            try {
              await file.writeFile(body);
              await file.close();
            } catch (error) {
              await file.close().catch(() => {});
              // Only this call's successfully opened file may be removed.
              await rm(target, { force: true });
              throw error;
            }
          } catch (error) {
            if (privateTemp) await rm(dir, { recursive: true, force: true });
            throw error;
          }

          const sha256 = createHash('sha256').update(body).digest('hex');
          const output: {
            path: string; filename: string; contentType: string; bytes: number; sha256: string;
            text?: string; pages?: number; textTruncated?: boolean; textError?: string;
          } = { path: target, filename: safeName, contentType, bytes, sha256 };

          logger.info(`✅ [fetch_attachment] Saved ${bytes} bytes to ${target}`);

          // Text extraction is best effort: the file is already saved, so a failure is reported, not thrown.
          const limit = maxChars ?? DEFAULT_ATTACHMENT_TEXT_CHARS;
          if (extractText) {
            try {
              const extracted = await extractAttachmentText(body, contentType, limit);
              if (extracted) {
                output.text = extracted.text;
                if (extracted.pages !== undefined) output.pages = extracted.pages;
                output.textTruncated = extracted.truncated;
              } else {
                output.textError = `Text extraction is not supported for ${contentType}`;
              }
            } catch {
              // Parser diagnostics may contain content from the attachment.
              output.textError = 'Text extraction failed. The downloaded file is still available on disk.';
              logger.warn(`⚠️ [fetch_attachment] ${output.textError}`);
            }
          }

          let text = `Saved attachment to ${target}\n` +
                     `  filename    : ${safeName}\n` +
                     `  content type: ${contentType}\n` +
                     `  size        : ${bytes.toLocaleString()} bytes\n` +
                     `  sha256      : ${sha256}`;
          if (output.pages !== undefined) text += `\n  pages       : ${output.pages}`;
          if (output.textError) text += `\n  text        : not extracted (${output.textError})`;
          if (output.text !== undefined) {
            if (output.textTruncated) text += `\n  text        : truncated at ${limit.toLocaleString()} characters (full file on disk)`;
            text += `\n\n${output.text}`;
          }

          return {
            content: [{ type: 'text', text }],
            structuredContent: output
          };

        } catch (error) {
          logger.error(`❌ Attachment download failed for ${url}:`, error);
          const errorMessage = error instanceof Error ? error.message : 'Unknown download error';

          return {
            content: [{
              type: 'text',
              text: `Failed to download attachment: ${errorMessage}`
            }],
            isError: true
          };
        }
      }
    );
  }

  /**
   * Start the MCP server with stdio transport
   */
  async start(): Promise<void> {
    logger.warn('🚀 Starting SAP Note MCP Server');
    
    try {
      // Create stdio transport
      const transport = new StdioServerTransport();
      
      // Connect server to transport
      await this.mcpServer.connect(transport);
      
      logger.warn('✅ MCP Server connected and ready');
      
    } catch (error) {
      logger.error('❌ Failed to start MCP server:', error);
      throw error;
    }
  }

  /**
   * Graceful shutdown
   */
  async shutdown(): Promise<void> {
    logger.info('Shutting down MCP server...');
    try {
      await this.authenticator.destroy();
      logger.info('Server shutdown completed');
    } catch (error) {
      logger.error('Error during shutdown:', error);
    }
  }
}

// Start server if this file is run directly (ESM-safe, cross-platform).
// npm invokes package bins through a symlink, so compare canonical paths.
function isDirectRun(): boolean {
  try {
    const thisFile = realpathSync(fileURLToPath(import.meta.url));
    const invoked = process.argv[1] ? realpathSync(resolve(process.argv[1])) : '';
    return thisFile === invoked;
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  const server = new SapNoteMcpServer();
  
  // Handle process termination gracefully
  process.on('SIGINT', () => server.shutdown().then(() => process.exit(0)));
  process.on('SIGTERM', () => server.shutdown().then(() => process.exit(0)));
  
  server.start().catch((error) => {
    logger.error('Failed to start server:', error);
    process.exit(1);
  });
}

export { SapNoteMcpServer };
