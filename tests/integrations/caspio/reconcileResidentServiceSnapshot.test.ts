const listOpenServiceRowsForPatientMock = jest.fn();
const listOpenServiceRowsByCuidAndServiceTypeMock = jest.fn();
const upsertByFieldsMock = jest.fn();
const updateRecordByIdMock = jest.fn();
const getCommunityEnrichmentMock = jest.fn();
const recordEventIssueMock = jest.fn();

jest.mock('../../../src/integrations/caspio/caspioClient.js', () => ({
  findRecordByFields: jest.fn(),
  findByPatientNumber: jest.fn(),
  findCommunityByIdAndRoomNumber: jest.fn(),
  findActiveOrLatestServiceRow: jest.fn(),
  findOpenServiceRowByCuidAndServiceType: jest.fn(),
  listOpenServiceRowsForPatient: listOpenServiceRowsForPatientMock,
  listOpenServiceRowsByCuidAndServiceType: listOpenServiceRowsByCuidAndServiceTypeMock,
  findOpenOffPremEpisode: jest.fn(),
  upsertByFields: upsertByFieldsMock,
  upsertOffPremEpisodeByEpisodeId: jest.fn(),
  updateRecordById: updateRecordByIdMock,
}));

jest.mock('../../../src/integrations/caspio/caspioCommunityEnrichment.js', () => ({
  getCommunityEnrichment: getCommunityEnrichmentMock,
}));

jest.mock('../../../src/integrations/alisClient.js', () => ({
  fetchAllResidentData: jest.fn(),
  resolveAlisCredentials: jest.fn(),
}));

jest.mock('../../../src/config/env.js', () => ({
  env: {
    CASPIO_TABLE_NAME: 'CarePatientTable_API',
    CASPIO_SERVICE_TABLE_NAME: 'Service_Table_API',
    CASPIO_OFF_PREM_HISTORY_TABLE_NAME: 'PatientOffPremHistory_API',
  },
}));

jest.mock('../../../src/config/logger.js', () => ({
  logger: {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));

jest.mock('../../../src/domains/eventIssues.js', () => ({
  errorToIssueDetails: jest.fn((error: unknown) => error),
  recordEventIssue: recordEventIssueMock,
}));

import type { AlisPayload } from '../../../src/integrations/alis/types.js';
import { reconcileResidentServiceSnapshot } from '../../../src/integrations/caspio/eventOrchestrator.js';

function payload(overrides?: {
  classification?: string;
  roomNumber?: string;
  startDate?: string;
  endDate?: string | null;
  firstName?: string;
  lastName?: string;
}): AlisPayload {
  return {
    success: true,
    residentId: 71703,
    timestamp: '2026-04-02T12:00:00.000Z',
    apiBase: 'https://api.alisonline.com',
    data: {
      resident: {
        ResidentId: 71703,
        Status: 'CurrentResident',
        Classification: overrides?.classification ?? 'Assisted Living',
        FirstName: overrides?.firstName,
        LastName: overrides?.lastName,
      },
      basicInfo: { ResidentId: 71703 },
      insurance: [],
      roomAssignments: [
        {
          RoomNumber: overrides?.roomNumber ?? '101',
          StartDate: overrides?.startDate,
          EndDate: overrides?.endDate === undefined ? undefined : overrides.endDate ?? undefined,
          IsPrimary: true,
        },
      ],
      diagnosesAndAllergies: [],
      contacts: [],
      community: { CommunityName: 'Test Community' },
    },
    counts: {
      insurance: 0,
      roomAssignments: 1,
      diagnosesAndAllergies: 0,
      contacts: 0,
    },
  };
}

describe('reconcileResidentServiceSnapshot', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    upsertByFieldsMock.mockResolvedValue({ action: 'insert', id: 'new-id' });
    updateRecordByIdMock.mockResolvedValue(undefined);
    listOpenServiceRowsByCuidAndServiceTypeMock.mockResolvedValue([]);
    getCommunityEnrichmentMock.mockResolvedValue({
      CUID: '259',
      CommunityName: 'Test Community',
      CommunityGroup: 'Group A',
    });
  });

  it('does not write when the open service row already matches classification and room', async () => {
    listOpenServiceRowsForPatientMock.mockResolvedValue([
      {
        id: 'svc-1',
        record: {
          ServiceType: 'Assisted Living',
          CUID: '259',
          RoomNumber: '101',
          StartDate: '01/10/2026',
        },
      },
    ]);

    const result = await reconcileResidentServiceSnapshot({
      companyId: 10,
      residentId: 71703,
      communityId: 113,
      payload: payload({ startDate: '2026-04-02' }),
    });

    expect(result).toBe('unchanged');
    expect(updateRecordByIdMock).not.toHaveBeenCalled();
    expect(upsertByFieldsMock).not.toHaveBeenCalled();
  });

  it('closes a duplicate open row and keeps the line whose start date matches the room assignment', async () => {
    listOpenServiceRowsForPatientMock.mockResolvedValue([
      {
        id: 'svc-move-in',
        record: {
          ServiceType: 'Assisted Living',
          CUID: '259',
          RoomNumber: '101',
          StartDate: '04/01/2026',
        },
      },
      {
        id: 'svc-assignment',
        record: {
          ServiceType: 'Assisted Living',
          CUID: '259',
          RoomNumber: '101',
          StartDate: '04/02/2026',
        },
      },
    ]);

    const result = await reconcileResidentServiceSnapshot({
      companyId: 10,
      residentId: 71703,
      communityId: 113,
      payload: payload({ startDate: '2026-04-02' }),
    });

    expect(result).toBe('unchanged');
    expect(updateRecordByIdMock).toHaveBeenCalledWith('Service_Table_API', 'svc-move-in', {
      EndDate: '04/02/2026',
    });
    expect(updateRecordByIdMock).not.toHaveBeenCalledWith(
      'Service_Table_API',
      'svc-assignment',
      expect.anything(),
    );
    expect(upsertByFieldsMock).not.toHaveBeenCalled();
  });

  it('writes ResidentName on a matching open row without opening a new service line', async () => {
    listOpenServiceRowsForPatientMock.mockResolvedValue([
      {
        id: 'svc-1',
        record: {
          ServiceType: 'Assisted Living',
          CUID: '259',
          RoomNumber: '101',
          StartDate: '01/10/2026',
          ResidentName: '',
        },
      },
    ]);

    const result = await reconcileResidentServiceSnapshot({
      companyId: 10,
      residentId: 71703,
      communityId: 113,
      payload: payload({ startDate: '2026-04-02', firstName: 'Ada', lastName: 'Lovelace' }),
    });

    expect(result).toBe('unchanged');
    expect(updateRecordByIdMock).toHaveBeenCalledWith('Service_Table_API', 'svc-1', {
      ResidentName: 'Ada Lovelace',
    });
    expect(upsertByFieldsMock).not.toHaveBeenCalled();
  });

  it('closes the open row and opens a new one when only the classification changed', async () => {
    listOpenServiceRowsForPatientMock.mockImplementation(
      async (params: { cuid?: string }) => {
        const row = {
          id: 'svc-1',
          record: {
            ServiceType: 'Assisted Living',
            CUID: '259',
            RoomNumber: '101',
            StartDate: '01/10/2026',
          },
        };
        if (params.cuid && params.cuid !== '259') return [];
        return [row];
      },
    );

    const result = await reconcileResidentServiceSnapshot({
      companyId: 10,
      residentId: 71703,
      communityId: 113,
      payload: payload({ classification: 'Memory Care', startDate: '2026-04-02' }),
    });

    expect(result).toBe('service_changed');
    expect(updateRecordByIdMock).toHaveBeenCalledWith('Service_Table_API', 'svc-1', {
      EndDate: '04/02/2026',
    });
    expect(upsertByFieldsMock).toHaveBeenCalledWith(
      'Service_Table_API',
      expect.arrayContaining([
        { field: 'CUID', value: '259' },
        { field: 'PatientNumber', value: '71703' },
        { field: 'ServiceType', value: 'Memory Care' },
        { field: 'StartDate', value: '04/02/2026' },
      ]),
      expect.objectContaining({
        PatientNumber: '71703',
        CUID: '259',
        RoomNumber: '101',
        ServiceType: 'Memory Care',
        StartDate: '04/02/2026',
        CommunityName: 'Test Community',
        CommunityGroup: 'Group A',
      }),
    );
    expect(upsertByFieldsMock).not.toHaveBeenCalledWith(
      'Service_Table_API',
      expect.anything(),
      expect.objectContaining({ ServiceType: 'Vacant' }),
    );
  });

  it('runs the room-change workflow when the open service row is on a different room', async () => {
    listOpenServiceRowsForPatientMock.mockImplementation(
      async (params: { cuid?: string }) => {
        const row = {
          id: 'svc-old',
          record: {
            ServiceType: 'Assisted Living',
            CUID: '111',
            RoomNumber: '54',
            StartDate: '01/10/2026',
          },
        };
        if (!params.cuid || params.cuid === '111') return [row];
        return [];
      },
    );
    getCommunityEnrichmentMock.mockImplementation(
      async (_communityId: number, room?: string | number | null) => {
        if (String(room) === '54') {
          return { CUID: '111', CommunityName: 'Test Community', CommunityGroup: 'Group A' };
        }
        return { CUID: '222', CommunityName: 'Test Community', CommunityGroup: 'Group A' };
      },
    );
    listOpenServiceRowsByCuidAndServiceTypeMock.mockImplementation(
      async (params: { cuid: string; serviceType: string }) => {
        if (params.cuid === '222' && params.serviceType === 'Vacant') {
          return [{ id: 'vac-new', record: { ServiceType: 'Vacant', CUID: '222' } }];
        }
        return [];
      },
    );

    const result = await reconcileResidentServiceSnapshot({
      companyId: 10,
      residentId: 71703,
      communityId: 113,
      payload: payload({
        roomNumber: '53',
        startDate: '2026-04-02',
        firstName: 'Ada',
        lastName: 'Lovelace',
      }),
    });

    expect(result).toBe('room_changed');
    expect(updateRecordByIdMock).toHaveBeenCalledWith('Service_Table_API', 'svc-old', {
      EndDate: '04/02/2026',
    });
    expect(upsertByFieldsMock).toHaveBeenCalledWith(
      'Service_Table_API',
      expect.arrayContaining([
        { field: 'CUID', value: '111' },
        { field: 'ServiceType', value: 'Vacant' },
        { field: 'StartDate', value: '04/02/2026' },
      ]),
      expect.objectContaining({
        CUID: '111',
        RoomNumber: '54',
        ServiceType: 'Vacant',
        StartDate: '04/02/2026',
      }),
    );
    const vacantWrite = upsertByFieldsMock.mock.calls.find(
      (call) => call[2]?.ServiceType === 'Vacant',
    );
    expect(vacantWrite?.[2].ResidentName).toBeUndefined();
    expect(upsertByFieldsMock).toHaveBeenCalledWith(
      'Service_Table_API',
      expect.arrayContaining([
        { field: 'CUID', value: '222' },
        { field: 'PatientNumber', value: '71703' },
        { field: 'ServiceType', value: 'Assisted Living' },
        { field: 'StartDate', value: '04/02/2026' },
      ]),
      expect.objectContaining({
        PatientNumber: '71703',
        CUID: '222',
        RoomNumber: '53',
        ServiceType: 'Assisted Living',
        StartDate: '04/02/2026',
        ResidentName: 'Ada Lovelace',
      }),
    );
    expect(updateRecordByIdMock).toHaveBeenCalledWith('Service_Table_API', 'vac-new', {
      EndDate: '04/02/2026',
    });
  });

  it('creates the first service row when none is open, using the room assignment start date', async () => {
    listOpenServiceRowsForPatientMock.mockResolvedValue([]);
    listOpenServiceRowsByCuidAndServiceTypeMock.mockResolvedValue([
      { id: 'vac-1', record: { ServiceType: 'Vacant', CUID: '259' } },
    ]);

    const result = await reconcileResidentServiceSnapshot({
      companyId: 10,
      residentId: 71703,
      communityId: 113,
      payload: payload({ startDate: '2026-04-02', firstName: 'Ada', lastName: 'Lovelace' }),
    });

    expect(result).toBe('created');
    expect(upsertByFieldsMock).toHaveBeenCalledWith(
      'Service_Table_API',
      expect.arrayContaining([
        { field: 'PatientNumber', value: '71703' },
        { field: 'ServiceType', value: 'Assisted Living' },
        { field: 'StartDate', value: '04/02/2026' },
      ]),
      expect.objectContaining({
        StartDate: '04/02/2026',
        ServiceType: 'Assisted Living',
        ResidentName: 'Ada Lovelace',
      }),
    );
    expect(updateRecordByIdMock).toHaveBeenCalledWith('Service_Table_API', 'vac-1', {
      EndDate: '04/02/2026',
    });
  });

  it('uses assignmentDateUTC as the service start when StartDate is absent', async () => {
    listOpenServiceRowsForPatientMock.mockResolvedValue([]);
    listOpenServiceRowsByCuidAndServiceTypeMock.mockResolvedValue([]);
    const source = payload({ startDate: undefined, roomNumber: '110' });
    source.data.roomAssignments = [
      {
        roomNumber: '110',
        assignmentDateUTC: '2026-04-02T05:00:00.0000000',
        endDateUTC: null,
        isActiveAssignment: true,
        bedLetter: 'A',
      },
    ];

    const result = await reconcileResidentServiceSnapshot({
      companyId: 10,
      residentId: 71703,
      communityId: 113,
      payload: source,
    });

    expect(result).toBe('created');
    expect(upsertByFieldsMock).toHaveBeenCalledWith(
      'Service_Table_API',
      expect.arrayContaining([{ field: 'StartDate', value: '04/02/2026 01:00:00' }]),
      expect.objectContaining({
        RoomNumber: '110 A',
        StartDate: '04/02/2026 01:00:00',
        ServiceType: 'Assisted Living',
      }),
    );
  });

  it('looks up the Caspio room with the bed when the bare room has no CUID', async () => {
    listOpenServiceRowsForPatientMock.mockResolvedValue([]);
    getCommunityEnrichmentMock.mockImplementation(async (_communityId: number, room?: string | number | null) => {
      if (String(room) === '110 A') {
        return { CUID: '259', CommunityName: 'Test Community', CommunityGroup: 'Group A' };
      }
      return { CommunityName: 'Test Community', CommunityGroup: 'Group A' };
    });
    const source = payload({ startDate: '2026-04-02', roomNumber: '110' });
    source.data.roomAssignments = [
      {
        roomNumber: '110',
        StartDate: '2026-04-02',
        bedLetter: 'A',
        isActiveAssignment: true,
      },
    ];

    const result = await reconcileResidentServiceSnapshot({
      companyId: 10,
      residentId: 71703,
      communityId: 113,
      payload: source,
    });

    expect(result).toBe('created');
    expect(getCommunityEnrichmentMock).toHaveBeenCalledWith(113, '110 A', 'Test Community');
    expect(upsertByFieldsMock).toHaveBeenCalledWith(
      'Service_Table_API',
      expect.anything(),
      expect.objectContaining({ RoomNumber: '110 A', CUID: '259' }),
    );
  });

  it('skips the service table when the open room assignment has no start date', async () => {
    listOpenServiceRowsForPatientMock.mockResolvedValue([]);

    const result = await reconcileResidentServiceSnapshot({
      companyId: 10,
      residentId: 71703,
      communityId: 113,
      payload: payload({ startDate: undefined }),
    });

    expect(result).toBe('skipped_missing_room_start');
    expect(updateRecordByIdMock).not.toHaveBeenCalled();
    expect(upsertByFieldsMock).not.toHaveBeenCalled();
  });
});
