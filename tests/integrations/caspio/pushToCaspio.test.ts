const upsertByFieldsMock = jest.fn();
const updateRecordByIdMock = jest.fn();
const findByPatientNumberMock = jest.fn();
const caspioRequestWithRetryMock = jest.fn(async (operation: () => Promise<unknown>) => operation());
const getCommunityEnrichmentMock = jest.fn();

jest.mock('../../../src/integrations/caspio/caspioClient.js', () => ({
  upsertByFields: upsertByFieldsMock,
  updateRecordById: updateRecordByIdMock,
  findByPatientNumber: findByPatientNumberMock,
  caspioRequestWithRetry: caspioRequestWithRetryMock,
}));

jest.mock('../../../src/integrations/caspio/caspioCommunityEnrichment.js', () => ({
  getCommunityEnrichment: getCommunityEnrichmentMock,
}));

jest.mock('../../../src/config/env.js', () => ({
  env: {
    CASPIO_BASE_URL: 'https://c3aca270.caspio.com',
    CASPIO_TABLE_NAME: 'CarePatientTable_API',
    CASPIO_COMMUNITY_TABLE_NAME: 'CommunityTable_API',
    CASPIO_SERVICE_TABLE_NAME: 'Service_Table_API',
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

import { pushToCaspio } from '../../../src/integrations/caspio/pushToCaspio.js';
import { SERVICE_LINE_UNASSIGNED_CLASSIFICATION } from '../../../src/integrations/caspio/serviceLineTypes.js';
import type { AlisPayload } from '../../../src/integrations/alis/types.js';

function buildPayload(): AlisPayload {
  return {
    success: true,
    residentId: 12345,
    timestamp: '2026-01-15T10:00:00Z',
    apiBase: 'https://api.alis.com',
    data: {
      resident: {
        ResidentId: 12345,
        Status: 'active',
        FirstName: 'John',
        LastName: 'Doe',
        DateOfBirth: '1945-03-15T00:00:00Z',
        Classification: 'Assisted Living',
        PhysicalMoveInDate: '2024-01-01T00:00:00Z',
      },
      basicInfo: {
        ResidentId: 12345,
        ProductType: 'Assisted Living',
      },
      insurance: [],
      roomAssignments: [{ RoomNumber: '101', IsPrimary: true }],
      diagnosesAndAllergies: [],
      contacts: [],
      community: {
        CommunityId: 113,
        CommunityName: 'Sunset Manor',
        Address: '1 Sunset Blvd',
        City: 'Dallas',
        State: 'TX',
        ZipCode: '75001',
      },
    },
    counts: {
      insurance: 0,
      roomAssignments: 1,
      diagnosesAndAllergies: 0,
      contacts: 0,
    },
  };
}

describe('pushToCaspio new-table routing', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    getCommunityEnrichmentMock.mockResolvedValue({
      CUID: '259',
      CommunityName: 'Sunset Manor',
    });
    upsertByFieldsMock.mockResolvedValue({ action: 'update', id: 'id-1' });
    updateRecordByIdMock.mockResolvedValue({ data: {} });
    findByPatientNumberMock.mockResolvedValue({ found: false });
  });

  it('updates an existing patient instead of inserting when PatientNumber is already in Caspio', async () => {
    findByPatientNumberMock.mockResolvedValue({
      found: true,
      id: '2990',
      raw: { PatientNumber: '12345', PatientAddress: '400 Stored St' },
    });

    const result = await pushToCaspio(buildPayload(), {
      skipServiceUpsert: true,
      skipCommunityUpsert: true,
    });

    expect(result).toEqual({ action: 'update', id: '2990' });
    expect(updateRecordByIdMock).toHaveBeenCalledWith(
      'CarePatientTable_API',
      '2990',
      expect.objectContaining({
        PatientNumber: '12345',
        FirstName: 'John',
        PatientAddress: '400 Stored St',
      }),
    );
    expect(upsertByFieldsMock).not.toHaveBeenCalledWith(
      'CarePatientTable_API',
      expect.anything(),
      expect.anything(),
    );
    expect(upsertByFieldsMock).not.toHaveBeenCalledWith(
      'CommunityTable_API',
      expect.anything(),
      expect.anything(),
    );
  });

  it('resolves community CUID and uses it in patient/service writes', async () => {
    await pushToCaspio(buildPayload());

    expect(upsertByFieldsMock).toHaveBeenCalledWith(
      'CommunityTable_API',
      [{ field: 'CommunityID', value: '113' }],
      expect.objectContaining({
        CommunityID: '113',
      }),
    );

    expect(upsertByFieldsMock).toHaveBeenCalledWith(
      'CarePatientTable_API',
      [{ field: 'PatientNumber', value: '12345' }],
      expect.objectContaining({
        PatientNumber: '12345',
        CUID: '259',
      }),
    );

    expect(upsertByFieldsMock).toHaveBeenCalledWith(
      'Service_Table_API',
      [{ field: 'Service_ID', value: expect.any(String) }],
      expect.objectContaining({
        PatientNumber: '12345',
        CUID: '259',
        CommunityName: 'Sunset Manor',
        ServiceType: 'Assisted Living',
        ResidentName: 'John Doe',
      }),
    );
  });

  it('writes Unassigned to service table when Classification is missing (does not use ProductType)', async () => {
    const payload = buildPayload();
    (payload.data.resident as Record<string, unknown>).Classification = undefined;
    (payload.data.resident as Record<string, unknown>).classification = undefined;
    await pushToCaspio(payload);

    expect(upsertByFieldsMock).toHaveBeenCalledWith(
      'Service_Table_API',
      [{ field: 'Service_ID', value: expect.any(String) }],
      expect.objectContaining({
        ServiceType: SERVICE_LINE_UNASSIGNED_CLASSIFICATION,
      }),
    );
  });

  it('skips service upsert when requested while still writing community/patient', async () => {
    await pushToCaspio(buildPayload(), { skipServiceUpsert: true });

    expect(upsertByFieldsMock).toHaveBeenCalledWith(
      'CommunityTable_API',
      [{ field: 'CommunityID', value: '113' }],
      expect.objectContaining({
        CommunityID: '113',
      }),
    );

    expect(upsertByFieldsMock).toHaveBeenCalledWith(
      'CarePatientTable_API',
      [{ field: 'PatientNumber', value: '12345' }],
      expect.objectContaining({
        PatientNumber: '12345',
        CUID: '259',
      }),
    );

    expect(upsertByFieldsMock).not.toHaveBeenCalledWith(
      'Service_Table_API',
      expect.anything(),
      expect.anything(),
    );
  });

  it('continues with patient upsert when community upsert hits CUID uniqueness conflict', async () => {
    upsertByFieldsMock.mockImplementation(
      async (tableName: string) => {
        if (tableName === 'CommunityTable_API') {
          const error = new Error('Request failed with status code 400') as Error & {
            isAxiosError?: boolean;
            response?: {
              status?: number;
              data?: Record<string, unknown>;
            };
          };
          error.isAxiosError = true;
          error.response = {
            status: 400,
            data: {
              Code: 'SqlServerError',
              Message: "Cannot perform operation because duplicate or blank values are not allowed in field 'CUID'.",
            },
          };
          throw error;
        }
        return { action: 'update', id: 'id-1' };
      },
    );

    await expect(pushToCaspio(buildPayload(), { skipServiceUpsert: true }))
      .resolves.toEqual({ action: 'update', id: 'id-1' });

    expect(upsertByFieldsMock).toHaveBeenCalledWith(
      'CarePatientTable_API',
      expect.any(Array),
      expect.objectContaining({
        PatientNumber: '12345',
      }),
    );
  });

  it('writes CommunityGroup on the service row from community enrichment', async () => {
    getCommunityEnrichmentMock.mockResolvedValue({
      CUID: '259',
      CommunityName: 'YourLife Pensacola',
      CommunityGroup: 'YourLife',
    });

    await pushToCaspio(buildPayload());

    expect(upsertByFieldsMock).toHaveBeenCalledWith(
      'Service_Table_API',
      [{ field: 'Service_ID', value: expect.any(String) }],
      expect.objectContaining({
        CommunityGroup: 'YourLife',
      }),
    );
  });

  it('falls back to the community address and does not replace a stored resident address', async () => {
    const payload = buildPayload();
    payload.data.community = {
      CommunityId: 113,
      CommunityName: 'YourLife Pensacola',
    };
    getCommunityEnrichmentMock.mockResolvedValue({
      CUID: '259',
      CommunityName: 'YourLife Pensacola',
      Address: '123 Community Way',
      City: 'Pensacola',
      State: 'FL',
      Zip: '32501',
    });

    await pushToCaspio(payload, { skipServiceUpsert: true });

    expect(upsertByFieldsMock).toHaveBeenCalledWith(
      'CarePatientTable_API',
      [{ field: 'PatientNumber', value: '12345' }],
      expect.objectContaining({
        PatientAddress: '123 Community Way',
        PatientAddressCity: 'Pensacola',
        PatientAddressState: 'FL',
        PatientAddressZip: '32501',
      }),
    );

    findByPatientNumberMock.mockResolvedValue({
      found: true,
      id: 'patient-1',
      raw: {
        PatientAddress: '400 Stored St',
        PatientAddressCity: 'Pensacola',
        PatientAddressState: 'FL',
        PatientAddressZip: '32502',
      },
    });
    updateRecordByIdMock.mockClear();

    await pushToCaspio(payload, { skipServiceUpsert: true });

    expect(updateRecordByIdMock).toHaveBeenCalledWith(
      'CarePatientTable_API',
      'patient-1',
      expect.objectContaining({
        PatientAddress: '400 Stored St',
        PatientAddressZip: '32502',
      }),
    );
  });
});
