import axios, { type AxiosInstance } from 'axios';

import { createHttpClient } from '../../config/axios.js';
import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';

import type { FhirBundle, FhirPatient, YardiFhirPatientBundle } from './yardiFhirTypes.js';

const MAX_PAGE_SIZE = 400;
const FHIR_REQUEST_TIMEOUT_MS = 60_000;
const FHIR_SEARCH_ATTEMPTS = 3;
const FHIR_RETRY_DELAY_MS = 400;

export class YardiFhirSearchTruncatedError extends Error {
  readonly pages: FhirBundle[];

  constructor(message: string, pages: FhirBundle[]) {
    super(message);
    this.name = 'YardiFhirSearchTruncatedError';
    this.pages = pages;
  }
}

export class YardiFhirClient {
  private token: string | null = null;
  private tokenExpiresAt = 0;
  private fhirHttp: AxiosInstance | null = null;
  private tokenRefreshPromise: Promise<void> | null = null;
  private readonly unsupportedResources = new Set<string>();

  constructor(
    private readonly tokenUrl = env.YARDI_FHIR_TOKEN_URL,
    private readonly apiBaseUrl = env.YARDI_FHIR_API_BASE_URL,
    private readonly clientId = env.YARDI_FHIR_CLIENT_ID,
    private readonly clientSecret = env.YARDI_FHIR_CLIENT_SECRET,
    private readonly scope = env.YARDI_FHIR_SCOPE,
  ) {}

  static assertConfigured(): void {
    if (!env.YARDI_FHIR_TOKEN_URL || !env.YARDI_FHIR_API_BASE_URL) {
      throw new Error('Yardi FHIR is not configured in environment');
    }
  }

  static createConfigured(): YardiFhirClient {
    YardiFhirClient.assertConfigured();
    return new YardiFhirClient();
  }

  async getAuthorizedClient(): Promise<AxiosInstance> {
    await this.ensureAccessToken();
    if (!this.fhirHttp) {
      this.fhirHttp = createHttpClient({
        baseURL: this.apiBaseUrl,
        timeout: FHIR_REQUEST_TIMEOUT_MS,
        headers: {
          Authorization: `Bearer ${this.token}`,
          Accept: 'application/fhir+json',
        },
      });
    }
    return this.fhirHttp;
  }

  async searchBundle(path: string, params: Record<string, string | number | undefined>): Promise<FhirBundle> {
    const resourceName = fhirResourceName(path);
    if (resourceName && this.unsupportedResources.has(resourceName)) {
      return emptyFhirBundle();
    }

    try {
      return await this.getBundleWithRetry(path, compactParams(params));
    } catch (error) {
      if (resourceName && isUnsupportedFhirResource(error)) {
        this.unsupportedResources.add(resourceName);
        logger.warn(
          { resource: resourceName, path },
          'yardi_fhir_resource_unsupported',
        );
        return emptyFhirBundle();
      }
      throw error;
    }
  }

  async searchAllPages(
    path: string,
    params: Record<string, string | number | undefined>,
  ): Promise<FhirBundle[]> {
    const pages: FhirBundle[] = [];
    let offset = 0;
    const pageSize = Math.min(Number(params._count ?? MAX_PAGE_SIZE), MAX_PAGE_SIZE);
    const seenPages = new Set<string>();

    while (true) {
      let bundle: FhirBundle;
      try {
        bundle = await this.searchBundle(path, {
          ...params,
          _count: pageSize,
          _getpagesoffset: offset,
        });
      } catch (error) {
        if (pages.length > 0 && isRetryableFhirError(error)) {
          const message = error instanceof Error ? error.message : String(error);
          throw new YardiFhirSearchTruncatedError(message, pages);
        }
        throw error;
      }

      const signature = fhirPageSignature(bundle);
      if (signature && seenPages.has(signature)) {
        logger.warn({ path, offset }, 'yardi_fhir_page_repeated');
        throw new YardiFhirSearchTruncatedError(
          `FHIR search for ${path} repeated a page at offset ${offset}`,
          pages,
        );
      }
      if (signature) seenPages.add(signature);
      pages.push(bundle);

      const entryCount = bundle.entry?.length ?? 0;
      const total = bundle.total ?? entryCount;
      offset += entryCount;

      if (entryCount === 0 || offset >= total) {
        break;
      }
    }

    return pages;
  }

  async readPatient(patientId: string): Promise<FhirPatient | null> {
    const http = await this.getAuthorizedClient();
    try {
      const response = await http.get<FhirPatient>(`/Patient/${encodeURIComponent(patientId)}`);
      return response.data;
    } catch {
      const bundle = await this.searchBundle('/Patient', {
        _id: patientId,
        _count: 1,
      });
      return (bundle.entry?.[0]?.resource ?? null) as FhirPatient | null;
    }
  }

  async listActivePatientIds(organizationId: string): Promise<string[]> {
    const organization = requireOrganizationId(organizationId);
    const bundles = await this.searchAllPages('/Patient', {
      organization,
      active: 'true',
      _count: MAX_PAGE_SIZE,
    });
    return collectPatientIdsFromBundles(bundles);
  }

  async listEncounterPatientIdsSince(
    sinceIsoDate: string,
    organizationId: string,
  ): Promise<string[]> {
    const organization = requireOrganizationId(organizationId);
    const datePrefix = sinceIsoDate.slice(0, 10);
    const bundles = await this.searchAllPages('/Encounter', {
      organization,
      date: `gt${datePrefix}`,
      _count: MAX_PAGE_SIZE,
    });
    return collectPatientIdsFromEncounterBundles(bundles);
  }

  async listActiveCarePlans(patientId: string): Promise<FhirBundle[]> {
    return this.searchAllPages('/CarePlan', {
      patient: patientId,
      category: 'http://hl7.org/fhir/us/core/CodeSystem/careplan-category|assess-plan',
      status: 'active',
      _count: 20,
    });
  }

  async fetchPatientBundle(patientId: string): Promise<YardiFhirPatientBundle> {
    const [patient, encounterBundle, coverageBundle, conditionBundle] = await Promise.all([
      this.readPatient(patientId),
      this.searchBundle('/Encounter', {
        patient: `Patient/${patientId}`,
        _count: 1,
        _sort: '-date',
      }),
      this.searchBundle('/Coverage', {
        patient: `Patient/${patientId}`,
        _count: 10,
      }),
      this.searchBundle('/Condition', {
        patient: `Patient/${patientId}`,
        _count: 10,
        'clinical-status': 'active',
      }),
    ]);

    return {
      patientId,
      patient,
      encounterBundle,
      coverageBundle,
      conditionBundle,
    };
  }

  private async ensureAccessToken(): Promise<void> {
    const now = Date.now();
    if (this.token && now < this.tokenExpiresAt - 30_000) {
      return;
    }

    if (!this.tokenRefreshPromise) {
      this.tokenRefreshPromise = this.fetchAccessToken().finally(() => {
        this.tokenRefreshPromise = null;
      });
    }

    await this.tokenRefreshPromise;
  }

  private async fetchAccessToken(): Promise<void> {
    const now = Date.now();
    if (!this.tokenUrl) {
      throw new Error('Yardi FHIR token URL is not configured');
    }

    const tokenHttp = createHttpClient({
      baseURL: this.tokenUrl,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      auth:
        this.clientId && this.clientSecret
          ? {
              username: this.clientId,
              password: this.clientSecret,
            }
          : undefined,
    });

    const tokenResponse = await tokenHttp.post(
      '',
      new URLSearchParams({
        grant_type: 'client_credentials',
        scope: this.scope,
      }).toString(),
    );

    const accessToken = (tokenResponse.data as { access_token?: string }).access_token;
    const expiresIn = Number((tokenResponse.data as { expires_in?: number }).expires_in ?? 300);

    if (!accessToken) {
      throw new Error('Yardi FHIR token response missing access_token');
    }

    this.token = accessToken;
    this.tokenExpiresAt = now + expiresIn * 1000;
    this.fhirHttp = null;
  }

  private async getBundleWithRetry(
    path: string,
    params: Record<string, string | number>,
  ): Promise<FhirBundle> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= FHIR_SEARCH_ATTEMPTS; attempt += 1) {
      try {
        const http = await this.getAuthorizedClient();
        const response = await http.get<FhirBundle>(path, { params });
        return response.data;
      } catch (error) {
        lastError = error;
        if (!isRetryableFhirError(error) || attempt === FHIR_SEARCH_ATTEMPTS) {
          throw error;
        }
        logger.warn(
          {
            path,
            attempt,
            error: error instanceof Error ? error.message : String(error),
          },
          'yardi_fhir_search_retry',
        );
        await delay(FHIR_RETRY_DELAY_MS * attempt);
      }
    }
    throw lastError;
  }
}

function emptyFhirBundle(): FhirBundle {
  return { resourceType: 'Bundle', type: 'searchset', total: 0, entry: [] };
}

function requireOrganizationId(organizationId: string): string {
  const organization = organizationId.trim();
  if (!organization) {
    throw new Error('organizationId is required for a Yardi FHIR search');
  }
  return organization;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export function isRetryableFhirError(error: unknown): boolean {
  if (!axios.isAxiosError(error)) return false;
  if (error.code === 'ECONNABORTED' || error.code === 'ECONNRESET' || error.code === 'ETIMEDOUT') {
    return true;
  }
  if (!error.response) return true;
  const status = error.response.status;
  return status === 429 || status >= 500;
}

function fhirPageSignature(bundle: FhirBundle): string {
  const entries = bundle.entry ?? [];
  if (entries.length === 0) return '';
  return entries
    .map((entry) => {
      const resource = entry.resource;
      const id = resource && typeof resource.id === 'string' ? resource.id : '';
      return entry.fullUrl || id;
    })
    .join('\n');
}

function fhirResourceName(path: string): string {
  return path.replace(/^\//, '').split(/[/?]/)[0] ?? '';
}

export function isUnsupportedFhirResource(error: unknown): boolean {
  if (!axios.isAxiosError(error) || error.response?.status !== 400) {
    return false;
  }
  const data = error.response.data as { issue?: Array<{ diagnostics?: string }> } | undefined;
  const issues = Array.isArray(data?.issue) ? data.issue : [];
  return issues.some(
    (issue) =>
      typeof issue?.diagnostics === 'string' &&
      issue.diagnostics.includes('Invalid Resource specified'),
  );
}

function compactParams(
  params: Record<string, string | number | undefined>,
): Record<string, string | number> {
  const result: Record<string, string | number> = {};
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') {
      result[key] = value;
    }
  }
  return result;
}

export function collectPatientIdsFromBundles(bundles: FhirBundle[]): string[] {
  const ids = new Set<string>();
  for (const bundle of bundles) {
    for (const entry of bundle.entry ?? []) {
      const resource = entry.resource;
      if (resource?.resourceType === 'Patient' && typeof resource.id === 'string') {
        ids.add(resource.id);
      }
    }
  }
  return [...ids];
}

export function collectPatientIdsFromEncounterBundles(bundles: FhirBundle[]): string[] {
  const ids = new Set<string>();
  for (const bundle of bundles) {
    for (const entry of bundle.entry ?? []) {
      const resource = entry.resource;
      if (resource?.resourceType !== 'Encounter') continue;

      const subject = resource.subject as { reference?: string } | undefined;
      const patientId = parsePatientReference(subject?.reference);
      if (patientId) {
        ids.add(patientId);
      }
    }
  }
  return [...ids];
}

export function parsePatientReference(reference: string | undefined): string | undefined {
  if (!reference) return undefined;
  const trimmed = reference.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('Patient/')) {
    return trimmed.slice('Patient/'.length);
  }
  return trimmed;
}
