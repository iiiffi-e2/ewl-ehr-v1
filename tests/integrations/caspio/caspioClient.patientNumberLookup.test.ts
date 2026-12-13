jest.mock('axios');
jest.mock('../../../src/config/axios.js', () => ({
  createHttpClient: jest.fn(),
}));
jest.mock('../../../src/config/env.js', () => ({
  env: {
    CASPIO_BASE_URL: 'https://c3aca270.caspio.com',
    CASPIO_TOKEN_URL: 'https://c3aca270.caspio.com/oauth/token',
    CASPIO_CLIENT_ID: 'test-client-id',
    CASPIO_CLIENT_SECRET: 'test-client-secret',
    CASPIO_TABLE_NAME: 'CarePatientTable_API',
    CASPIO_COMMUNITY_TABLE_NAME: 'CommunityTable_API',
    CASPIO_SERVICE_TABLE_NAME: 'Service_Table_API',
    CASPIO_OFF_PREM_HISTORY_TABLE_NAME: 'PatientOffPremHistory_API',
    CASPIO_TIMEOUT_MS: 10000,
    CASPIO_RETRY_MAX: 3,
  },
}));
jest.mock('../../../src/config/logger.js', () => ({
  logger: {
    debug: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    info: jest.fn(),
  },
}));

describe('caspioClient patient number exact matching', () => {
  beforeEach(() => {
    jest.resetModules();
    jest.clearAllMocks();
  });

  it('selects exact PatientNumber match from noisy API rows', async () => {
    const mockAuthPost = jest.fn().mockResolvedValue({
      data: {
        access_token: 'token-1',
        expires_in: 3600,
        token_type: 'Bearer',
      },
    });
    const mockApiGet = jest.fn().mockResolvedValue({
      data: [
        { PK_ID: 1, PatientNumber: '11111', LastName: 'Wrong' },
        { PK_ID: 2, PatientNumber: '71667', LastName: 'Right' },
      ],
    });

    const { createHttpClient } = require('../../../src/config/axios.js');
    createHttpClient
      .mockImplementationOnce(() => ({ post: mockAuthPost }))
      .mockImplementationOnce(() => ({ get: mockApiGet, post: jest.fn(), put: jest.fn() }));

    const { findByPatientNumber } = await import('../../../src/integrations/caspio/caspioClient.js');

    const result = await findByPatientNumber('CarePatientTable_API', '71667');
    expect(result.found).toBe(true);
    expect(result.id).toBe('2');
    expect(result.raw).toEqual(expect.objectContaining({ PatientNumber: '71667' }));
  });

  it('returns not found when paged API rows contain no exact PatientNumber', async () => {
    const mockAuthPost = jest.fn().mockResolvedValue({
      data: {
        access_token: 'token-1',
        expires_in: 3600,
        token_type: 'Bearer',
      },
    });
    const mockApiGet = jest
      .fn()
      .mockResolvedValueOnce({
        data: [{ PK_ID: 1, PatientNumber: '11111' }],
      });

    const { createHttpClient } = require('../../../src/config/axios.js');
    createHttpClient
      .mockImplementationOnce(() => ({ post: mockAuthPost }))
      .mockImplementationOnce(() => ({ get: mockApiGet, post: jest.fn(), put: jest.fn() }));

    const { findByPatientNumber } = await import('../../../src/integrations/caspio/caspioClient.js');

    const noMatch = await findByPatientNumber('CarePatientTable_API', '71667');
    expect(noMatch.found).toBe(false);
    expect(noMatch.id).toBeUndefined();
  });

  it('does not retry a SqlServerError 400 without paging', async () => {
    const axios = require('axios');
    (axios.isAxiosError as jest.Mock).mockImplementation((err: unknown) => {
      return Boolean(err && typeof err === 'object' && 'isAxiosError' in (err as Record<string, unknown>));
    });

    const mockAuthPost = jest.fn().mockResolvedValue({
      data: {
        access_token: 'token-1',
        expires_in: 3600,
        token_type: 'Bearer',
      },
    });
    const conversionError = {
      isAxiosError: true,
      response: {
        status: 400,
        data: {
          Code: 'SqlServerError',
          Message: "Conversion failed when converting the nvarchar value '05052025-01' to data type int.",
        },
      },
    };
    const mockApiGet = jest.fn().mockRejectedValue(conversionError);

    const { createHttpClient } = require('../../../src/config/axios.js');
    createHttpClient
      .mockImplementationOnce(() => ({ post: mockAuthPost }))
      .mockImplementationOnce(() => ({ get: mockApiGet, post: jest.fn(), put: jest.fn() }));

    const { findByPatientNumber } = await import('../../../src/integrations/caspio/caspioClient.js');

    await expect(findByPatientNumber('Service_Table_API', '512912')).rejects.toMatchObject({
      response: { status: 400 },
    });
    expect(mockApiGet).toHaveBeenCalledTimes(1);
    expect(String(mockApiGet.mock.calls[0][0])).toContain('q.pageNumber=');
  });

  it('retries an unpaged query when a non-SQL 400 rejects paging parameters', async () => {
    const axios = require('axios');
    (axios.isAxiosError as jest.Mock).mockImplementation((err: unknown) => {
      return Boolean(err && typeof err === 'object' && 'isAxiosError' in (err as Record<string, unknown>));
    });

    const mockAuthPost = jest.fn().mockResolvedValue({
      data: {
        access_token: 'token-1',
        expires_in: 3600,
        token_type: 'Bearer',
      },
    });
    const pagingError = {
      isAxiosError: true,
      response: {
        status: 400,
        data: { Message: 'q.pageNumber is not supported' },
      },
    };
    const mockApiGet = jest
      .fn()
      .mockRejectedValueOnce(pagingError)
      .mockResolvedValueOnce({
        data: [{ PK_ID: 2, PatientNumber: '71667' }],
      });

    const { createHttpClient } = require('../../../src/config/axios.js');
    createHttpClient
      .mockImplementationOnce(() => ({ post: mockAuthPost }))
      .mockImplementationOnce(() => ({ get: mockApiGet, post: jest.fn(), put: jest.fn() }));

    const { findByPatientNumber } = await import('../../../src/integrations/caspio/caspioClient.js');

    const result = await findByPatientNumber('CarePatientTable_API', '71667');
    expect(result.found).toBe(true);
    expect(result.id).toBe('2');
    expect(mockApiGet).toHaveBeenCalledTimes(2);
    expect(String(mockApiGet.mock.calls[0][0])).toContain('q.pageNumber=');
    expect(String(mockApiGet.mock.calls[1][0])).not.toContain('q.pageNumber=');
  });

  it('finds exact PatientNumber across paged where results', async () => {
    const mockAuthPost = jest.fn().mockResolvedValue({
      data: {
        access_token: 'token-1',
        expires_in: 3600,
        token_type: 'Bearer',
      },
    });
    const noisyPage = Array.from({ length: 200 }, (_, idx) => ({
      PK_ID: idx + 1,
      PatientNumber: String(80000 + idx),
    }));
    const mockApiGet = jest
      .fn()
      .mockResolvedValueOnce({ data: noisyPage })
      .mockResolvedValueOnce({ data: [{ PK_ID: 999, PatientNumber: '71667' }] });

    const { createHttpClient } = require('../../../src/config/axios.js');
    createHttpClient
      .mockImplementationOnce(() => ({ post: mockAuthPost }))
      .mockImplementationOnce(() => ({ get: mockApiGet, post: jest.fn(), put: jest.fn() }));

    const { findByPatientNumber } = await import('../../../src/integrations/caspio/caspioClient.js');

    const result = await findByPatientNumber('CarePatientTable_API', '71667');
    expect(result.found).toBe(true);
    expect(result.id).toBe('999');
    expect(result.raw).toEqual(expect.objectContaining({ PatientNumber: '71667' }));
    expect(mockApiGet).toHaveBeenCalledTimes(2);
  });
});

describe('caspioClient patient upsert by PatientNumber', () => {
  beforeEach(() => {
    jest.resetModules();
    jest.clearAllMocks();
  });

  it('updates an existing patient row when PatientNumber is found', async () => {
    const mockAuthPost = jest.fn().mockResolvedValue({
      data: { access_token: 'token-1', expires_in: 3600, token_type: 'Bearer' },
    });
    const mockApiGet = jest.fn().mockResolvedValue({
      data: [{ PK_ID: 42, PatientNumber: '31533-2', FirstName: 'Old' }],
    });
    const mockApiPut = jest.fn().mockResolvedValue({ data: { PK_ID: 42 } });

    const { createHttpClient } = require('../../../src/config/axios.js');
    createHttpClient
      .mockImplementationOnce(() => ({ post: mockAuthPost }))
      .mockImplementationOnce(() => ({ get: mockApiGet, post: jest.fn(), put: mockApiPut }));

    const { upsertPatientByPatientNumber } = await import(
      '../../../src/integrations/caspio/caspioClient.js'
    );

    const result = await upsertPatientByPatientNumber('CarePatientTable_API_Temp', '31533-2', {
      PatientNumber: '31533-2',
      FirstName: 'Waylon',
    });

    expect(result).toEqual({ action: 'update', id: '42' });
    expect(mockApiPut).toHaveBeenCalledTimes(1);
  });

  it('inserts a new patient row when PatientNumber is not found', async () => {
    const mockAuthPost = jest.fn().mockResolvedValue({
      data: { access_token: 'token-1', expires_in: 3600, token_type: 'Bearer' },
    });
    const mockApiGet = jest.fn().mockResolvedValue({ data: [] });
    const mockApiPost = jest.fn().mockResolvedValue({ data: { PK_ID: 99 } });

    const { createHttpClient } = require('../../../src/config/axios.js');
    createHttpClient
      .mockImplementationOnce(() => ({ post: mockAuthPost }))
      .mockImplementationOnce(() => ({ get: mockApiGet, post: mockApiPost, put: jest.fn() }));

    const { upsertPatientByPatientNumber } = await import(
      '../../../src/integrations/caspio/caspioClient.js'
    );

    const result = await upsertPatientByPatientNumber('CarePatientTable_API_Temp', '31533-2', {
      PatientNumber: '31533-2',
      FirstName: 'Waylon',
    });

    expect(result).toEqual({ action: 'insert', id: '99' });
    expect(mockApiPost).toHaveBeenCalledTimes(1);
  });
});

