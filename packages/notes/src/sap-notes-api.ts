import { directResult, parseSearchPage } from './search-results.js';
import type { ServerConfig } from './types.js';
import { logger } from './logger.js';
import { existsSync } from 'fs';
import { chromium, type Browser, type BrowserContextOptions, type Page } from 'playwright';

export interface SapNoteResult {
  id: string;
  title: string;
  summary: string;
  language: string;
  releaseDate: string;
  component?: string;
  url: string;
}

export interface SapNoteSearchResponse {
  results: SapNoteResult[];
  totalResults: number;
  skippedResults?: number;
  query: string;
}

export interface SapNoteReference {
  noteNumber: string;
  title: string;
  noteType?: string;
}

export interface SapNoteValidity {
  softwareComponent: string;
  versionFrom: string;
  versionTo: string;
}

export interface SapNoteSupportPackage {
  softwareComponent: string;
  name: string;
  level?: string;
}

export interface SapNoteCorrectionSummary {
  softwareComponent: string;
  pakId: string;
  count?: number;
}

export interface SapNoteDetail {
  id: string;
  title: string;
  summary: string;
  content: string;
  language: string;
  releaseDate: string;
  component?: string;
  componentText?: string;
  priority?: string;
  category?: string;
  version?: string;
  status?: string;
  url: string;
  // Enriched metadata from Detail API
  validity?: SapNoteValidity[];
  supportPackages?: SapNoteSupportPackage[];
  supportPackagePatches?: SapNoteSupportPackage[];
  references?: {
    referencedBy?: SapNoteReference[];
    referencesTo?: SapNoteReference[];
  };
  prerequisites?: SapNoteReference[];
  sideEffects?: {
    causing?: SapNoteReference[];
    solving?: SapNoteReference[];
  };
  correctionsSummary?: SapNoteCorrectionSummary[];
  manualActions?: string;
  correctionsInfo?: {
    totalCorrections?: number;
    totalManualActivities?: number;
    totalPrerequisites?: number;
  };
  attachments?: Array<{ filename: string; url?: string }>;
  downloadUrl?: string;
}

/**
 * SAP Notes API Client - Uses Coveo Search API
 * SAP uses Coveo as their search infrastructure for SAP Notes
 */
export class SapNotesApiClient {
  private config: ServerConfig;
  private baseUrl = 'https://launchpad.support.sap.com';
  private rawNotesUrl = 'https://me.sap.com/backend/raw/sapnotes';
  private coveoSearchUrl = 'https://sapamericaproductiontyfzmfz0.org.coveo.com/rest/search/v2';
  private coveoOrgId = 'sapamericaproductiontyfzmfz0';
  
  // Persistent browser session to avoid session cookie expiration
  private browser: Browser | null = null;
  private browserContext: any = null;
  private browserLastUsed: number = 0;
  private readonly BROWSER_IDLE_TIMEOUT = 5 * 60 * 1000; // Close browser after 5 minutes idle

  // Coveo token cache (tokens are valid ~15-30 min)
  private coveoTokenCache: { token: string; expiresAt: number } | null = null;
  private readonly COVEO_TOKEN_TTL = 14 * 60 * 1000; // Cache for 14 minutes (conservative)

  constructor(config: ServerConfig) {
    this.config = config;
  }

  /**
   * Search for SAP Notes using the Coveo Search API
   */
  async searchNotes(query: string, token: string, maxResults: number = 10): Promise<SapNoteSearchResponse> {
    logger.info(`🔍 Searching SAP Notes for: "${query}"`);
    logger.debug(`📊 Search parameters: query="${query}", maxResults=${maxResults}`);

    const requested = query.trim();
    const byId = /^\d{5,10}$/.test(requested);
    let failure: unknown;
    try {
      const coveoToken = await this.getCoveoToken(token);
      // Build Coveo search request
      const searchUrl = `${this.coveoSearchUrl}?organizationId=${this.coveoOrgId}`;
      logger.debug(`🌐 Coveo Search URL: ${searchUrl}`);

      const searchBody = this.buildCoveoSearchBody(query, maxResults);
      logger.debug(`📤 Coveo Search Body: ${JSON.stringify(searchBody, null, 2).substring(0, 500)}...`);

      const response = await fetch(searchUrl, {
        method: 'POST',
        headers: {
          'accept': '*/*',
          'accept-language': 'en-US,en;q=0.9',
          'authorization': `Bearer ${coveoToken}`,
          'content-type': 'application/json',
          'cookie': token,
          'referer': 'https://me.sap.com/',
          'origin': 'https://me.sap.com'
        },
        body: JSON.stringify(searchBody)
      });

      logger.debug(`📊 Coveo Response: ${response.status} ${response.statusText}`);
      if (!response.ok) throw new Error(`Coveo API returned HTTP ${response.status}.`);
      const page = parseSearchPage(await response.json(), query);
      if (page.results.length || !byId) return page;
    } catch (error) {
      failure = error;
    }

    // Only a user-supplied number permits a direct lookup after a failed
    // search or an empty first page. Keep auth errors visible to withAuthRetry.
    if (byId) {
      try {
        const note = await this.getNote(requested, token);
        if (note) return { results: [directResult(requested, note)], totalResults: 1, query };
        if (!failure) return { results: [], totalResults: 0, query };
      } catch (error) {
        failure = error;
      }
    }
    const reason = failure instanceof Error ? failure.message : 'Invalid search response.';
    throw new Error(`Search temporarily unavailable: ${reason} Try sap_note_fetch with a known SAP Note ID.`);
  }

  /**
   * Get a specific SAP Note by ID
   */
  async getNote(noteId: string, token: string): Promise<SapNoteDetail | null> {
    logger.info(`📄 Fetching SAP Note: ${noteId}`);
    const failures: string[] = [];

    try {
      // Try Playwright-based raw notes API first (most likely to get actual content)
      try {
        logger.info(`🎭 Trying Playwright approach for note ${noteId}`);
        const note = await this.getNoteWithPlaywright(noteId, token);
        if (note) {
          logger.info(`✅ Retrieved SAP Note ${noteId} via Playwright`);
          return note;
        }
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        if (errorMessage.includes('SESSION_EXPIRED')) {
          // Do NOT fall back: the HTTP fallbacks would hit the same dead session
          // and return a useless stub. Let withAuthRetry() re-login and retry.
          throw error;
        }
        failures.push(`playwright: ${errorMessage}`);
        logger.warn(`⚠️ Playwright approach failed: ${errorMessage}, trying HTTP fallbacks`);
      }

      // Try the raw notes API with HTTP (might get redirects)
      try {
        const rawResponse = await this.makeRawRequest(`/Detail?q=${noteId}&t=E&isVTEnabled=false`, token);
        if (rawResponse.ok) {
          const note = await this.parseRawNoteDetail(rawResponse, noteId);
          if (note) {
            logger.info(`✅ Retrieved SAP Note ${noteId} via raw HTTP API`);
            return note;
          }
        }
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        if (errorMessage.includes('SESSION_EXPIRED')) throw error;
        failures.push(`raw API: ${errorMessage}`);
        logger.debug(`Raw notes HTTP API failed: ${errorMessage}, trying OData fallbacks`);
      }

      // Fallback to OData endpoints
      const fallbackEndpoints = [
        `/services/odata/svt/snogwscorr/Notes('${noteId}')?$format=json`,
        `/services/odata/svt/snogwscorr/KnowledgeBaseEntries?$filter=SapNote eq '${noteId}'&$format=json`,
        `/support/notes/${noteId}` // HTML fallback
      ];

      for (const endpoint of fallbackEndpoints) {
        try {
          const response = await this.makeRequest(endpoint, token);
          const note = await this.parseNoteResponse(response, noteId);
          if (note) {
            logger.info(`✅ Retrieved SAP Note ${noteId} via fallback`);
            return note;
          }
        } catch (error) {
          const errorMessage = error instanceof Error ? error.message : String(error);
          if (errorMessage.includes('SESSION_EXPIRED')) throw error;
          failures.push(`${endpoint}: ${errorMessage}`);
          logger.warn(`⚠️ Endpoint ${endpoint} failed: ${errorMessage}`);
        }
      }

      if (failures.length > 0) {
        // Every retrieval path broke — surface WHY instead of pretending the
        // note does not exist (or worse, returning a content-free stub).
        throw new Error(`all retrieval paths failed: ${failures.join(' | ')}`);
      }
      logger.warn(`❌ SAP Note ${noteId} not found`);
      return null;

    } catch (error) {
      logger.error(`❌ Failed to get SAP Note ${noteId}:`, error);
      const errorMessage = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to get SAP Note ${noteId}: ${errorMessage}`);
    }
  }

  /**
   * Health check for the SAP Notes API
   */
  async healthCheck(token: string): Promise<boolean> {
    try {
      const response = await this.makeRequest('/services/odata/svt/snogwscorr/$metadata', token);
      return response.ok;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.warn('SAP Notes API health check failed:', errorMessage);
      return false;
    }
  }

  /**
   * Fetch detailed correction instructions for a note via the CorrIns OData service.
   * Uses the snogwscorrins OData V2 service on me.sap.com.
   * Returns an array of correction entries with affected ABAP objects and prerequisites.
   * This is an optional enrichment — failures are non-fatal.
   */
  async getCorrectionDetails(
    noteId: string,
    correctionsSummary: SapNoteCorrectionSummary[],
    token: string
  ): Promise<any[]> {
    logger.info(`🔧 Fetching correction details for note ${noteId} (${correctionsSummary.length} components)`);

    const allCorrections: any[] = [];
    const paddedNoteId = noteId.padStart(10, '0');

    for (const summary of correctionsSummary) {
      const pakId = summary.pakId;
      if (!pakId) {
        logger.debug(`Skipping correction for ${summary.softwareComponent} — no pakId`);
        continue;
      }

      try {
        // Fetch correction instructions list for this software component
        const corrInsEntries = await this.fetchCorrInsSet(paddedNoteId, pakId, token);
        if (!corrInsEntries || corrInsEntries.length === 0) {
          logger.debug(`No correction entries found for PakId=${pakId}`);
          continue;
        }

        // For each correction instruction, fetch TADIR (objects) and Prerequisites
        for (const entry of corrInsEntries) {
          const correction: any = {
            softwareComponent: entry.Name || summary.softwareComponent,
            versionFrom: entry.VerFrom || '',
            versionTo: entry.VerTo || '',
            sapNotesNumber: entry.SapNotesNumber || noteId,
            sapNotesTitle: entry.SapNotesTitle || '',
          };

          // Fetch TADIR (affected objects) — optional, may fail
          try {
            const tadirEntries = await this.fetchCorrInsNavigation(entry, 'TADIR', token);
            if (tadirEntries && tadirEntries.length > 0) {
              correction.objects = tadirEntries.map((t: any) => ({
                objectName: t.ObjName || '',
                objectType: t.ObjType || '',
              })).filter((o: any) => o.objectName);
            }
          } catch (tadirErr) {
            logger.debug(`TADIR fetch failed for correction ${entry.Aleid}: ${tadirErr}`);
          }

          // Fetch Prerequisites — optional, may fail
          try {
            const preEntries = await this.fetchCorrInsNavigation(entry, 'Prerequisite', token);
            if (preEntries && preEntries.length > 0) {
              correction.prerequisites = preEntries.map((p: any) => ({
                noteNumber: p.SapNotesNumber || '',
                title: p.Title || '',
              })).filter((p: any) => p.noteNumber);
            }
          } catch (preErr) {
            logger.debug(`Prerequisite fetch failed for correction ${entry.Aleid}: ${preErr}`);
          }

          allCorrections.push(correction);
        }
      } catch (compError) {
        logger.warn(`⚠️ Correction fetch failed for PakId=${pakId} (non-fatal): ${compError instanceof Error ? compError.message : String(compError)}`);
      }
    }

    logger.info(`🔧 Fetched ${allCorrections.length} correction entries for note ${noteId}`);
    return allCorrections;
  }

  /**
   * Fetch CorrInsSet entries for a note + software component from the OData service.
   */
  private async fetchCorrInsSet(paddedNoteId: string, pakId: string, token: string): Promise<any[]> {
    const odataUrl = `https://me.sap.com/backend/raw/core/W7LegacyProxyVerticle/odata/svt/snogwscorrins/CorrInsSet?$filter=SapNotesNumber eq '${paddedNoteId}' and PakId eq '${pakId}'&$format=json`;

    const cookies = await this.formatCookiesForAPI(token);
    const response = await fetch(odataUrl, {
      method: 'GET',
      headers: {
        'Accept': 'application/json',
        'Cookie': cookies,
        'Referer': 'https://me.sap.com/',
        'Origin': 'https://me.sap.com',
      },
    });

    if (!response.ok) {
      throw new Error(`CorrInsSet HTTP ${response.status}: ${response.statusText}`);
    }

    const json = await response.json();
    return json?.d?.results || [];
  }

  /**
   * Fetch a navigation property (TADIR or Prerequisite) for a specific CorrIns entry.
   */
  private async fetchCorrInsNavigation(entry: any, navProperty: string, token: string): Promise<any[]> {
    // Build the entity key from the CorrIns entry
    const keyParts = [
      `Aleid='${entry.Aleid}'`,
      `PakId='${entry.PakId}'`,
      `Insta='${entry.Insta}'`,
      `Vernr='${entry.Vernr}'`,
      `Name='${entry.Name}'`,
      `VerFrom='${entry.VerFrom}'`,
      `VerTo='${entry.VerTo}'`,
    ].join(',');

    const odataUrl = `https://me.sap.com/backend/raw/core/W7LegacyProxyVerticle/odata/svt/snogwscorrins/CorrInsSet(${keyParts})/${navProperty}?$format=json`;

    const cookies = await this.formatCookiesForAPI(token);
    const response = await fetch(odataUrl, {
      method: 'GET',
      headers: {
        'Accept': 'application/json',
        'Cookie': cookies,
        'Referer': 'https://me.sap.com/',
        'Origin': 'https://me.sap.com',
      },
    });

    if (!response.ok) {
      throw new Error(`${navProperty} HTTP ${response.status}: ${response.statusText}`);
    }

    const json = await response.json();
    // Navigation property might return results array or a single entity
    if (json?.d?.results) return json.d.results;
    if (json?.d) return [json.d];
    return [];
  }

  /**
   * Format cookies from cache for direct API calls
   * Ensures proper cookie format for fetch requests
   */
  private async formatCookiesForAPI(sapToken: string): Promise<string> {
    logger.debug(`🔍 ENHANCED DEBUG: Cookie formatting analysis:`);
    logger.debug(`   📊 Input token length: ${sapToken.length}`);
    logger.debug(`   🔧 Contains '=': ${sapToken.includes('=')}`);
    logger.debug(`   📄 First 50 chars: ${sapToken.substring(0, 50)}...`);
    
    // If sapToken is already in proper cookie format (contains '='), use as-is
    if (sapToken.includes('=')) {
      const cookieCount = (sapToken.match(/=/g) || []).length;
      logger.debug(`   ✅ Using input token as-is (${cookieCount} cookies detected)`);
      return sapToken;
    }
    
    // Otherwise, try to get cookies from cache and format them
    try {
      logger.debug(`   🔍 Token not in cookie format, checking cache...`);
      const cookies = await this.getCachedCookies();
      if (cookies.length > 0) {
        const formattedString = cookies.map(cookie => `${cookie.name}=${cookie.value}`).join('; ');
        logger.debug(`   ✅ Formatted ${cookies.length} cookies from cache`);
        logger.debug(`   🔧 Key cookies: ${cookies.slice(0, 3).map(c => c.name).join(', ')}...`);
        logger.debug(`   📊 Formatted length: ${formattedString.length}`);
        return formattedString;
      } else {
        logger.debug(`   ⚠️ No cached cookies available`);
      }
    } catch (e) {
      logger.debug(`   ❌ Could not get cached cookies: ${e instanceof Error ? e.message : String(e)}`);
    }
    
    logger.debug(`   📄 Returning input token unchanged`);
    return sapToken;
  }

  /**
   * Get Coveo bearer token using direct API calls (faster, more reliable)
   * Based on network analysis - makes the exact same calls as the browser
   */
  private async getCoveoTokenDirect(sapToken: string): Promise<string> {
    logger.info('🚀 Attempting direct Coveo token API approach');

    // Get cookies filtered for me.sap.com domain only
    const meSapCookies = await this.getCookiesForDomain('me.sap.com');

    if (meSapCookies.length === 0) {
      // Fall back to token string
      const formattedCookies = await this.formatCookiesForAPI(sapToken);
      if (!formattedCookies || formattedCookies.length < 50) {
        throw new Error('No valid cookies available for direct API');
      }
    }

    const formattedCookies = meSapCookies.length > 0
      ? meSapCookies.map(c => `${c.name}=${c.value}`).join('; ')
      : await this.formatCookiesForAPI(sapToken);

    logger.debug(`Direct API: using ${meSapCookies.length} domain-filtered cookies`);

    // Common headers based on network analysis
    const commonHeaders: Record<string, string> = {
      'Accept': 'application/json, text/javascript, */*; q=0.01',
      'Accept-Language': 'en-US,en;q=0.9',
      'X-Requested-With': 'XMLHttpRequest',
      'Referer': 'https://me.sap.com/',
      'Origin': 'https://me.sap.com',
      'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36',
      'Cookie': formattedCookies
    };

    // Add CSRF token from cookies if available
    const csrfCookie = meSapCookies.find(c => c.name.toLowerCase().includes('csrf') || c.name.toLowerCase().includes('xsrf'));
    if (csrfCookie) {
      commonHeaders['X-Csrf-Token'] = csrfCookie.value;
      commonHeaders['X-XSRF-TOKEN'] = csrfCookie.value;
      logger.debug(`Added CSRF token header from cookie: ${csrfCookie.name}`);
    }

    try {
      // Step 1: Initialize Coveo application first (required prerequisite)
      logger.debug('Step 1: Initializing Coveo application...');
      const appResponse = await fetch('https://me.sap.com/backend/raw/core/Applications/coveo', {
        method: 'GET',
        headers: commonHeaders,
        redirect: 'follow'
      });

      // Enhanced error logging
      if (!appResponse.ok) {
        let errorBody = '';
        try {
          errorBody = await appResponse.text();
        } catch (e) {
          errorBody = 'Could not read error body';
        }
        
        logger.debug(`❌ Direct API Error Details:`);
        logger.debug(`   Status: ${appResponse.status} ${appResponse.statusText}`);
        logger.debug(`   Headers: ${JSON.stringify(Object.fromEntries(appResponse.headers.entries()))}`);
        logger.debug(`   Body: ${errorBody.substring(0, 200)}${errorBody.length > 200 ? '...' : ''}`);
        
        throw new Error(`Coveo app initialization failed: ${appResponse.status} ${appResponse.statusText}. Response: ${errorBody.substring(0, 100)}`);
      }

      const appData = await appResponse.json();
      logger.debug(`✅ Coveo app initialized: ${JSON.stringify(appData).substring(0, 100)}...`);

      // Step 2: Get Coveo token
      logger.debug('🔑 Step 2: Fetching Coveo token...');
      const tokenResponse = await fetch('https://me.sap.com/backend/raw/coveo/CoveoToken', {
        method: 'GET',
        headers: commonHeaders
      });

      if (!tokenResponse.ok) {
        throw new Error(`Coveo token request failed: ${tokenResponse.status} ${tokenResponse.statusText}`);
      }

      const tokenData = await tokenResponse.json();
      
      if (!tokenData.token) {
        throw new Error('Token not found in response');
      }

      logger.info(`✅ Direct API SUCCESS: Retrieved Coveo token (length: ${tokenData.token.length})`);
      return tokenData.token;

    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      logger.warn(`❌ Direct API failed: ${errorMsg}`);
      throw error;
    }
  }

  /**
   * Get Coveo bearer token from SAP authentication.
   * Uses cached token if available, otherwise fetches via direct API or Playwright fallback.
   */
  private async getCoveoToken(sapToken: string): Promise<string> {
    // Check cache first
    if (this.coveoTokenCache && Date.now() < this.coveoTokenCache.expiresAt) {
      logger.debug('Using cached Coveo token');
      return this.coveoTokenCache.token;
    }

    let token: string;

    // Method 1: Try direct API calls first (fastest)
    try {
      token = await this.getCoveoTokenDirect(sapToken);
    } catch (directError) {
      const directErrorMsg = directError instanceof Error ? directError.message : String(directError);
      logger.warn(`Direct Coveo API failed: ${directErrorMsg}, falling back to Playwright...`);

      // Method 2: Fallback to Playwright navigation
      token = await this.getCoveoTokenWithPlaywright(sapToken);
    }

    // Cache the token
    this.coveoTokenCache = {
      token,
      expiresAt: Date.now() + this.COVEO_TOKEN_TTL
    };

    return token;
  }

  /**
   * Get Coveo bearer token using Playwright navigation (fallback method)
   * The token is dynamically generated and embedded in the SAP search page
   */
  private async getCoveoTokenWithPlaywright(sapToken: string): Promise<string> {
    logger.debug('Fetching Coveo bearer token via Playwright');

    let page!: Page;

    try {
      // Use shared persistent browser (handles launch, cookies, idle timeout)
      await this.ensurePersistentBrowser(sapToken);

      page = await this.browserContext!.newPage();

      // Set up response listener to detect redirects to login pages
      let wasRedirectedToLogin = false;
      page.on('response', (response) => {
        const url = response.url();
        if (url.includes('authentication.') || url.includes('saml/login') || url.includes('accounts.sap.com/saml2/idp/sso')) {
          wasRedirectedToLogin = true;
          logger.warn(`⚠️ Detected redirect to authentication page: ${url.substring(0, 80)}...`);
        }
      });

      // Intercept network requests to capture the Coveo token
      let coveoToken: string | null = null;
      
      // Enhanced token capture - monitor both Coveo API calls AND token endpoint
      page.on('request', (request) => {
        const authHeader = request.headers()['authorization'];
        if (authHeader && request.url().includes('coveo.com')) {
          logger.debug(`📡 Coveo request: ${request.url().substring(0, 80)}`);
          logger.debug(`🔑 Auth header: ${authHeader.substring(0, 50)}...`);
          if (authHeader.startsWith('Bearer ')) {
            coveoToken = authHeader.replace('Bearer ', '');
            logger.debug(`🎯 CAPTURED Coveo token from request header (length: ${coveoToken.length})`);
          }
        }
      });

      // Also monitor the direct token endpoint responses with enhanced debugging
      page.on('response', async (response) => {
        if (response.url().includes('/backend/raw/coveo/CoveoToken')) {
          try {
            logger.debug(`🔍 ENHANCED DEBUG: Detected CoveoToken endpoint response`);
            logger.debug(`   📊 Status: ${response.status()} ${response.statusText()}`);
            logger.debug(`   🌐 URL: ${response.url()}`);
            const headersObj: Record<string, string> = {};
            for (const [key, value] of Object.entries(response.headers())) {
              headersObj[key] = value;
            }
            logger.debug(`   🔧 Headers: ${JSON.stringify(headersObj)}`);            
            
            if (response.ok()) {
              const responseText = await response.text();
              logger.debug(`   📄 Raw response body (first 200 chars): ${responseText.substring(0, 200)}...`);
              
              try {
                const tokenData = JSON.parse(responseText);
                logger.debug(`   🎯 Parsed JSON keys: ${Object.keys(tokenData).join(', ')}`);
                
                if (tokenData.token) {
                  coveoToken = tokenData.token;
                  logger.debug(`   ✅ SUCCESS: Token extracted (length: ${tokenData.token.length})`);
                  logger.debug(`   🔑 Token preview: ${tokenData.token.substring(0, 20)}...${tokenData.token.substring(tokenData.token.length - 20)}`);
                  
                  // Log additional metadata
                  if (tokenData.organizationId) {
                    logger.debug(`   🏢 Organization ID: ${tokenData.organizationId}`);
                  }
                  if (tokenData.clientId) {
                    logger.debug(`   👤 Client ID: ${tokenData.clientId}`);
                  }
                } else {
                  logger.debug(`   ❌ Token field missing from response`);
                }
              } catch (jsonError) {
                logger.debug(`   ❌ JSON parsing failed: ${jsonError instanceof Error ? jsonError.message : String(jsonError)}`);
                logger.debug(`   📄 Response was not valid JSON`);
              }
            } else {
              const errorText = await response.text();
              logger.debug(`   ❌ Error response body: ${errorText}`);
            }
          } catch (error) {
            logger.debug(`⚠️ Could not process CoveoToken response: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
        
        // Also log other potentially relevant backend calls for debugging
        if (response.url().includes('/backend/raw/') && response.url().includes('coveo')) {
          logger.debug(`🔍 Other Coveo-related call: ${response.status()} ${response.url()}`);
        }
      });

      // First, go to the home page to ensure we're fully authenticated
      logger.debug(`🌐 Navigating to SAP home page first...`);
      let response;
      
      try {
        response = await page.goto('https://me.sap.com/home', {
          waitUntil: 'load',  // Wait for page load
          timeout: 30000  // Reduce timeout to 30s
        });
        logger.debug(`📊 Home page loaded: ${response?.status()} - ${page.url().substring(0, 100)}...`);
      } catch (gotoError) {
        logger.warn(`⚠️ Home page navigation timeout/error, trying direct search page: ${gotoError instanceof Error ? gotoError.message : String(gotoError)}`);
        // Continue anyway - maybe direct navigation to search will work
      }

      // Check if we were redirected to login page
      const currentUrl = page.url();
      if (wasRedirectedToLogin || currentUrl.includes('authentication.') || currentUrl.includes('saml/login')) {
        logger.error('❌ Session expired or cookies invalid - redirected to login page');
        logger.error('💡 Please run fresh authentication to update cached cookies');
        throw new Error('SESSION_EXPIRED: redirected to login page - authentication required');
      }

      // Enhanced debugging for page state and timing
      logger.debug(`🔍 ENHANCED DEBUG: Current page analysis:`);
      logger.debug(`   📄 Title: "${await page.title()}"`);
      logger.debug(`   🌐 URL: ${page.url()}`);
      logger.debug(`   🍪 Cookies count: ${(await page.context().cookies()).length}`);
      
      // Check if token might already be available in page context
      const pageState = await page.evaluate(() => {
        return {
          hasWindow: typeof window !== 'undefined',
          hasCoveoInWindow: Object.keys(window).filter(k => k.toLowerCase().includes('cove')).length > 0,
          windowKeys: Object.keys(window).length,
          documentReady: document.readyState,
          locationHref: location.href,
          userAgent: navigator.userAgent
        };
      });
      
      logger.debug(`   🔧 Page context: ${JSON.stringify(pageState, null, 2)}`);
      
      // Wait for any initialization with enhanced timing logs
      logger.debug(`⏳ ENHANCED DEBUG: Waiting for page initialization...`);
      await page.waitForTimeout(2000);
      
      // Navigate directly to a search page that will trigger the CoveoToken endpoint
      // Based on Docker logs, this endpoint gets called during home page initialization
      logger.debug(`🎯 ENHANCED DEBUG: Looking for Coveo token in current page context...`);
      
      // The token endpoint might already have been called during home page load
      // If not, navigate to search page to trigger it
      if (!coveoToken) {
        const searchParams = JSON.stringify({
          q: 'mm22',  // Use actual search term that works
          tab: 'All',
          f: { documenttype: ['SAP Note'] }
        });
        const searchPageUrl = `https://me.sap.com/knowledge/search/${encodeURIComponent(searchParams)}`;
        logger.debug(`🌐 Navigating to knowledge search to trigger CoveoToken: ${searchPageUrl.substring(0, 100)}...`);

        try {
          response = await page.goto(searchPageUrl, {
            waitUntil: 'networkidle',  // Wait for network to settle
            timeout: 45000  // Increase timeout for Docker
          });
          logger.debug(`📊 Search page loaded: ${response?.status()} - ${page.url().substring(0, 100)}...`);
        } catch (searchGotoError) {
          logger.warn(`⚠️ Search page navigation had issues: ${searchGotoError instanceof Error ? searchGotoError.message : String(searchGotoError)}`);
          // Continue anyway - token might have been captured already
        }

        // Give more time for all network requests to complete (especially in Docker)
        logger.debug(`⏳ Waiting for network activity and token generation...`);
        await page.waitForTimeout(5000);
      }
      
      logger.debug(`🔍 Final token capture status: ${coveoToken ? 'YES' : 'NO'}`);

      // Try direct API calls from within the browser context (hybrid approach)
      if (!coveoToken) {
        logger.debug('🔧 Attempting hybrid approach: direct API calls from browser context');
        
        try {
          const browserToken = await page.evaluate(async () => {
            try {
              console.log('🔧 Browser Context: Starting direct API calls...');
              
              // Step 1: Initialize Coveo application
              console.log('📋 Browser Context: Calling /backend/raw/core/Applications/coveo...');
              const appResponse = await fetch('/backend/raw/core/Applications/coveo', {
                method: 'GET',
                headers: {
                  'Accept': 'application/json, text/javascript, */*; q=0.01',
                  'X-Requested-With': 'XMLHttpRequest'
                },
                credentials: 'include'
              });
              
              console.log(`📊 Browser Context: App response - ${appResponse.status} ${appResponse.statusText}`);
              
              if (appResponse.ok) {
                const appData = await appResponse.json();
                console.log(`✅ Browser Context: App initialized - ${JSON.stringify(appData).substring(0, 100)}...`);
                
                // Step 2: Get Coveo token
                console.log('🔑 Browser Context: Calling /backend/raw/coveo/CoveoToken...');
                const tokenResponse = await fetch('/backend/raw/coveo/CoveoToken', {
                  method: 'GET', 
                  headers: {
                    'Accept': 'application/json, text/javascript, */*; q=0.01',
                    'X-Requested-With': 'XMLHttpRequest'
                  },
                  credentials: 'include'
                });
                
                console.log(`📊 Browser Context: Token response - ${tokenResponse.status} ${tokenResponse.statusText}`);
                
                if (tokenResponse.ok) {
                  const tokenData = await tokenResponse.json();
                  console.log(`🎯 Browser Context: Token data keys - ${Object.keys(tokenData).join(', ')}`);
                  console.log(`🔑 Browser Context: Token found - ${tokenData.token ? 'YES' : 'NO'} (length: ${tokenData.token?.length || 0})`);
                  return tokenData.token || null;
                } else {
                  const errorText = await tokenResponse.text();
                  console.log(`❌ Browser Context: Token request failed - ${errorText}`);
                }
              } else {
                const errorText = await appResponse.text();
                console.log(`❌ Browser Context: App request failed - ${errorText}`);
              }
              return null;
            } catch (error) {
              console.log(`❌ Browser Context: Exception - ${error instanceof Error ? error.message : String(error)}`);
              return null;
            }
          });
          
          if (browserToken) {
            coveoToken = browserToken;
            logger.debug(`🎯 CAPTURED Coveo token via browser context API (length: ${browserToken.length})`);
          } else {
            logger.debug('⚠️ Browser context API calls did not return token');
          }
        } catch (error) {
          logger.debug(`⚠️ Browser context API approach failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }

      // Fallback: Try to extract token from page JavaScript context
      if (!coveoToken) {
        logger.debug('🔍 Final fallback: Attempting to extract Coveo token from page JavaScript');
        
        const tokenData = await page.evaluate(() => {
          // Look for Coveo token in window object
          const win = window as any;
          const findings: any = {
            token: null,
            foundIn: null,
            windowKeys: Object.keys(win).filter(k => k.toLowerCase().includes('cove')).slice(0, 5)
          };
          
          // Common places where Coveo token might be stored
          if (win.coveoToken) {
            findings.token = win.coveoToken;
            findings.foundIn = 'window.coveoToken';
            return findings;
          }
          if (win.Coveo?.SearchEndpoint?.options?.accessToken) {
            findings.token = win.Coveo.SearchEndpoint.options.accessToken;
            findings.foundIn = 'window.Coveo.SearchEndpoint.options.accessToken';
            return findings;
          }
          if (win.__COVEO_TOKEN__) {
            findings.token = win.__COVEO_TOKEN__;
            findings.foundIn = 'window.__COVEO_TOKEN__';
            return findings;
          }
          
          // Try to find in localStorage
          try {
            const token = localStorage.getItem('coveo_token') || localStorage.getItem('coveoToken');
            if (token) {
              findings.token = token;
              findings.foundIn = 'localStorage';
              return findings;
            }
          } catch (e) {}
          
          // Try to find in sessionStorage
          try {
            const token = sessionStorage.getItem('coveo_token') || sessionStorage.getItem('coveoToken');
            if (token) {
              findings.token = token;
              findings.foundIn = 'sessionStorage';
              return findings;
            }
          } catch (e) {}
          
          return findings;
        });

        if (tokenData.token) {
          coveoToken = tokenData.token;
          logger.debug(`✅ Found Coveo token in: ${tokenData.foundIn}`);
        } else {
          logger.debug(`⚠️ Coveo token not found. Window keys with 'cove': ${tokenData.windowKeys.join(', ')}`);
        }
      }

      if (coveoToken) {
        logger.debug(`✅ Successfully extracted Coveo token (length: ${coveoToken.length})`);
        return coveoToken;
      }

      throw new Error('Unable to extract Coveo token from SAP search page');
      
    } catch (error) {
      logger.error('❌ Failed to get Coveo token:', error);
      
      // If session expired, throw special error and close browser to force re-auth
      if (error instanceof Error && (error.message.includes('SESSION_EXPIRED') || error.message.includes('Session expired'))) {
        logger.warn('🔄 Session expired detected - closing browser to force fresh authentication');
        if (this.browser) {
          await this.browser.close().catch(() => {});
          this.browser = null;
          this.browserContext = null;
        }
        throw new Error('SESSION_EXPIRED');
      }
      
      throw new Error(`Failed to get Coveo bearer token: ${error instanceof Error ? error.message : 'Unknown error'}`);
    } finally {
      // Only close the page, keep browser alive for session cookie persistence
      if (page) {
        await page.close().catch(() => {});
      }
      // DON'T close the browser - we need to keep session cookies alive
      // Browser will be closed after BROWSER_IDLE_TIMEOUT or on explicit cleanup
    }
  }
  
  /**
   * Cleanup method - call this when shutting down the server
   */
  async cleanup(): Promise<void> {
    if (this.browser) {
      logger.debug('🧹 Closing persistent browser session');
      await this.browser.close().catch(() => {});
      this.browser = null;
      this.browserContext = null;
    }
  }

  /**
   * Build Coveo search request body
   */
  private buildCoveoSearchBody(query: string, maxResults: number): any {
    return {
      locale: 'en-US',
      debug: false,
      tab: 'All',
      referrer: 'SAP for Me search interface',
      timezone: 'Europe/Berlin',
      q: query,
      enableQuerySyntax: false,
      searchHub: 'SAP for Me',
      sortCriteria: 'relevancy',
      numberOfResults: maxResults,
      firstResult: 0,
      fieldsToInclude: [
        'author', 'language', 'urihash', 'objecttype', 'collection', 'source',
        'permanentid', 'documenttype', 'date', 'mh_description', 'mh_id',
        'mh_product', 'mh_app_component', 'mh_alt_url', 'mh_category',
        'mh_revisions', 'mh_other_components', 'mh_all_hierarchical_component',
        'file_type', 'mh_priority'
      ],
      facets: [
        {
          field: 'documenttype',
          type: 'specific',
          currentValues: [
            { value: 'SAP Note', state: 'selected' }
          ],
          numberOfValues: 10
        }
      ],
      queryCorrection: {
        enabled: true,
        options: {
          automaticallyCorrect: 'never'
        }
      },
      enableDidYouMean: false
    };
  }

  /**
   * Make HTTP request to SAP API
   */
  private async makeRequest(endpoint: string, token: string): Promise<Response> {
    const url = `${this.baseUrl}${endpoint}`;
    
    logger.debug(`🌐 Making request to: ${url}`);

    const osUA = (() => {
      const platform = process.platform;
      if (platform === 'win32') return 'Windows NT 10.0; Win64; x64';
      if (platform === 'linux') return 'X11; Linux x86_64';
      return 'Macintosh; Intel Mac OS X 10_15_7';
    })();

    const headers: Record<string, string> = {
      'Cookie': token,
      'User-Agent': `Mozilla/5.0 (${osUA}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36`,
      'Accept': 'application/json, text/html, */*',
      'Accept-Language': 'en-US,en;q=0.9',
      'Cache-Control': 'no-cache',
      'Pragma': 'no-cache'
    };

    const response = await fetch(url, {
      method: 'GET',
      headers,
      redirect: 'follow' // Follow redirects to handle SAP authentication flow
    });

    logger.debug(`📊 Response: ${response.status} ${response.statusText}`);

    if (!response.ok && response.status !== 404) {
      const errorText = await response.text();
      throw new Error(`HTTP ${response.status}: ${errorText.substring(0, 200)}`);
    }

    return response;
  }


  /**
   * Parse note detail response
   */
  private async parseNoteResponse(response: Response, noteId: string): Promise<SapNoteDetail | null> {
    const responseText = await response.text();
    
    // Try JSON first
    try {
      const jsonData = JSON.parse(responseText);
      
      if (jsonData.d) {
        return this.mapToSapNoteDetail(jsonData.d, noteId);
      }
    } catch (jsonError) {
      // Try HTML parsing
      logger.debug('Note response is not JSON, attempting HTML parsing');
    }

    // Parse HTML for note details
    return this.parseHtmlForNoteDetail(responseText, noteId);
  }


  /**
   * Map OData result to our SapNoteDetail format
   */
  private mapToSapNoteDetail(item: any, noteId: string): SapNoteDetail {
    return {
      id: item.SapNote || item.Id || item.id || noteId,
      title: item.Title || item.title || 'Unknown Title',
      summary: item.Summary || item.summary || item.Description || 'No summary available',
      content: item.Content || item.content || item.Text || item.summary || 'Content not available',
      language: item.Language || item.language || 'EN',
      releaseDate: item.ReleaseDate || item.releaseDate || item.CreationDate || 'Unknown',
      component: item.Component || item.component,
      priority: item.Priority || item.priority,
      category: item.Category || item.category,
      url: `https://launchpad.support.sap.com/#/notes/${noteId}`
    };
  }


  /**
   * Parse HTML response to extract note details
   */
  private parseHtmlForNoteDetail(html: string, noteId: string): SapNoteDetail | null {
    const titleMatch = html.match(/<title>(.*?)<\/title>/i);
    const title = titleMatch ? titleMatch[1].trim() : '';
    const head = html.slice(0, 5000).toLowerCase();

    if (head.includes('accounts.sap.com') || /sign in|log on|logon/i.test(title) || head.includes('saml')) {
      throw new Error('SESSION_EXPIRED: HTML fallback received the sign-in page instead of note content');
    }
    // No extractable content is a failure, not a success with a stub —
    // returning a "please visit the URL" pseudo-note only hides the problem.
    logger.debug(`HTML fallback for note ${noteId} contained no extractable content (title: "${title}")`);
    return null;
  }

  /**
   * Make HTTP request to SAP Raw Notes API (me.sap.com)
   */
  private async makeRawRequest(endpoint: string, token: string): Promise<Response> {
    const url = `${this.rawNotesUrl}${endpoint}`;
    
    logger.debug(`🌐 Making raw request to: ${url}`);

    // Use browser-like headers (no XMLHttpRequest to avoid 401)
    const osUA2 = (() => {
      const platform = process.platform;
      if (platform === 'win32') return 'Windows NT 10.0; Win64; x64';
      if (platform === 'linux') return 'X11; Linux x86_64';
      return 'Macintosh; Intel Mac OS X 10_15_7';
    })();

    const headers: Record<string, string> = {
      'Cookie': token,
      'User-Agent': `Mozilla/5.0 (${osUA2}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36`,
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9',
      'Accept-Encoding': 'gzip, deflate, br',
      'Cache-Control': 'no-cache',
      'Pragma': 'no-cache',
      'Referer': 'https://me.sap.com/',
      'Sec-Fetch-Dest': 'document',
      'Sec-Fetch-Mode': 'navigate',
      'Sec-Fetch-Site': 'same-origin',
      'Upgrade-Insecure-Requests': '1'
    };

    const response = await fetch(url, {
      method: 'GET',
      headers,
      redirect: 'follow' // Follow redirects to get to actual content
    });

    logger.debug(`📊 Raw response: ${response.status} ${response.statusText} (${response.url})`);

    // For raw notes API, even redirects might be useful
    if (!response.ok && response.status !== 404 && response.status !== 302 && response.status !== 301) {
      const errorText = await response.text();
      throw new Error(`HTTP ${response.status}: ${errorText.substring(0, 200)}`);
    }

    return response;
  }


  /**
   * Parse raw note response for detailed note information
   */
  private async parseRawNoteDetail(response: Response, noteId: string): Promise<SapNoteDetail | null> {
    const responseText = await response.text();
    
    try {
      const jsonData = JSON.parse(responseText);
      
      // Check if we have a valid note response
      if (jsonData && (jsonData.SapNote || jsonData.id || jsonData.noteId)) {
        return {
          id: jsonData.SapNote || jsonData.id || jsonData.noteId || noteId,
          title: jsonData.Title || jsonData.title || jsonData.ShortText || `SAP Note ${noteId}`,
          summary: jsonData.Summary || jsonData.summary || jsonData.Abstract || jsonData.abstract || 'SAP Note details',
          content: jsonData.Content || jsonData.content || jsonData.Text || jsonData.LongText || jsonData.Html || 'Note content available at URL',
          language: jsonData.Language || jsonData.language || 'EN',
          releaseDate: jsonData.ReleaseDate || jsonData.releaseDate || jsonData.CreationDate || 'Unknown',
          component: jsonData.Component || jsonData.component,
          priority: jsonData.Priority || jsonData.priority,
          category: jsonData.Category || jsonData.category || jsonData.Type,
          url: `https://launchpad.support.sap.com/#/notes/${noteId}`
        };
      }
    } catch (jsonError) {
      logger.debug('Raw note response is not JSON, checking for HTML redirect/content');
    }

    // A login-redirect page here means our session is dead. Previously this
    // returned a "requires browser access" stub as a SUCCESSFUL result, which
    // masked the expiry from withAuthRetry() and made self-healing impossible.
    if (responseText.includes('fragmentAfterLogin') || responseText.includes('document.cookie')) {
      logger.warn('Raw notes API returned a login redirect - treating as expired session');
      throw new Error('SESSION_EXPIRED: SAP returned the sign-in redirect instead of note content');
    }

    // Fallback to HTML parsing
    return this.parseHtmlForNoteDetail(responseText, noteId);
  }

  /**
   * Extract enriched metadata from the SAP Note Detail API response.
   * All extraction is best-effort — if any section fails, the rest still proceeds.
   */
  private extractEnrichedMetadata(sapNote: any, detail: SapNoteDetail): void {
    // Validity (software component version ranges)
    try {
      const validityItems = sapNote.Validity?.Items;
      if (Array.isArray(validityItems) && validityItems.length > 0) {
        detail.validity = validityItems.map((item: any) => ({
          softwareComponent: item.Name?.value || item.SoftwareComponentID?.value || '',
          versionFrom: item.VersionFrom?.value || '',
          versionTo: item.VersionTo?.value || ''
        })).filter((v: SapNoteValidity) => v.softwareComponent);
      }
    } catch (e) { logger.debug(`Validity extraction skipped: ${e}`); }

    // Support Packages
    try {
      const spItems = sapNote.SupportPackage?.Items;
      if (Array.isArray(spItems) && spItems.length > 0) {
        detail.supportPackages = spItems.map((item: any) => ({
          softwareComponent: item.Name?.value || item.SoftwareComponentID?.value || '',
          name: item.SupportPackageName?.value || item.SPName?.value || '',
          level: item.Level?.value
        })).filter((sp: SapNoteSupportPackage) => sp.softwareComponent);
      }
    } catch (e) { logger.debug(`SupportPackage extraction skipped: ${e}`); }

    // Support Package Patches
    try {
      const sppItems = sapNote.SupportPackagePatch?.Items;
      if (Array.isArray(sppItems) && sppItems.length > 0) {
        detail.supportPackagePatches = sppItems.map((item: any) => ({
          softwareComponent: item.Name?.value || item.SoftwareComponentID?.value || '',
          name: item.SupportPackagePatchName?.value || item.SPPName?.value || '',
          level: item.Level?.value
        })).filter((sp: SapNoteSupportPackage) => sp.softwareComponent);
      }
    } catch (e) { logger.debug(`SupportPackagePatch extraction skipped: ${e}`); }

    // References (referencedBy + referencesTo)
    try {
      const refs: SapNoteDetail['references'] = {};
      const refTo = sapNote.References?.RefTo?.Items;
      if (Array.isArray(refTo) && refTo.length > 0) {
        refs.referencesTo = refTo.map((item: any) => ({
          noteNumber: item.SAPNoteNumber?.value || item.Number?.value || '',
          title: item.Title?.value || '',
          noteType: item.Type?.value
        })).filter((r: SapNoteReference) => r.noteNumber);
      }
      const refBy = sapNote.References?.RefBy?.Items;
      if (Array.isArray(refBy) && refBy.length > 0) {
        refs.referencedBy = refBy.map((item: any) => ({
          noteNumber: item.SAPNoteNumber?.value || item.Number?.value || '',
          title: item.Title?.value || '',
          noteType: item.Type?.value
        })).filter((r: SapNoteReference) => r.noteNumber);
      }
      if (refs.referencesTo || refs.referencedBy) {
        detail.references = refs;
      }
    } catch (e) { logger.debug(`References extraction skipped: ${e}`); }

    // Prerequisites
    try {
      const preItems = sapNote.Preconditions?.Items;
      if (Array.isArray(preItems) && preItems.length > 0) {
        detail.prerequisites = preItems.map((item: any) => ({
          noteNumber: item.SAPNoteNumber?.value || item.Number?.value || '',
          title: item.Title?.value || ''
        })).filter((p: SapNoteReference) => p.noteNumber);
      }
    } catch (e) { logger.debug(`Prerequisites extraction skipped: ${e}`); }

    // Side Effects
    try {
      const sideEffects: SapNoteDetail['sideEffects'] = {};
      const causing = sapNote.SideEffects?.SideEffectsCausing?.Items;
      if (Array.isArray(causing) && causing.length > 0) {
        sideEffects.causing = causing.map((item: any) => ({
          noteNumber: item.SAPNoteNumber?.value || item.Number?.value || '',
          title: item.Title?.value || ''
        })).filter((s: SapNoteReference) => s.noteNumber);
      }
      const solving = sapNote.SideEffects?.SideEffectsSolving?.Items;
      if (Array.isArray(solving) && solving.length > 0) {
        sideEffects.solving = solving.map((item: any) => ({
          noteNumber: item.SAPNoteNumber?.value || item.Number?.value || '',
          title: item.Title?.value || ''
        })).filter((s: SapNoteReference) => s.noteNumber);
      }
      if (sideEffects.causing || sideEffects.solving) {
        detail.sideEffects = sideEffects;
      }
    } catch (e) { logger.debug(`SideEffects extraction skipped: ${e}`); }

    // Correction Instructions summary (from Detail API — just the list, not the OData detail)
    try {
      const corrItems = sapNote.CorrectionInstructions?.Items;
      if (Array.isArray(corrItems) && corrItems.length > 0) {
        detail.correctionsSummary = corrItems.map((item: any) => ({
          softwareComponent: item.Name?.value || item.SoftwareComponentName?.value || '',
          pakId: item.URL?.value?.match(/corrins\/\d+\/(\d+)/)?.[1] || item.PakId?.value || '',
          count: item.Count?.value ? parseInt(item.Count.value, 10) : undefined
        })).filter((c: SapNoteCorrectionSummary) => c.softwareComponent);
      }
    } catch (e) { logger.debug(`CorrectionInstructions summary extraction skipped: ${e}`); }

    // Manual Actions
    try {
      const manualActions = sapNote.ManualActions?.value;
      if (manualActions && typeof manualActions === 'string' && manualActions.trim()) {
        detail.manualActions = manualActions;
      }
    } catch (e) { logger.debug(`ManualActions extraction skipped: ${e}`); }

    // Corrections Info (summary counts)
    try {
      const corrInfo = sapNote.CorrectionsInfo;
      if (corrInfo) {
        detail.correctionsInfo = {
          totalCorrections: corrInfo.TotalCorrections?.value ? parseInt(corrInfo.TotalCorrections.value, 10) : undefined,
          totalManualActivities: corrInfo.TotalManualActivities?.value ? parseInt(corrInfo.TotalManualActivities.value, 10) : undefined,
          totalPrerequisites: corrInfo.TotalPrerequisites?.value ? parseInt(corrInfo.TotalPrerequisites.value, 10) : undefined
        };
      }
    } catch (e) { logger.debug(`CorrectionsInfo extraction skipped: ${e}`); }

    // Attachments
    try {
      const attachItems = sapNote.Attachments?.Items;
      if (Array.isArray(attachItems) && attachItems.length > 0) {
        detail.attachments = attachItems.map((item: any) => ({
          filename: item.Filename?.value || item.Name?.value || 'unknown',
          url: item.URL?.value
        }));
      }
    } catch (e) { logger.debug(`Attachments extraction skipped: ${e}`); }

    // Download URL
    try {
      const downloadUrl = sapNote.Actions?.Download?.url;
      if (downloadUrl) {
        detail.downloadUrl = downloadUrl;
      }
    } catch (e) { logger.debug(`DownloadURL extraction skipped: ${e}`); }
  }

  private sanitizeCookiesForStorageState(cookies: any[]): Array<{
    name: string;
    value: string;
    domain: string;
    path: string;
    expires: number;
    httpOnly: boolean;
    secure: boolean;
    sameSite: 'Strict' | 'Lax' | 'None';
  }> {
    const validSameSite = new Set(['Strict', 'Lax', 'None']);
    const controlChars = /[\n\r\0]/;

    return cookies
      .filter(cookie => (
        cookie &&
        typeof cookie.name === 'string' &&
        typeof cookie.value === 'string' &&
        typeof cookie.domain === 'string' &&
        cookie.domain.length > 0 &&
        !controlChars.test(cookie.name) &&
        !controlChars.test(cookie.value)
      ))
      .map(cookie => {
        const sanitized: any = {
          name: cookie.name,
          value: cookie.value,
          domain: cookie.domain,
          path: typeof cookie.path === 'string' && cookie.path.length > 0 ? cookie.path : '/',
          expires: -1,
          httpOnly: false,
          secure: false,
          sameSite: 'Lax'
        };

        const expires = typeof cookie.expires === 'string' ? Number.parseFloat(cookie.expires) : cookie.expires;
        if (typeof expires === 'number' && Number.isFinite(expires)) {
          sanitized.expires = expires;
        }

        if (typeof cookie.httpOnly === 'boolean') sanitized.httpOnly = cookie.httpOnly;
        if (typeof cookie.secure === 'boolean') sanitized.secure = cookie.secure;

        const sameSite = typeof cookie.sameSite === 'string'
          ? cookie.sameSite.charAt(0).toUpperCase() + cookie.sameSite.slice(1).toLowerCase()
          : undefined;
        if (sameSite && validSameSite.has(sameSite)) {
          sanitized.sameSite = sameSite;
          if (sameSite === 'None') {
            sanitized.secure = true;
          }
        }

        return sanitized;
      });
  }

  private async buildStorageStateFromTokenCache(token: string): Promise<BrowserContextOptions['storageState'] | undefined> {
    const cachedCookies = await this.getCachedCookies();
    const sourceCookies = cachedCookies.length > 0 ? cachedCookies : this.parseCookiesFromToken(token);
    const cookies = this.sanitizeCookiesForStorageState(sourceCookies);

    if (cookies.length === 0) {
      return undefined;
    }

    logger.debug(`Prepared ${cookies.length} cookies for browser storage state`);
    return { cookies, origins: [] };
  }

  private isAuthenticationResponse(url: string, title: string, content: string): boolean {
    const lowerUrl = url.toLowerCase();
    const lowerTitle = title.toLowerCase();
    const lowerContent = content.slice(0, 5000).toLowerCase();

    return (
      lowerUrl.includes('accounts.sap.com') ||
      lowerUrl.includes('/login') ||
      lowerUrl.includes('saml') ||
      lowerUrl.includes('authentication.') ||
      lowerTitle.includes('sign in') ||
      lowerTitle.includes('login') ||
      lowerContent.includes('sign in') && lowerContent.includes('accounts.sap.com')
    );
  }

  private async savePersistentStorageState(): Promise<void> {
    if (!this.browserContext || !this.config.ssoStorageStateFile) return;

    try {
      const { dirname } = await import('path');
      const { mkdirSync } = await import('fs');
      mkdirSync(dirname(this.config.ssoStorageStateFile), { recursive: true });
      await this.browserContext.storageState({ path: this.config.ssoStorageStateFile });
      logger.debug(`Saved updated SAP SSO browser state to ${this.config.ssoStorageStateFile}`);
    } catch (error) {
      logger.warn(`Failed to save SAP SSO browser state: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Ensure the persistent browser is available and has cookies loaded.
   * Shared by Coveo token Playwright fallback and note retrieval.
   */
  private async ensurePersistentBrowser(token: string): Promise<void> {
    const now = Date.now();

    // Close idle browser
    if (this.browser && (now - this.browserLastUsed > this.BROWSER_IDLE_TIMEOUT)) {
      logger.debug('Closing idle persistent browser');
      await this.browser.close().catch(() => {});
      this.browser = null;
      this.browserContext = null;
    }

    if (this.browser && this.browser.isConnected()) {
      this.browserLastUsed = Date.now();
      return;
    }

    // Detect container environment
    const isDocker = process.env.DOCKER_ENV === 'true' ||
                    process.env.NODE_ENV === 'production' ||
                    !process.env.DISPLAY ||
                    !process.stdin.isTTY ||
                    process.env.CI === 'true';

    const forceHeadless = isDocker || process.platform === 'linux';
    const shouldUseHeadless = forceHeadless || !this.config.headful;

    this.browser = await chromium.launch({
      headless: shouldUseHeadless,
      args: [
        '--disable-dev-shm-usage',
        '--no-sandbox',
        '--disable-gpu',
        '--disable-features=VizDisplayCompositor',
        '--no-first-run',
        '--disable-background-timer-throttling',
        '--disable-backgrounding-occluded-windows',
        '--disable-renderer-backgrounding'
      ]
    });

    const contextOptions: BrowserContextOptions = {
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36'
    };

    const storageStateCandidates: Array<{
      source: string;
      storageState: Exclude<BrowserContextOptions['storageState'], undefined>;
    }> = [];

    if (this.config.ssoStorageStateFile && existsSync(this.config.ssoStorageStateFile)) {
      try {
        const { readFileSync } = await import('fs');
        const rawState = JSON.parse(readFileSync(this.config.ssoStorageStateFile, 'utf-8'));
        const rawCookies = Array.isArray(rawState.cookies) ? rawState.cookies : [];
        const sanitizedCookies = this.sanitizeCookiesForStorageState(rawCookies);

        if (sanitizedCookies.length > 0) {
          storageStateCandidates.push({
            source: 'shared SAP SSO browser state',
            storageState: {
              cookies: sanitizedCookies,
              origins: Array.isArray(rawState.origins) ? rawState.origins : []
            }
          });
          logger.info(`Loading shared SAP SSO browser state from ${this.config.ssoStorageStateFile} (${sanitizedCookies.length} cookies)`);
        } else {
          logger.warn('Shared SAP SSO browser state has no valid cookies, falling back to token cache');
        }
      } catch (readErr) {
        logger.warn(`Failed to read SSO storage state, falling back to token cache: ${readErr instanceof Error ? readErr.message : String(readErr)}`);
      }
    }

    const tokenCacheStorageState = await this.buildStorageStateFromTokenCache(token);
    if (tokenCacheStorageState) {
      storageStateCandidates.push({
        source: 'token cache',
        storageState: tokenCacheStorageState
      });
    }

    let activeStorageState = storageStateCandidates.shift();
    if (activeStorageState) {
      contextOptions.storageState = activeStorageState.storageState;
    }

    while (true) {
      try {
        this.browserContext = await this.browser.newContext(contextOptions);
        break;
      } catch (error) {
        if (!contextOptions.storageState) {
          throw error;
        }

        const errorMessage = error instanceof Error ? error.message : String(error);
        const nextStorageState = storageStateCandidates.shift();

        if (nextStorageState) {
          logger.warn(`Failed to create browser context with ${activeStorageState?.source || 'saved SAP state'}, retrying with ${nextStorageState.source}: ${errorMessage}`);
          contextOptions.storageState = nextStorageState.storageState;
          activeStorageState = nextStorageState;
          continue;
        }

        logger.warn(`Failed to create browser context with ${activeStorageState?.source || 'saved SAP state'}, retrying without it: ${errorMessage}`);
        delete contextOptions.storageState;
        activeStorageState = undefined;
      }
    }

    this.browserLastUsed = Date.now();
    logger.info('Persistent browser session created');
  }

  private async getNoteWithPlaywright(noteId: string, token: string): Promise<SapNoteDetail | null> {
    let page!: Page;

    try {
      // Reuse persistent browser instead of launching a new one each call
      await this.ensurePersistentBrowser(token);
      page = await this.browserContext!.newPage();

      // Navigate to the raw notes endpoint
      const rawUrl = `https://me.sap.com/backend/raw/sapnotes/Detail?q=${noteId}&t=E&isVTEnabled=false`;
      logger.debug(`🌐 Navigating to: ${rawUrl}`);

      const response = await page.goto(rawUrl, {
        waitUntil: 'domcontentloaded',
        timeout: 30000
      });

      if (!response || !response.ok()) {
        throw new Error(`HTTP ${response?.status()}: Failed to load page`);
      }

      // Wait a bit for any JavaScript to execute
      await page.waitForTimeout(2000);

      // Get page content and check what we received
      const content = await page.content();
      const pageTitle = await page.title();
      const currentUrl = page.url();
      
      logger.debug(`📄 Page loaded - Title: "${pageTitle}", URL: ${currentUrl}`);
      logger.debug(`📄 Content length: ${content.length} characters`);
      
      // Log first few lines of content for debugging
      const contentPreview = content.substring(0, 500);
      logger.debug(`📄 Content preview: ${contentPreview}`);

      if (this.isAuthenticationResponse(currentUrl, pageTitle, content)) {
        throw new Error('SESSION_EXPIRED: SAP returned the sign-in page instead of note content');
      }
      
      // Check if page contains JSON data in body text
      try {
        // First, try to get text content from body
        const bodyText = await page.locator('body').textContent();
        if (bodyText) {
          logger.debug(`📊 Body text length: ${bodyText.length}`);
          
          // Try to parse body text as JSON
          const trimmedBodyText = bodyText.trim();
                     if (trimmedBodyText.startsWith('{') && trimmedBodyText.endsWith('}')) {
             const jsonData = JSON.parse(trimmedBodyText);
             logger.info(`🎉 Successfully parsed JSON from page body!`);
             logger.debug(`📊 JSON keys: ${Object.keys(jsonData).join(', ')}`);
             
             // Handle the actual SAP Note API response structure
             if (jsonData.Response && jsonData.Response.SAPNote) {
               const sapNote = jsonData.Response.SAPNote;
               const header = sapNote.Header || {};

               logger.info(`📄 Extracting SAP Note data from API response`);

               const detail: SapNoteDetail = {
                 id: header.Number?.value || noteId,
                 title: sapNote.Title?.value || `SAP Note ${noteId}`,
                 summary: header.Type?.value || 'SAP Knowledge Base Article',
                 content: sapNote.LongText?.value || 'No content available',
                 language: header.Language?.value || 'EN',
                 releaseDate: header.ReleasedOn?.value || 'Unknown',
                 component: header.SAPComponentKey?.value,
                 componentText: header.SAPComponentKeyText?.value,
                 priority: header.Priority?.value,
                 category: header.Category?.value,
                 version: header.Version?.value != null ? String(header.Version.value) : undefined,
                 status: header.Status?.value,
                 url: `https://launchpad.support.sap.com/#/notes/${noteId}`
               };

               // Extract enriched metadata (all wrapped in try/catch so main extraction always succeeds)
               try {
                 this.extractEnrichedMetadata(sapNote, detail);
               } catch (enrichError) {
                 logger.warn(`⚠️ Enriched metadata extraction failed (non-fatal): ${enrichError instanceof Error ? enrichError.message : String(enrichError)}`);
               }

               return detail;
             }

             // Fallback to generic JSON parsing for other structures
             return {
               id: jsonData.SapNote || jsonData.id || noteId,
               title: jsonData.Title || jsonData.title || jsonData.ShortText || `SAP Note ${noteId}`,
               summary: jsonData.Summary || jsonData.summary || jsonData.Abstract || jsonData.Description || 'Note content extracted via Playwright',
               content: jsonData.Content || jsonData.content || jsonData.Text || jsonData.LongText || jsonData.Html || jsonData.Description || 'Raw note data retrieved successfully',
               language: jsonData.Language || 'EN',
               releaseDate: jsonData.ReleaseDate || jsonData.CreationDate || 'Unknown',
               component: jsonData.Component,
               priority: jsonData.Priority,
               category: jsonData.Category || jsonData.Type,
               url: `https://launchpad.support.sap.com/#/notes/${noteId}`
             };
           }
        }
      } catch (jsonError) {
        const errorMessage = jsonError instanceof Error ? jsonError.message : String(jsonError);
        logger.debug(`JSON parsing failed: ${errorMessage}`);
      }

      // Check if the entire page content is JSON
      try {
        const jsonMatch = content.match(/<body[^>]*>(.*?)<\/body>/s);
                 if (jsonMatch && jsonMatch[1]) {
           const bodyContent = jsonMatch[1].trim();
           if (bodyContent.startsWith('{') && bodyContent.endsWith('}')) {
             const jsonData = JSON.parse(bodyContent);
             logger.info(`🎉 Found JSON in HTML body!`);

             // Handle the actual SAP Note API response structure
             if (jsonData.Response && jsonData.Response.SAPNote) {
               const sapNote = jsonData.Response.SAPNote;
               const header = sapNote.Header || {};

               logger.info(`📄 Extracting SAP Note data from HTML body API response`);

               const detail: SapNoteDetail = {
                 id: header.Number?.value || noteId,
                 title: sapNote.Title?.value || `SAP Note ${noteId}`,
                 summary: header.Type?.value || 'SAP Knowledge Base Article',
                 content: sapNote.LongText?.value || 'No content available',
                 language: header.Language?.value || 'EN',
                 releaseDate: header.ReleasedOn?.value || 'Unknown',
                 component: header.SAPComponentKey?.value,
                 componentText: header.SAPComponentKeyText?.value,
                 priority: header.Priority?.value,
                 category: header.Category?.value,
                 version: header.Version?.value != null ? String(header.Version.value) : undefined,
                 status: header.Status?.value,
                 url: `https://launchpad.support.sap.com/#/notes/${noteId}`
               };

               try {
                 this.extractEnrichedMetadata(sapNote, detail);
               } catch (enrichError) {
                 logger.warn(`⚠️ Enriched metadata extraction failed (non-fatal): ${enrichError instanceof Error ? enrichError.message : String(enrichError)}`);
               }

               return detail;
             }

             // Fallback to generic JSON parsing
             return {
               id: jsonData.SapNote || jsonData.id || noteId,
               title: jsonData.Title || jsonData.title || jsonData.ShortText || `SAP Note ${noteId}`,
               summary: jsonData.Summary || jsonData.summary || jsonData.Abstract || 'Note extracted via Playwright',
               content: jsonData.Content || jsonData.content || jsonData.Text || jsonData.LongText || jsonData.Html || 'Note content available',
               language: jsonData.Language || 'EN',
               releaseDate: jsonData.ReleaseDate || jsonData.CreationDate || 'Unknown',
               component: jsonData.Component,
               priority: jsonData.Priority,
               category: jsonData.Category || jsonData.Type,
               url: `https://launchpad.support.sap.com/#/notes/${noteId}`
             };
           }
         }
      } catch (htmlJsonError) {
        logger.debug('No JSON found in HTML body either');
      }

      // If no JSON, try to extract data from HTML
      logger.debug(`📄 Parsing HTML content (${content.length} characters)`);
      
      // Look for note data in various places in the HTML
      const noteData = await page.evaluate((noteId) => {
        // Try to find note information in the page
        const result = {
          id: noteId,
          title: '',
          summary: '',
          content: '',
          found: false
        };

        // Look for title in various places
        const titleElement = document.querySelector('h1, h2, .note-title, .title');
        if (titleElement) {
          result.title = titleElement.textContent?.trim() || '';
          result.found = true;
        }

        // Look for content in various places
        const contentElement = document.querySelector('.note-content, .content, .description, .text');
        if (contentElement) {
          result.content = contentElement.textContent?.trim() || '';
          result.found = true;
        }

        // Look for summary
        const summaryElement = document.querySelector('.summary, .abstract, .description');
        if (summaryElement) {
          result.summary = summaryElement.textContent?.trim() || '';
          result.found = true;
        }

        // If we found any content, mark as successful
        if (result.title || result.content || result.summary) {
          result.found = true;
        }

        return result;
      }, noteId);

      if (noteData.found) {
        logger.info(`📄 Extracted note data from HTML via Playwright`);
        
        return {
          id: noteId,
          title: noteData.title || `SAP Note ${noteId}`,
          summary: noteData.summary || 'Extracted via Playwright',
          content: noteData.content || 'Note content extracted via browser automation',
          language: 'EN',
          releaseDate: 'Unknown',
          url: `https://launchpad.support.sap.com/#/notes/${noteId}`
        };
      }

      // If we get here, we didn't find useful content
      logger.warn(`⚠️ Playwright loaded page but couldn't extract note content`);
      throw new Error(`page loaded but no note content found (title: "${pageTitle}", url: ${currentUrl}, content length: ${content.length})`);

    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.error(`❌ Playwright note extraction failed: ${errorMessage}`);
      if (errorMessage.includes('SESSION_EXPIRED')) {
        // Close the persistent browser so the retry after re-login builds a fresh
        // context with fresh cookies instead of reusing the dead session. Nulling
        // browserContext also prevents the finally below from overwriting the
        // shared storage-state file with a logged-out state (the old bug that
        // made expired sessions unrecoverable without manual file deletion).
        logger.warn('🔄 Session expired - closing persistent browser to force fresh authentication');
        if (this.browser) {
          await this.browser.close().catch(() => {});
          this.browser = null;
          this.browserContext = null;
        }
        throw error;
      }
      throw new Error(`Playwright extraction failed: ${errorMessage}`);
    } finally {
      // Only close the page, keep the persistent browser alive
      if (page) {
        await page.close().catch(() => {});
      }
      // Persist browser state only while the session is believed to be healthy
      // (browserContext is nulled above when the session expired).
      await this.savePersistentStorageState();
    }
  }

  /**
   * Parse cookies from token string
   */
  private parseCookiesFromToken(token: string): Array<{name: string, value: string, domain: string, path: string}> {
    const cookies: Array<{name: string, value: string, domain: string, path: string}> = [];
    
    try {
      // Split by semicolon and parse each cookie
      const cookiePairs = token.split(';');
      
      for (const pair of cookiePairs) {
        const trimmed = pair.trim();
        if (trimmed && trimmed.includes('=')) {
          const equalIndex = trimmed.indexOf('=');
          const name = trimmed.substring(0, equalIndex).trim();
          let value = trimmed.substring(equalIndex + 1).trim();
          
          // Remove surrounding quotes if present
          if (value.startsWith('"') && value.endsWith('"')) {
            value = value.slice(1, -1);
          }
          
          // Only add valid cookies with proper names and values
          if (name && value && name.length > 0 && value.length > 0) {
            // Skip cookie attributes like Path, Domain, Secure, HttpOnly
            if (!['path', 'domain', 'secure', 'httponly', 'samesite', 'max-age', 'expires'].includes(name.toLowerCase())) {
              cookies.push({
                name: name,
                value: value,
                domain: '.sap.com',
                path: '/'
              });
            }
          }
        }
      }
      
      logger.debug(`🍪 Parsed ${cookies.length} cookies from token`);
      
      // Log first few cookie names for debugging
      if (cookies.length > 0) {
        const cookieNames = cookies.slice(0, 5).map(c => c.name).join(', ');
        logger.debug(`🍪 Cookie names: ${cookieNames}${cookies.length > 5 ? '...' : ''}`);
      }
      
    } catch (error) {
      logger.warn(`⚠️ Failed to parse cookies from token: ${error}`);
    }
    
    return cookies;
  }

  /**
   * Get cached cookies from the token cache file
   */
  /**
   * Get cookies filtered for a specific domain
   * Handles domain matching: .sap.com matches me.sap.com, me.sap.com matches exactly
   */
  private async getCookiesForDomain(targetDomain: string): Promise<Array<{name: string, value: string, domain: string, path: string}>> {
    const allCookies = await this.getCachedCookies();
    return allCookies.filter(c => {
      const cookieDomain = c.domain.startsWith('.') ? c.domain : `.${c.domain}`;
      const target = `.${targetDomain}`;
      // Cookie domain .sap.com matches me.sap.com
      // Cookie domain .me.sap.com matches me.sap.com
      // Cookie domain me.sap.com matches me.sap.com
      return target.endsWith(cookieDomain) || cookieDomain === target;
    });
  }

  private async getCachedCookies(): Promise<Array<{name: string, value: string, domain: string, path: string, expires?: number, secure?: boolean, httpOnly?: boolean, sameSite?: 'Strict' | 'Lax' | 'None'}>> {
    try {
      const { readFileSync, existsSync } = await import('fs');
      const tokenCacheFile = this.config.tokenCacheFile;
      
      if (!existsSync(tokenCacheFile)) {
        logger.debug('No token cache file found');
        return [];
      }
      
      const tokenCache = JSON.parse(readFileSync(tokenCacheFile, 'utf8'));
      
      if (tokenCache.cookies && Array.isArray(tokenCache.cookies)) {
        logger.debug(`📄 Found ${tokenCache.cookies.length} cached cookies`);
        return tokenCache.cookies;
      }
      
      logger.debug('No cookies array found in token cache');
      return [];
      
    } catch (error) {
      logger.warn(`⚠️ Failed to read cached cookies: ${error}`);
      return [];
    }
  }
}
