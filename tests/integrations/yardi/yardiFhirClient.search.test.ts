import { AxiosError } from 'axios';

import { createHttpClient } from '../../../src/config/axios.js';
import {
  YardiFhirClient,
  YardiFhirSearchTruncatedError,
} from '../../../src/integrations/yardi/yardiFhirClient.js';

const mockGet = jest.fn();
const mockPost = jest.fn();

jest.mock('../../../src/config/env.js', () => ({
  env: {
    YARDI_FHIR_TOKEN_URL: 'https://example.com/token',
    YARDI_FHIR_API_BASE_URL: 'https://example.com/fhir',
    YARDI_FHIR_CLIENT_ID: 'client-id',
    YARDI_FHIR_CLIENT_SECRET: 'client-secret',
    YARDI_FHIR_SCOPE: 'APIvR4',
  },
}));

jest.mock('../../../src/config/logger.js', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

jest.mock('../../../src/config/axios.js', () => ({
  createHttpClient: jest.fn(),
}));

const createHttpClientMock = createHttpClient as jest.MockedFunction<typeof createHttpClient>;

function patientPage(ids: string[], total: number) {
  return {
    data: {
      resourceType: 'Bundle',
      type: 'searchset',
      total,
      entry: ids.map((id) => ({
        resource: { resourceType: 'Patient', id },
      })),
    },
  };
}

function timeoutError(): AxiosError {
  const error = new AxiosError('timeout of 60000ms exceeded');
  error.code = 'ECONNABORTED';
  return error;
}

describe('Yardi FHIR patient search', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockPost.mockResolvedValue({
      data: { access_token: 'token-123', expires_in: 3600 },
    });
    createHttpClientMock.mockImplementation((config) => {
      const headers = config?.headers as Record<string, string> | undefined;
      if (headers?.['Content-Type'] === 'application/x-www-form-urlencoded') {
        return { post: mockPost } as never;
      }
      return { get: mockGet } as never;
    });
  });

  it('requests active patients for one organization', async () => {
    mockGet.mockResolvedValueOnce(patientPage(['31924-2'], 1));

    const ids = await new YardiFhirClient().listActivePatientIds(' 237-1 ');

    expect(ids).toEqual(['31924-2']);
    expect(mockGet).toHaveBeenCalledWith('/Patient', {
      params: {
        organization: '237-1',
        active: 'true',
        _count: 400,
        _getpagesoffset: 0,
      },
    });
  });

  it('refuses a patient search that is not scoped to an organization', async () => {
    await expect(new YardiFhirClient().listActivePatientIds('  ')).rejects.toThrow(
      /organizationId is required/,
    );
    expect(mockGet).not.toHaveBeenCalled();
    expect(mockPost).not.toHaveBeenCalled();
  });

  it('requests encounters for the same organization', async () => {
    mockGet.mockResolvedValueOnce({
      data: {
        resourceType: 'Bundle',
        type: 'searchset',
        total: 1,
        entry: [
          {
            resource: {
              resourceType: 'Encounter',
              id: 'enc-1',
              subject: { reference: 'Patient/99-1' },
            },
          },
        ],
      },
    });

    const ids = await new YardiFhirClient().listEncounterPatientIdsSince(
      '2026-12-01T00:00:00.000Z',
      '237-1',
    );

    expect(ids).toEqual(['99-1']);
    expect(mockGet).toHaveBeenCalledWith('/Encounter', {
      params: {
        organization: '237-1',
        date: 'gt2026-12-01',
        _count: 400,
        _getpagesoffset: 0,
      },
    });
  });

  it('keeps residents from earlier pages when a later page repeats', async () => {
    mockGet.mockResolvedValue(patientPage(['a-1'], 800));

    const error = await new YardiFhirClient()
      .listActivePatientIds('237-1')
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(YardiFhirSearchTruncatedError);
    expect((error as YardiFhirSearchTruncatedError).pages).toHaveLength(1);
    expect(mockGet).toHaveBeenCalledTimes(2);
  });

  it('retries a timed-out page and then returns the residents', async () => {
    mockGet.mockRejectedValueOnce(timeoutError()).mockResolvedValueOnce(patientPage(['a-1'], 1));

    const ids = await new YardiFhirClient().listActivePatientIds('237-1');

    expect(ids).toEqual(['a-1']);
    expect(mockGet).toHaveBeenCalledTimes(2);
  });
});
