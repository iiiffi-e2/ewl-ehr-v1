const findRecordByFieldsMock = jest.fn();
const findByPatientNumberMock = jest.fn();
const findCommunityByIdAndRoomNumberMock = jest.fn();
const findActiveOrLatestServiceRowMock = jest.fn();
const findOpenServiceRowByCuidAndServiceTypeMock = jest.fn();
const listOpenServiceRowsForPatientMock = jest.fn();
const listOpenServiceRowsByCuidAndServiceTypeMock = jest.fn();
const findOpenOffPremEpisodeMock = jest.fn();
const upsertByFieldsMock = jest.fn();
const upsertOffPremEpisodeByEpisodeIdMock = jest.fn();
const updateRecordByIdMock = jest.fn();
const getCommunityEnrichmentMock = jest.fn();
const fetchAllResidentDataMock = jest.fn();
const resolveAlisCredentialsMock = jest.fn();
const recordEventIssueMock = jest.fn();

jest.mock('../../../src/integrations/caspio/caspioClient.js', () => ({
  findRecordByFields: findRecordByFieldsMock,
  findByPatientNumber: findByPatientNumberMock,
  findCommunityByIdAndRoomNumber: findCommunityByIdAndRoomNumberMock,
  findActiveOrLatestServiceRow: findActiveOrLatestServiceRowMock,
  findOpenServiceRowByCuidAndServiceType: findOpenServiceRowByCuidAndServiceTypeMock,
  listOpenServiceRowsForPatient: listOpenServiceRowsForPatientMock,
  listOpenServiceRowsByCuidAndServiceType: listOpenServiceRowsByCuidAndServiceTypeMock,
  findOpenOffPremEpisode: findOpenOffPremEpisodeMock,
  upsertByFields: upsertByFieldsMock,
  upsertOffPremEpisodeByEpisodeId: upsertOffPremEpisodeByEpisodeIdMock,
  updateRecordById: updateRecordByIdMock,
}));

jest.mock('../../../src/integrations/caspio/caspioCommunityEnrichment.js', () => ({
  getCommunityEnrichment: getCommunityEnrichmentMock,
}));

jest.mock('../../../src/integrations/alisClient.js', () => ({
  fetchAllResidentData: fetchAllResidentDataMock,
  resolveAlisCredentials: resolveAlisCredentialsMock,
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

import { handleAlisEvent } from '../../../src/integrations/caspio/eventOrchestrator.js';
import { clearResidentEventStateForTests } from '../../../src/workers/residentEventLock.js';

describe('eventOrchestrator service-table scenarios', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    clearResidentEventStateForTests();
    resolveAlisCredentialsMock.mockResolvedValue({ username: 'u', password: 'p' });
    fetchAllResidentDataMock.mockReset();
    fetchAllResidentDataMock.mockResolvedValue({
      resident: {
        Classification: 'Assisted Living',
        ProductType: 'Assisted Living',
        PhysicalMoveInDate: '2026-01-10',
        FirstName: 'Ada',
        LastName: 'Lovelace',
      },
      basicInfo: {},
      insurance: [],
      roomAssignments: [],
      diagnosesAndAllergies: [],
      contacts: [],
      community: null,
    });
    getCommunityEnrichmentMock.mockResolvedValue({
      CUID: '259',
      CommunityName: 'Test Community',
    });
    findCommunityByIdAndRoomNumberMock.mockResolvedValue({
      found: true,
      record: { CUID: '259', CommunityName: 'Test Community', RoomNumber: '101' },
    });
    findActiveOrLatestServiceRowMock.mockResolvedValue({
      found: true,
      id: 'svc-1',
      record: { ServiceType: 'Assisted Living', StartDate: '2026-01-10' },
    });
    findOpenServiceRowByCuidAndServiceTypeMock.mockResolvedValue({ found: false });
    listOpenServiceRowsForPatientMock.mockResolvedValue([
      { id: 'svc-1', record: { ServiceType: 'Assisted Living', StartDate: '2026-01-10' } },
    ]);
    listOpenServiceRowsByCuidAndServiceTypeMock.mockResolvedValue([]);
    upsertByFieldsMock.mockResolvedValue({ action: 'update', id: 'id-1' });
    findRecordByFieldsMock.mockResolvedValue({
      found: true,
      id: 'patient-1',
      record: { PatientNumber: '70508', CUID: '259' },
    });
    findOpenOffPremEpisodeMock.mockResolvedValue({ found: false });
    upsertOffPremEpisodeByEpisodeIdMock.mockResolvedValue({ action: 'insert', id: 'ep-1' });
  });

  it('move_in creates service row with Move_in_Date start', async () => {
    const event = {
      CompanyKey: 'appstoresandbox',
      CommunityId: 113,
      EventType: 'residents.move_in',
      EventMessageId: 'evt-move-in',
      EventMessageDate: '2026-01-15T10:00:00Z',
      NotificationData: {
        ResidentId: 70508,
        RoomNumber: '101',
      },
    };

    await handleAlisEvent(event, 10, 'appstoresandbox');

    expect(upsertByFieldsMock).toHaveBeenCalledWith(
      'Service_Table_API',
      expect.arrayContaining([
        { field: 'CUID', value: '259' },
        { field: 'StartDate', value: '01/10/2026' },
        { field: 'PatientNumber', value: '70508' },
        { field: 'ServiceType', value: 'Assisted Living' },
      ]),
      expect.objectContaining({
        PatientNumber: '70508',
        CUID: '259',
        RoomNumber: '101',
        CommunityName: 'Test Community',
        ServiceType: 'Assisted Living',
        StartDate: '01/10/2026',
        ResidentName: 'Ada Lovelace',
      }),
    );
  });

  it('move_in uses Classification from basicInfo when resident classification is missing', async () => {
    fetchAllResidentDataMock.mockResolvedValueOnce({
      resident: {
        ProductType: '',
        PhysicalMoveInDate: '2026-01-10',
      },
      basicInfo: {
        Classification: 'Assisted Living',
      },
      insurance: [],
      roomAssignments: [],
      diagnosesAndAllergies: [],
      contacts: [],
      community: null,
    });

    const event = {
      CompanyKey: 'appstoresandbox',
      CommunityId: 113,
      EventType: 'residents.move_in',
      EventMessageId: 'evt-move-in-basicinfo-classification',
      EventMessageDate: '2026-01-15T10:00:00Z',
      NotificationData: {
        ResidentId: 70508,
        RoomNumber: '101',
      },
    };

    await handleAlisEvent(event, 10, 'appstoresandbox');

    expect(upsertByFieldsMock).toHaveBeenCalledWith(
      'Service_Table_API',
      expect.any(Array),
      expect.objectContaining({
        PatientNumber: '70508',
        ServiceType: 'Assisted Living',
      }),
    );
  });

  it('move_in uses event room number fallback for RoomNumber', async () => {
    fetchAllResidentDataMock.mockResolvedValueOnce({
      resident: {
        Classification: 'Assisted Living',
        ProductType: 'Assisted Living',
        PhysicalMoveInDate: '2026-01-10',
      },
      basicInfo: {},
      insurance: [],
      roomAssignments: [],
      diagnosesAndAllergies: [],
      contacts: [],
      community: null,
    });

    const event = {
      CompanyKey: 'appstoresandbox',
      CommunityId: 113,
      EventType: 'residents.move_in',
      EventMessageId: 'evt-move-in-room-fallback',
      EventMessageDate: '2026-01-15T10:00:00Z',
      NotificationData: {
        ResidentId: 70508,
        RoomsAssigned: [{ RoomNumber: '49' }],
      },
    };

    await handleAlisEvent(event, 10, 'appstoresandbox');

    expect(upsertByFieldsMock).toHaveBeenCalledWith(
      'CarePatientTable_API',
      expect.any(Array),
      expect.objectContaining({
        PatientNumber: '70508',
        RoomNumber: '49',
      }),
    );
  });

  it('move_out closes end date on latest service row', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-01-21T14:00:00Z'));
    const event = {
      CompanyKey: 'appstoresandbox',
      CommunityId: 113,
      EventType: 'residents.move_out',
      EventMessageId: 'evt-move-out',
      EventMessageDate: '2026-01-20T10:00:00Z',
      NotificationData: {
        ResidentId: 70508,
        RoomNumber: '101',
        MoveOutDate: '2026-01-20',
      },
    };

    try {
      await handleAlisEvent(event, 10, 'appstoresandbox');

      expect(updateRecordByIdMock).toHaveBeenCalledWith('Service_Table_API', 'svc-1', {
        EndDate: '01/20/2026 05:00:00',
      });
      const vacantWrites = upsertByFieldsMock.mock.calls.filter((call) => {
        if (call[0] !== 'Service_Table_API') return false;
        const row = call[2] as Record<string, unknown>;
        return row?.ServiceType === 'Vacant';
      });
      expect(vacantWrites).toHaveLength(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it('room_unassigned marks patient room Unassigned and opens a room-level vacancy', async () => {
    findRecordByFieldsMock.mockResolvedValueOnce({
      found: true,
      id: 'patient-1',
      record: { PatientNumber: '71840', CUID: '259', RoomNumber: '50' },
    });

    const event = {
      CompanyKey: 'appstoresandbox',
      CommunityId: 113,
      EventType: 'resident.room_unassigned',
      EventMessageId: '639157553181993000',
      EventMessageDate: '2026-05-30T16:28:38Z',
      NotificationData: {
        ResidentId: 71840,
        AsOfDateUTC: '2026-05-30T05:00:00Z',
        AssignedRoom: null,
        AssignedUnitId: null,
        UnassignedRoom: '50',
        UnassignedUnitId: 2038,
        AssignedOccupantType: null,
        UnassignedOccupantType: 'Primary',
      },
    };

    await handleAlisEvent(event, 10, 'appstoresandbox');

    expect(updateRecordByIdMock).toHaveBeenCalledWith('CarePatientTable_API', 'patient-1', {
      PatientNumber: '71840',
      RoomNumber: 'Unassigned',
    });

    expect(updateRecordByIdMock).toHaveBeenCalledWith('Service_Table_API', 'svc-1', {
      EndDate: '05/30/2026 01:00:00',
    });

    const vacantCall = upsertByFieldsMock.mock.calls.find((call) => {
      if (call[0] !== 'Service_Table_API') return false;
      const row = call[2] as Record<string, unknown>;
      return row?.ServiceType === 'Vacant';
    });
    expect(vacantCall).toBeDefined();
    const vacantFilters = vacantCall?.[1] as Array<{ field: string }>;
    expect(vacantFilters.some((f) => f.field === 'PatientNumber')).toBe(false);
    const vacantRow = vacantCall?.[2] as Record<string, unknown>;
    expect(vacantRow).toEqual(
      expect.objectContaining({
        CUID: '259',
        ServiceType: 'Vacant',
        StartDate: '05/30/2026 01:00:00',
      }),
    );
    expect(vacantRow.PatientNumber).toBeUndefined();

    expect(updateRecordByIdMock).not.toHaveBeenCalledWith(
      'CarePatientTable_API',
      'patient-1',
      expect.objectContaining({ Move_Out_Date: expect.anything() }),
    );
  });

  it('classification change closes old row and creates new row at event date', async () => {
    fetchAllResidentDataMock.mockResolvedValueOnce({
      resident: { Classification: 'Memory Care', ProductType: 'Memory Care' },
      basicInfo: {},
      insurance: [],
      roomAssignments: [],
      diagnosesAndAllergies: [],
      contacts: [],
      community: null,
    });
    findActiveOrLatestServiceRowMock.mockResolvedValueOnce({
      found: true,
      id: 'svc-old',
      record: { ServiceType: 'Assisted Living', StartDate: '2026-01-10' },
    });

    const event = {
      CompanyKey: 'appstoresandbox',
      CommunityId: 113,
      EventType: 'residents.basic_info_updated',
      EventMessageId: 'evt-service-change',
      EventMessageDate: '2026-01-22T12:00:00Z',
      NotificationData: {
        ResidentId: 70508,
        RoomNumber: '101',
        Classification: 'Memory Care',
      },
    };

    await handleAlisEvent(event, 10, 'appstoresandbox');

    expect(updateRecordByIdMock).toHaveBeenCalledWith('Service_Table_API', 'svc-old', {
      EndDate: '01/22/2026 07:00:00',
    });
    expect(upsertByFieldsMock).toHaveBeenCalledWith(
      'Service_Table_API',
      expect.arrayContaining([
        { field: 'CUID', value: '259' },
        { field: 'StartDate', value: '01/22/2026 07:00:00' },
        { field: 'PatientNumber', value: '70508' },
        { field: 'ServiceType', value: 'Memory Care' },
      ]),
      expect.objectContaining({
        PatientNumber: '70508',
        CUID: '259',
        RoomNumber: '101',
        CommunityName: 'Test Community',
        ServiceType: 'Memory Care',
        StartDate: '01/22/2026 07:00:00',
      }),
    );
  });

  it('basic_info_updated skips service table when classification matches active row', async () => {
    const residentPayload = {
      resident: { Classification: 'Assisted Living', ProductType: 'Assisted Living' },
      basicInfo: {},
      insurance: [],
      roomAssignments: [],
      diagnosesAndAllergies: [],
      contacts: [],
      community: null,
    };
    fetchAllResidentDataMock
      .mockResolvedValueOnce({ ...residentPayload })
      .mockResolvedValueOnce({ ...residentPayload });
    findActiveOrLatestServiceRowMock.mockResolvedValueOnce({
      found: true,
      id: 'svc-same',
      record: { ServiceType: 'Assisted Living', StartDate: '2026-01-10' },
    });

    const event = {
      CompanyKey: 'appstoresandbox',
      CommunityId: 113,
      EventType: 'residents.basic_info_updated',
      EventMessageId: 'evt-no-svc-change-active',
      EventMessageDate: '2026-01-22T12:00:00Z',
      NotificationData: {
        ResidentId: 70508,
        RoomNumber: '101',
      },
    };

    await handleAlisEvent(event, 10, 'appstoresandbox');

    const serviceWrites = upsertByFieldsMock.mock.calls.filter((c) => c[0] === 'Service_Table_API');
    expect(serviceWrites).toHaveLength(0);
    expect(updateRecordByIdMock).toHaveBeenCalledWith(
      'CarePatientTable_API',
      'patient-1',
      expect.any(Object),
    );
  });

  it('basic_info_updated creates service row when latest matching CUID row is closed with same service type', async () => {
    const residentPayload = {
      resident: { Classification: 'Assisted Living', ProductType: 'Assisted Living' },
      basicInfo: {},
      insurance: [],
      roomAssignments: [],
      diagnosesAndAllergies: [],
      contacts: [],
      community: null,
    };
    fetchAllResidentDataMock
      .mockResolvedValueOnce({ ...residentPayload })
      .mockResolvedValueOnce({ ...residentPayload });
    findActiveOrLatestServiceRowMock.mockResolvedValueOnce({
      found: true,
      id: 'svc-closed',
      record: {
        ServiceType: 'Assisted Living',
        StartDate: '2026-01-01',
        EndDate: '01/15/2026 12:00:00',
      },
    });

    const event = {
      CompanyKey: 'appstoresandbox',
      CommunityId: 113,
      EventType: 'residents.basic_info_updated',
      EventMessageId: 'evt-no-svc-change-closed',
      EventMessageDate: '2026-01-22T12:00:00Z',
      NotificationData: {
        ResidentId: 70508,
        RoomNumber: '101',
      },
    };

    await handleAlisEvent(event, 10, 'appstoresandbox');

    const serviceWrites = upsertByFieldsMock.mock.calls.filter((c) => c[0] === 'Service_Table_API');
    expect(serviceWrites).toHaveLength(1);
    expect(upsertByFieldsMock).toHaveBeenCalledWith(
      'Service_Table_API',
      expect.arrayContaining([
        { field: 'CUID', value: '259' },
        { field: 'PatientNumber', value: '70508' },
        { field: 'ServiceType', value: 'Assisted Living' },
      ]),
      expect.objectContaining({
        PatientNumber: '70508',
        CUID: '259',
        ServiceType: 'Assisted Living',
        StartDate: '01/22/2026 07:00:00',
      }),
    );
  });

  it('basic_info_updated creates service row when latest matching CUID row is closed with different service type', async () => {
    const residentPayload = {
      resident: { Classification: 'Memory Care', ProductType: 'Memory Care' },
      basicInfo: {},
      insurance: [],
      roomAssignments: [],
      diagnosesAndAllergies: [],
      contacts: [],
      community: null,
    };
    fetchAllResidentDataMock.mockResolvedValueOnce({ ...residentPayload });
    findActiveOrLatestServiceRowMock.mockResolvedValueOnce({
      found: true,
      id: 'svc-closed',
      record: {
        ServiceType: 'Assisted Living',
        StartDate: '2026-01-01',
        EndDate: '01/15/2026 12:00:00',
      },
    });

    const event = {
      CompanyKey: 'appstoresandbox',
      CommunityId: 113,
      EventType: 'residents.basic_info_updated',
      EventMessageId: 'evt-svc-change-closed',
      EventMessageDate: '2026-01-22T12:00:00Z',
      NotificationData: {
        ResidentId: 70508,
        RoomNumber: '101',
        Classification: 'Memory Care',
      },
    };

    await handleAlisEvent(event, 10, 'appstoresandbox');

    const serviceWrites = upsertByFieldsMock.mock.calls.filter((c) => c[0] === 'Service_Table_API');
    expect(serviceWrites).toHaveLength(1);
    expect(upsertByFieldsMock).toHaveBeenCalledWith(
      'Service_Table_API',
      expect.arrayContaining([
        { field: 'CUID', value: '259' },
        { field: 'PatientNumber', value: '70508' },
        { field: 'ServiceType', value: 'Memory Care' },
      ]),
      expect.objectContaining({
        PatientNumber: '70508',
        CUID: '259',
        ServiceType: 'Memory Care',
        StartDate: '01/22/2026 07:00:00',
      }),
    );
  });

  it('basic_info_updated re-fetches classification when first read is unchanged', async () => {
    fetchAllResidentDataMock
      // initial fetch in handleUpdateEvent returns stale/old classification
      .mockResolvedValueOnce({
        resident: { Classification: 'Declined', ProductType: 'Declined' },
        basicInfo: {},
        insurance: [],
        roomAssignments: [{ RoomNumber: '53', IsPrimary: true }],
        diagnosesAndAllergies: [],
        contacts: [],
        community: null,
      })
      // second fetch in service comparison returns updated classification
      .mockResolvedValueOnce({
        resident: { Classification: 'Memory Care', ProductType: 'Memory Care' },
        basicInfo: {},
        insurance: [],
        roomAssignments: [{ RoomNumber: '53', IsPrimary: true }],
        diagnosesAndAllergies: [],
        contacts: [],
        community: null,
      });

    findRecordByFieldsMock.mockResolvedValueOnce({
      found: true,
      id: 'patient-1',
      record: { PatientNumber: '70508', CUID: '259', RoomNumber: '53' },
    });
    findCommunityByIdAndRoomNumberMock.mockResolvedValueOnce({
      found: true,
      record: { CUID: '259', CommunityName: 'Test Community' },
    });
    findActiveOrLatestServiceRowMock.mockResolvedValueOnce({
      found: true,
      id: 'svc-old',
      record: { ServiceType: 'Declined', StartDate: '2026-01-10' },
    });

    const event = {
      CompanyKey: 'appstoresandbox',
      CommunityId: 113,
      EventType: 'residents.basic_info_updated',
      EventMessageId: 'evt-service-change-refetch',
      EventMessageDate: '2026-01-22T12:00:00Z',
      NotificationData: {
        ResidentId: 70508,
      },
    };

    await handleAlisEvent(event, 10, 'appstoresandbox');

    expect(updateRecordByIdMock).toHaveBeenCalledWith('Service_Table_API', 'svc-old', {
      EndDate: '01/22/2026 07:00:00',
    });
    expect(upsertByFieldsMock).toHaveBeenCalledWith(
      'Service_Table_API',
      expect.any(Array),
      expect.objectContaining({
        PatientNumber: '70508',
        CUID: '259',
        RoomNumber: '53',
        CommunityName: 'Test Community',
        ServiceType: 'Memory Care',
        StartDate: '01/22/2026 07:00:00',
      }),
    );
  });

  it('classification change treats default EndDate sentinel as active and closes previous row', async () => {
    fetchAllResidentDataMock.mockResolvedValueOnce({
      resident: { Classification: 'Memory Care', ProductType: 'Memory Care' },
      basicInfo: {},
      insurance: [],
      roomAssignments: [],
      diagnosesAndAllergies: [],
      contacts: [],
      community: null,
    });
    findActiveOrLatestServiceRowMock.mockResolvedValueOnce({
      found: true,
      id: 'svc-default-enddate',
      record: {
        ServiceType: 'Assisted Living',
        StartDate: '2026-01-10',
        EndDate: '01/01/1900 00:00:00',
      },
    });

    const event = {
      CompanyKey: 'appstoresandbox',
      CommunityId: 113,
      EventType: 'residents.basic_info_updated',
      EventMessageId: 'evt-service-change-sentinel-enddate',
      EventMessageDate: '2026-01-22T12:00:00Z',
      NotificationData: {
        ResidentId: 70508,
        RoomNumber: '101',
        Classification: 'Memory Care',
      },
    };

    await handleAlisEvent(event, 10, 'appstoresandbox');

    expect(updateRecordByIdMock).toHaveBeenCalledWith('Service_Table_API', 'svc-default-enddate', {
      EndDate: '01/22/2026 07:00:00',
    });
    expect(upsertByFieldsMock).toHaveBeenCalledWith(
      'Service_Table_API',
      expect.arrayContaining([
        { field: 'StartDate', value: '01/22/2026 07:00:00' },
        { field: 'ServiceType', value: 'Memory Care' },
      ]),
      expect.objectContaining({
        PatientNumber: '70508',
        ServiceType: 'Memory Care',
        StartDate: '01/22/2026 07:00:00',
      }),
    );
  });

  it('basic_info_updated uses existing RoomNumber when event has no room', async () => {
    fetchAllResidentDataMock.mockResolvedValueOnce({
      resident: { Classification: 'Memory Care', ProductType: 'Memory Care' },
      basicInfo: {},
      insurance: [],
      roomAssignments: [],
      diagnosesAndAllergies: [],
      contacts: [],
      community: null,
    });
    findRecordByFieldsMock.mockResolvedValueOnce({
      found: true,
      id: 'patient-1',
      record: { PatientNumber: '70508', CUID: '259', RoomNumber: '53' },
    });
    findCommunityByIdAndRoomNumberMock.mockResolvedValueOnce({
      found: true,
      record: { CUID: '259', CommunityName: 'Test Community' },
    });
    findActiveOrLatestServiceRowMock.mockResolvedValueOnce({
      found: true,
      id: 'svc-old',
      record: { ServiceType: 'Assisted Living', StartDate: '2026-01-10' },
    });

    const event = {
      CompanyKey: 'appstoresandbox',
      CommunityId: 113,
      EventType: 'residents.basic_info_updated',
      EventMessageId: 'evt-service-change-no-room',
      EventMessageDate: '2026-01-22T12:00:00Z',
      NotificationData: {
        ResidentId: 70508,
        Classification: 'Memory Care',
      },
    };

    await handleAlisEvent(event, 10, 'appstoresandbox');

    expect(findCommunityByIdAndRoomNumberMock).toHaveBeenCalledWith(113, '53', 'Test Community');
    expect(upsertByFieldsMock).toHaveBeenCalledWith(
      'Service_Table_API',
      expect.any(Array),
      expect.objectContaining({
        PatientNumber: '70508',
        CUID: '259',
        ServiceType: 'Memory Care',
      }),
    );
  });

  it('basic_info_updated ignores fetched room assignment when resident rooms is null', async () => {
    fetchAllResidentDataMock.mockResolvedValueOnce({
      resident: { Classification: 'Memory Care', ProductType: 'Memory Care', rooms: null },
      basicInfo: {},
      insurance: [],
      roomAssignments: [{ RoomNumber: '77', IsPrimary: true }],
      diagnosesAndAllergies: [],
      contacts: [],
      community: null,
    });
    findRecordByFieldsMock.mockResolvedValueOnce({
      found: true,
      id: 'patient-1',
      record: { PatientNumber: '70508', CUID: '259', RoomNumber: '53' },
    });
    findCommunityByIdAndRoomNumberMock.mockResolvedValueOnce({
      found: true,
      record: { CUID: '259', CommunityName: 'Test Community' },
    });
    findActiveOrLatestServiceRowMock.mockResolvedValueOnce({
      found: true,
      id: 'svc-old',
      record: { ServiceType: 'Assisted Living', StartDate: '2026-01-10' },
    });

    const event = {
      CompanyKey: 'appstoresandbox',
      CommunityId: 113,
      EventType: 'residents.basic_info_updated',
      EventMessageId: 'evt-service-change-use-fetched-room',
      EventMessageDate: '2026-01-22T12:00:00Z',
      NotificationData: {
        ResidentId: 70508,
        Classification: 'Memory Care',
      },
    };

    await handleAlisEvent(event, 10, 'appstoresandbox');

    expect(findCommunityByIdAndRoomNumberMock).not.toHaveBeenCalledWith(113, '77', expect.any(String));
    expect(findCommunityByIdAndRoomNumberMock).toHaveBeenCalledWith(113, '53', 'Test Community');
  });

  it('basic_info_updated uses resident rooms room value before room assignment bed letter', async () => {
    getCommunityEnrichmentMock.mockResolvedValue({
      CUID: '893',
      CommunityName: 'YourLife Pensacola',
    });
    fetchAllResidentDataMock.mockResolvedValueOnce({
      resident: {
        Classification: 'Detect',
        ProductType: 'Detect',
        rooms: [{ roomNumber: '303', bed: 'A', room: '303' }],
      },
      basicInfo: {},
      insurance: [],
      roomAssignments: [
        {
          roomNumber: '303',
          bedLetter: 'A',
          occupantType: 'Primary',
          isActiveAssignment: true,
        },
      ],
      diagnosesAndAllergies: [],
      contacts: [],
      community: null,
    });
    findRecordByFieldsMock.mockResolvedValueOnce({
      found: true,
      id: 'patient-306636',
      record: {
        PatientNumber: '306636',
        CUID: '893',
        CommunityName: 'YourLife Pensacola',
        RoomNumber: '303',
      },
    });
    findCommunityByIdAndRoomNumberMock.mockImplementation((_communityId: number, room: string) => {
      if (room === '303') {
        return Promise.resolve({
          found: true,
          record: {
            CUID: '893',
            CommunityName: 'YourLife Pensacola',
            RoomNumber: '303',
          },
        });
      }
      return Promise.resolve({ found: false });
    });
    findActiveOrLatestServiceRowMock.mockResolvedValueOnce({
      found: true,
      id: 'svc-intervene',
      record: { ServiceType: 'Intervene 12', StartDate: '2026-04-23T04:00:00' },
    });

    const event = {
      CompanyKey: 'yourlife',
      CommunityId: 932,
      EventType: 'residents.basic_info_updated',
      EventMessageId: 'evt-main-resident-room',
      EventMessageDate: '2026-04-29T17:47:48Z',
      NotificationData: {
        ResidentId: 306636,
      },
    };

    await handleAlisEvent(event, 10, 'yourlife');

    expect(findCommunityByIdAndRoomNumberMock).toHaveBeenCalledWith(932, '303', 'YourLife Pensacola');
    expect(updateRecordByIdMock).toHaveBeenCalledWith(
      'CarePatientTable_API',
      'patient-306636',
      expect.objectContaining({
        RoomNumber: '303',
      }),
    );
    expect(recordEventIssueMock).not.toHaveBeenCalledWith(
      expect.objectContaining({
        stage: 'caspio_community_lookup',
        eventMessageId: 'evt-main-resident-room',
      }),
    );
    expect(upsertByFieldsMock).toHaveBeenCalledWith(
      'Service_Table_API',
      expect.arrayContaining([
        { field: 'CUID', value: '893' },
        { field: 'PatientNumber', value: '306636' },
        { field: 'ServiceType', value: 'Detect' },
      ]),
      expect.objectContaining({
        PatientNumber: '306636',
        CUID: '893',
        RoomNumber: '303',
        CommunityName: 'YourLife Pensacola',
        ServiceType: 'Detect',
      }),
    );
  });

  it('basic_info_updated writes matched base room when lettered single room falls back', async () => {
    getCommunityEnrichmentMock.mockResolvedValue({
      CUID: '154-cuid',
      CommunityName: 'Single Room Community',
    });
    fetchAllResidentDataMock.mockResolvedValueOnce({
      resident: {
        Classification: 'Detect',
        ProductType: 'Detect',
        rooms: [{ roomNumber: '154', bed: 'A', room: '154A' }],
      },
      basicInfo: {},
      insurance: [],
      roomAssignments: [],
      diagnosesAndAllergies: [],
      contacts: [],
      community: null,
    });
    findRecordByFieldsMock.mockResolvedValueOnce({
      found: true,
      id: 'patient-154',
      record: {
        PatientNumber: '154001',
        CUID: '154-cuid',
        CommunityName: 'Single Room Community',
        RoomNumber: '154',
      },
    });
    findCommunityByIdAndRoomNumberMock.mockImplementation((_communityId: number, room: string) => {
      if (room === '154A') {
        return Promise.resolve({
          found: true,
          record: {
            CUID: '154-cuid',
            CommunityName: 'Single Room Community',
            RoomNumber: '154',
          },
        });
      }
      return Promise.resolve({ found: false });
    });
    findActiveOrLatestServiceRowMock.mockResolvedValueOnce({
      found: true,
      id: 'svc-single-room',
      record: { ServiceType: 'Intervene 12', StartDate: '2026-04-23T04:00:00' },
    });

    const event = {
      CompanyKey: 'yourlife',
      CommunityId: 932,
      EventType: 'residents.basic_info_updated',
      EventMessageId: 'evt-single-room-letter-fallback',
      EventMessageDate: '2026-04-29T17:47:48Z',
      NotificationData: {
        ResidentId: 154001,
      },
    };

    await handleAlisEvent(event, 10, 'yourlife');

    expect(findCommunityByIdAndRoomNumberMock).toHaveBeenCalledWith(932, '154A', 'Single Room Community');
    expect(upsertByFieldsMock).toHaveBeenCalledWith(
      'Service_Table_API',
      expect.arrayContaining([
        { field: 'CUID', value: '154-cuid' },
        { field: 'PatientNumber', value: '154001' },
        { field: 'ServiceType', value: 'Detect' },
      ]),
      expect.objectContaining({
        PatientNumber: '154001',
        CUID: '154-cuid',
        RoomNumber: '154',
        CommunityName: 'Single Room Community',
        ServiceType: 'Detect',
      }),
    );
  });

  it('basic_info_updated preserves event lettered room when fetched assignment only has base room', async () => {
    getCommunityEnrichmentMock.mockResolvedValue({
      CUID: '935',
      CommunityName: 'YourLife Coconut Creek',
    });
    fetchAllResidentDataMock.mockResolvedValueOnce({
      resident: { Classification: 'Detect', ProductType: 'Detect' },
      basicInfo: {},
      insurance: [],
      roomAssignments: [{ RoomNumber: '111', IsPrimary: true, IsActiveAssignment: true }],
      diagnosesAndAllergies: [],
      contacts: [],
      community: null,
    });
    findRecordByFieldsMock.mockResolvedValueOnce({
      found: true,
      id: 'patient-1',
      record: {
        PatientNumber: '419598',
        CUID: '935',
        CommunityName: 'YourLife Coconut Creek',
        RoomNumber: '111 B',
      },
    });
    findCommunityByIdAndRoomNumberMock.mockImplementation((_communityId: number, room: string) => {
      if (room === '111B') {
        return Promise.resolve({
          found: true,
          record: {
            CUID: '935',
            CommunityName: 'YourLife Coconut Creek',
            RoomNumber: '111 B',
          },
        });
      }
      return Promise.resolve({ found: false });
    });
    findActiveOrLatestServiceRowMock.mockResolvedValueOnce({
      found: true,
      id: 'svc-old',
      record: { ServiceType: 'Intervene 12', StartDate: '2026-04-23T04:00:00' },
    });

    const event = {
      CompanyKey: 'appstoresandbox',
      CommunityId: 935,
      EventType: 'residents.basic_info_updated',
      EventMessageId: 'evt-lettered-room-base-only',
      EventMessageDate: '2026-04-29T10:57:34Z',
      NotificationData: {
        ResidentId: 419598,
        RoomNumber: '111 B',
      },
    };

    await handleAlisEvent(event, 10, 'appstoresandbox');

    expect(findCommunityByIdAndRoomNumberMock).toHaveBeenCalledWith(935, '111B', 'YourLife Coconut Creek');
    expect(updateRecordByIdMock).toHaveBeenCalledWith(
      'CarePatientTable_API',
      'patient-1',
      expect.objectContaining({
        RoomNumber: '111B',
      }),
    );
    expect(recordEventIssueMock).not.toHaveBeenCalledWith(
      expect.objectContaining({
        stage: 'caspio_community_lookup',
        eventMessageId: 'evt-lettered-room-base-only',
      }),
    );
    expect(upsertByFieldsMock).toHaveBeenCalledWith(
      'Service_Table_API',
      expect.arrayContaining([
        { field: 'CUID', value: '935' },
        { field: 'PatientNumber', value: '419598' },
        { field: 'ServiceType', value: 'Detect' },
      ]),
      expect.objectContaining({
        PatientNumber: '419598',
        CUID: '935',
        RoomNumber: '111B',
        CommunityName: 'YourLife Coconut Creek',
        ServiceType: 'Detect',
      }),
    );
  });

  it('basic_info_updated skips service write and logs issue when room lookup is missing', async () => {
    fetchAllResidentDataMock.mockResolvedValueOnce({
      resident: { Classification: 'Memory Care', ProductType: 'Memory Care' },
      basicInfo: {},
      insurance: [],
      roomAssignments: [{ RoomNumber: '111', IsPrimary: true, IsActiveAssignment: true }],
      diagnosesAndAllergies: [],
      contacts: [],
      community: null,
    });
    findRecordByFieldsMock.mockResolvedValueOnce({
      found: true,
      id: 'patient-1',
      record: {
        PatientNumber: '70508',
        CUID: '259',
        CommunityName: 'Test Community',
        RoomNumber: '111',
      },
    });
    findCommunityByIdAndRoomNumberMock.mockResolvedValueOnce({ found: false });
    findActiveOrLatestServiceRowMock.mockResolvedValueOnce({
      found: true,
      id: 'svc-unassigned',
      record: { ServiceType: 'Unassigned', StartDate: '2026-01-10' },
    });

    const event = {
      CompanyKey: 'appstoresandbox',
      CommunityId: 113,
      EventType: 'residents.basic_info_updated',
      EventMessageId: 'evt-service-change-room-missing',
      EventMessageDate: '2026-01-22T12:00:00Z',
      NotificationData: {
        ResidentId: 70508,
      },
    };

    await handleAlisEvent(event, 10, 'appstoresandbox');

    expect(updateRecordByIdMock).not.toHaveBeenCalledWith(
      'Service_Table_API',
      expect.any(String),
      expect.any(Object),
    );
    const serviceUpserts = upsertByFieldsMock.mock.calls.filter(
      (call) => call[0] === 'Service_Table_API',
    );
    expect(serviceUpserts).toHaveLength(0);
    expect(recordEventIssueMock).toHaveBeenCalledWith(
      expect.objectContaining({
        companyId: 10,
        eventType: 'residents.basic_info_updated',
        eventMessageId: 'evt-service-change-room-missing',
        residentId: 70508,
        communityId: 113,
        stage: 'caspio_community_lookup',
        severity: 'warning',
        details: { roomNumber: '111', communityName: 'Test Community' },
      }),
    );
  });

  it('does not create patient/service rows for residents.created when patient does not exist', async () => {
    findRecordByFieldsMock.mockResolvedValueOnce({ found: false });
    findByPatientNumberMock.mockResolvedValueOnce({ found: false });

    const event = {
      CompanyKey: 'appstoresandbox',
      CommunityId: 113,
      EventType: 'residents.created',
      EventMessageId: 'evt-created-no-patient',
      EventMessageDate: '2026-01-15T10:00:00Z',
      NotificationData: {
        ResidentId: 81234,
        RoomNumber: '110',
      },
    };

    await handleAlisEvent(event, 10, 'appstoresandbox');

    const patientUpserts = upsertByFieldsMock.mock.calls.filter(
      (call) => call[0] === 'CarePatientTable_API',
    );
    const serviceUpserts = upsertByFieldsMock.mock.calls.filter(
      (call) => call[0] === 'Service_Table_API',
    );
    expect(patientUpserts).toHaveLength(0);
    expect(serviceUpserts).toHaveLength(0);
    expect(updateRecordByIdMock).not.toHaveBeenCalledWith(
      'CarePatientTable_API',
      expect.any(String),
      expect.any(Object),
    );
  });

  it('skips service writes when community room match is missing', async () => {
    findCommunityByIdAndRoomNumberMock.mockResolvedValueOnce({ found: false });

    const event = {
      CompanyKey: 'appstoresandbox',
      CommunityId: 113,
      EventType: 'residents.move_in',
      EventMessageId: 'evt-no-community-match',
      EventMessageDate: '2026-01-15T10:00:00Z',
      NotificationData: {
        ResidentId: 70508,
        RoomNumber: '101',
      },
    };

    await handleAlisEvent(event, 10, 'appstoresandbox');

    const serviceUpserts = upsertByFieldsMock.mock.calls.filter(
      (call) => call[0] === 'Service_Table_API',
    );
    expect(serviceUpserts).toHaveLength(0);
  });

  it('resident.room_assigned prefers and normalizes notification room over stale API assignment', async () => {
    fetchAllResidentDataMock.mockResolvedValueOnce({
      resident: {
        Classification: 'Assisted Living',
        ProductType: 'Assisted Living',
        PhysicalMoveInDate: '2026-01-10',
      },
      basicInfo: {},
      insurance: [],
      roomAssignments: [{ RoomNumber: '1', IsPrimary: true, IsActiveAssignment: true }],
      diagnosesAndAllergies: [],
      contacts: [],
      community: null,
    });

    const event = {
      CompanyKey: 'appstoresandbox',
      CommunityId: 113,
      EventType: 'resident.room_assigned',
      EventMessageId: 'evt-room-change',
      EventMessageDate: '2026-01-22T12:00:00Z',
      NotificationData: {
        ResidentId: 70508,
        RoomNumber: '2 A',
      },
    };

    await handleAlisEvent(event, 10, 'appstoresandbox');

    expect(updateRecordByIdMock).toHaveBeenCalledWith(
      'CarePatientTable_API',
      'patient-1',
      expect.objectContaining({
        RoomNumber: '2A',
      }),
    );
    expect(findCommunityByIdAndRoomNumberMock).toHaveBeenCalledWith(113, '2A', 'Test Community');
  });

  it('room change when CUID changes closes old service, vacant old room, opens line on new CUID', async () => {
    findRecordByFieldsMock.mockResolvedValueOnce({ found: false });
    findByPatientNumberMock.mockResolvedValueOnce({
      found: true,
      id: 'patient-1',
      raw: {
        PatientNumber: '70508',
        CUID: '111',
        RoomNumber: '1',
      },
    });
    getCommunityEnrichmentMock.mockImplementation((_communityId: number, room?: string | number | null) => {
      const r = room != null ? String(room).trim() : '';
      if (r === '1') {
        return Promise.resolve({ CUID: '111', CommunityName: 'Old Wing' });
      }
      return Promise.resolve({ CUID: '222', CommunityName: 'New Wing' });
    });
    fetchAllResidentDataMock.mockResolvedValueOnce({
      resident: {
        Classification: 'Assisted Living',
        ProductType: 'Assisted Living',
        PhysicalMoveInDate: '2026-01-10',
      },
      basicInfo: {},
      insurance: [],
      roomAssignments: [{ RoomNumber: '1', IsPrimary: true, IsActiveAssignment: true }],
      diagnosesAndAllergies: [],
      contacts: [],
      community: null,
    });
    findActiveOrLatestServiceRowMock.mockResolvedValue({
      found: true,
      id: 'svc-old-cuid',
      record: { ServiceType: 'Assisted Living', StartDate: '2026-01-10' },
    });
    listOpenServiceRowsForPatientMock.mockResolvedValue([
      { id: 'svc-old-cuid', record: { ServiceType: 'Assisted Living', StartDate: '2026-01-10' } },
      { id: 'svc-older', record: { ServiceType: 'Detect', StartDate: '2025-01-01' } },
    ]);

    const event = {
      CompanyKey: 'appstoresandbox',
      CommunityId: 113,
      EventType: 'resident.room_assigned',
      EventMessageId: 'evt-cuid-transfer',
      EventMessageDate: '2026-01-22T15:00:00Z',
      NotificationData: {
        ResidentId: 70508,
        RoomNumber: '2',
      },
    };

    await handleAlisEvent(event, 10, 'appstoresandbox');

    expect(updateRecordByIdMock).toHaveBeenCalledWith('Service_Table_API', 'svc-old-cuid', {
      EndDate: '01/22/2026 10:00:00',
    });
    expect(updateRecordByIdMock).toHaveBeenCalledWith('Service_Table_API', 'svc-older', {
      EndDate: '01/22/2026 10:00:00',
    });
    expect(upsertByFieldsMock).toHaveBeenCalledWith(
      'Service_Table_API',
      [
        { field: 'CUID', value: '111' },
        { field: 'StartDate', value: '01/22/2026 10:00:00' },
        { field: 'ServiceType', value: 'Vacant' },
      ],
      expect.objectContaining({
        CUID: '111',
        ServiceType: 'Vacant',
      }),
    );
    expect(upsertByFieldsMock).toHaveBeenCalledWith(
      'Service_Table_API',
      [
        { field: 'CUID', value: '222' },
        { field: 'StartDate', value: '01/22/2026 10:00:00' },
        { field: 'PatientNumber', value: '70508' },
        { field: 'ServiceType', value: 'Assisted Living' },
      ],
      expect.objectContaining({
        PatientNumber: '70508',
        CUID: '222',
        ServiceType: 'Assisted Living',
      }),
    );
  });

  it('resident.room_changed resolves old CUID from UnassignedRoom and new CUID from AssignedRoom', async () => {
    findRecordByFieldsMock.mockResolvedValueOnce({ found: false });
    findByPatientNumberMock.mockResolvedValueOnce({
      found: true,
      id: 'patient-1',
      raw: {
        PatientNumber: '71703',
        CUID: '111',
        RoomNumber: '54',
      },
    });
    findCommunityByIdAndRoomNumberMock.mockImplementation(
      (_communityId: number, room: string, communityName: string) => {
        if (communityName !== 'Test Community') {
          return Promise.resolve({ found: false });
        }
        if (room === '54') {
          return Promise.resolve({
            found: true,
            record: { CUID: '111', CommunityName: 'Test Community', RoomNumber: '54' },
          });
        }
        if (room === '53') {
          return Promise.resolve({
            found: true,
            record: { CUID: '222', CommunityName: 'Test Community', RoomNumber: '53' },
          });
        }
        return Promise.resolve({ found: false });
      },
    );
    getCommunityEnrichmentMock.mockImplementation(
      (_communityId: number, room?: string | number | null, communityName?: string | number | null) => {
        const r = room != null ? String(room).trim() : '';
        const name =
          communityName != null && String(communityName).trim().length > 0
            ? String(communityName).trim()
            : 'Test Community';
        if (r === '54') {
          return Promise.resolve({ CUID: '111', CommunityName: name });
        }
        if (r === '53') {
          return Promise.resolve({ CUID: '222', CommunityName: name });
        }
        return Promise.resolve({ CUID: '259', CommunityName: 'Test Community' });
      },
    );
    fetchAllResidentDataMock.mockResolvedValueOnce({
      resident: {
        Classification: 'Assisted Living',
        ProductType: 'Assisted Living',
        PhysicalMoveInDate: '2026-01-10',
      },
      basicInfo: {},
      insurance: [],
      roomAssignments: [{ RoomNumber: '54', IsPrimary: true, IsActiveAssignment: true }],
      diagnosesAndAllergies: [],
      contacts: [],
      community: { CommunityName: 'Test Community' },
    });
    findActiveOrLatestServiceRowMock.mockResolvedValue({
      found: true,
      id: 'svc-old-cuid',
      record: { ServiceType: 'Assisted Living', StartDate: '2026-01-10' },
    });
    listOpenServiceRowsForPatientMock.mockResolvedValue([
      { id: 'svc-old-cuid', record: { ServiceType: 'Assisted Living', StartDate: '2026-01-10' } },
    ]);

    const event = {
      CompanyKey: 'appstoresandbox',
      CommunityId: 113,
      EventType: 'resident.room_changed',
      EventMessageId: '639104054955416800',
      EventMessageDate: '2026-03-29T18:24:55.5416825',
      NotificationData: {
        ResidentId: 71703,
        AsOfDateUTC: '2026-03-29T05:00:00',
        AssignedRoom: '53',
        UnassignedRoom: '54',
      },
    };

    await handleAlisEvent(event, 10, 'appstoresandbox');

    expect(getCommunityEnrichmentMock).toHaveBeenCalledWith(113, '54', 'Test Community');
    expect(updateRecordByIdMock).toHaveBeenCalledWith(
      'CarePatientTable_API',
      'patient-1',
      expect.objectContaining({
        RoomNumber: '53',
        CUID: '222',
      }),
    );
    expect(updateRecordByIdMock).toHaveBeenCalledWith(
      'Service_Table_API',
      'svc-old-cuid',
      expect.objectContaining({ EndDate: expect.any(String) }),
    );
    const vacantUpsert = upsertByFieldsMock.mock.calls.find(
      (c) =>
        c[0] === 'Service_Table_API' &&
        (c[2] as Record<string, unknown>)?.ServiceType === 'Vacant',
    );
    expect(vacantUpsert?.[1]).toEqual(
      expect.arrayContaining([
        { field: 'CUID', value: '111' },
        { field: 'ServiceType', value: 'Vacant' },
      ]),
    );
    expect(upsertByFieldsMock).toHaveBeenCalledWith(
      'Service_Table_API',
      expect.arrayContaining([
        { field: 'CUID', value: '222' },
        { field: 'PatientNumber', value: '71703' },
        { field: 'ServiceType', value: 'Assisted Living' },
      ]),
      expect.objectContaining({
        PatientNumber: '71703',
        CUID: '222',
        ServiceType: 'Assisted Living',
      }),
    );
  });

  it('resident.room_changed closes open Vacant row on destination CUID after opening active row', async () => {
    findRecordByFieldsMock.mockResolvedValueOnce({ found: false });
    findByPatientNumberMock.mockResolvedValueOnce({
      found: true,
      id: 'patient-1',
      raw: {
        PatientNumber: '71703',
        CUID: '111',
        RoomNumber: '54',
      },
    });
    findCommunityByIdAndRoomNumberMock.mockImplementation((_communityId: number, room: string) => {
      if (room === '54') {
        return Promise.resolve({
          found: true,
          record: { CUID: '111', CommunityName: 'Room 54' },
        });
      }
      if (room === '53') {
        return Promise.resolve({
          found: true,
          record: { CUID: '222', CommunityName: 'Room 53' },
        });
      }
      return Promise.resolve({
        found: true,
        record: { CUID: '259', CommunityName: 'Test Community' },
      });
    });
    getCommunityEnrichmentMock.mockImplementation((_communityId: number, room?: string | number | null) => {
      const r = room != null ? String(room).trim() : '';
      if (r === '54') {
        return Promise.resolve({ CUID: '111', CommunityName: 'Room 54' });
      }
      if (r === '53') {
        return Promise.resolve({ CUID: '222', CommunityName: 'Room 53' });
      }
      return Promise.resolve({ CUID: '259', CommunityName: 'Test Community' });
    });
    fetchAllResidentDataMock.mockResolvedValueOnce({
      resident: {
        Classification: 'Intervene',
        ProductType: 'Intervene',
        PhysicalMoveInDate: '2026-01-10',
      },
      basicInfo: {},
      insurance: [],
      roomAssignments: [{ RoomNumber: '54', IsPrimary: true, IsActiveAssignment: true }],
      diagnosesAndAllergies: [],
      contacts: [],
      community: null,
    });
    findActiveOrLatestServiceRowMock.mockResolvedValue({
      found: true,
      id: 'svc-old-cuid',
      record: { ServiceType: 'Detect', StartDate: '2026-01-10' },
    });
    listOpenServiceRowsForPatientMock.mockResolvedValue([
      { id: 'svc-old-cuid', record: { ServiceType: 'Detect', StartDate: '2026-01-10' } },
    ]);
    listOpenServiceRowsByCuidAndServiceTypeMock.mockImplementation(async ({ cuid }: { cuid: string }) => {
      if (cuid !== '222') return [];
      return [
      {
        id: 'svc-destination-vacant',
        record: {
          CUID: '222',
          ServiceType: 'Vacant',
          StartDate: '03/01/2026 00:00:00',
          EndDate: '',
        },
      },
      {
        id: 'svc-destination-vacant-older',
        record: {
          CUID: '222',
          ServiceType: 'Vacant',
          StartDate: '01/01/2026',
          EndDate: '',
        },
      },
      ];
    });

    const event = {
      CompanyKey: 'appstoresandbox',
      CommunityId: 113,
      EventType: 'resident.room_changed',
      EventMessageId: 'evt-close-destination-vacant',
      EventMessageDate: '2026-03-29T18:24:55.5416825',
      NotificationData: {
        ResidentId: 71703,
        AsOfDateUTC: '2026-03-29T05:00:00',
        AssignedRoom: '53',
        UnassignedRoom: '54',
      },
    };

    await handleAlisEvent(event, 10, 'appstoresandbox');

    const boundaryDate = '03/29/2026 14:24:55';
    expect(listOpenServiceRowsByCuidAndServiceTypeMock).toHaveBeenCalledWith({
      cuid: '222',
      serviceType: 'Vacant',
    });
    expect(upsertByFieldsMock).toHaveBeenCalledWith(
      'Service_Table_API',
      expect.arrayContaining([
        { field: 'CUID', value: '222' },
        { field: 'PatientNumber', value: '71703' },
        { field: 'ServiceType', value: 'Intervene' },
      ]),
      expect.objectContaining({
        PatientNumber: '71703',
        CUID: '222',
        ServiceType: 'Intervene',
        StartDate: boundaryDate,
      }),
    );
    expect(updateRecordByIdMock).toHaveBeenCalledWith('Service_Table_API', 'svc-destination-vacant', {
      EndDate: boundaryDate,
    });
    expect(updateRecordByIdMock).toHaveBeenCalledWith('Service_Table_API', 'svc-destination-vacant-older', {
      EndDate: boundaryDate,
    });
  });

  it('resident.room_changed still applies service transfer when Caspio row has move-out date fields (stale)', async () => {
    findRecordByFieldsMock.mockResolvedValueOnce({ found: false });
    findByPatientNumberMock.mockResolvedValueOnce({
      found: true,
      id: 'patient-1',
      raw: {
        PatientNumber: '71703',
        CUID: '111',
        RoomNumber: '54',
        Move_Out_Date: '2026-01-01',
        Service_End_Date: '2026-01-01',
      },
    });
    findCommunityByIdAndRoomNumberMock.mockImplementation((_communityId: number, room: string) => {
      if (room === '54') {
        return Promise.resolve({
          found: true,
          record: { CUID: '111', CommunityName: 'Room 54' },
        });
      }
      if (room === '53') {
        return Promise.resolve({
          found: true,
          record: { CUID: '222', CommunityName: 'Room 53' },
        });
      }
      return Promise.resolve({
        found: true,
        record: { CUID: '259', CommunityName: 'Test Community' },
      });
    });
    getCommunityEnrichmentMock.mockImplementation((_communityId: number, room?: string | number | null) => {
      const r = room != null ? String(room).trim() : '';
      if (r === '54') {
        return Promise.resolve({ CUID: '111', CommunityName: 'Room 54' });
      }
      if (r === '53') {
        return Promise.resolve({ CUID: '222', CommunityName: 'Room 53' });
      }
      return Promise.resolve({ CUID: '259', CommunityName: 'Test Community' });
    });
    fetchAllResidentDataMock.mockResolvedValueOnce({
      resident: {
        Classification: 'Assisted Living',
        ProductType: 'Assisted Living',
        PhysicalMoveInDate: '2026-01-10',
      },
      basicInfo: {},
      insurance: [],
      roomAssignments: [{ RoomNumber: '54', IsPrimary: true, IsActiveAssignment: true }],
      diagnosesAndAllergies: [],
      contacts: [],
      community: null,
    });
    findActiveOrLatestServiceRowMock.mockResolvedValue({
      found: true,
      id: 'svc-old-cuid',
      record: { ServiceType: 'Assisted Living', StartDate: '2026-01-10' },
    });
    listOpenServiceRowsForPatientMock.mockResolvedValue([
      { id: 'svc-old-cuid', record: { ServiceType: 'Assisted Living', StartDate: '2026-01-10' } },
    ]);

    const event = {
      CompanyKey: 'appstoresandbox',
      CommunityId: 113,
      EventType: 'resident.room_changed',
      EventMessageId: '639104054955416801',
      EventMessageDate: '2026-03-29T18:24:55.5416825',
      NotificationData: {
        ResidentId: 71703,
        AsOfDateUTC: '2026-03-29T05:00:00',
        AssignedRoom: '53',
        UnassignedRoom: '54',
      },
    };

    await handleAlisEvent(event, 10, 'appstoresandbox');

    expect(updateRecordByIdMock).toHaveBeenCalledWith(
      'Service_Table_API',
      'svc-old-cuid',
      expect.objectContaining({ EndDate: expect.any(String) }),
    );
    expect(upsertByFieldsMock).toHaveBeenCalledWith(
      'Service_Table_API',
      expect.arrayContaining([
        { field: 'CUID', value: '222' },
        { field: 'PatientNumber', value: '71703' },
        { field: 'ServiceType', value: 'Assisted Living' },
      ]),
      expect.objectContaining({
        PatientNumber: '71703',
        CUID: '222',
        ServiceType: 'Assisted Living',
      }),
    );
  });

  it('room change writes a Vacant line for the old room when the patient row is already on the new room', async () => {
    findRecordByFieldsMock.mockResolvedValueOnce({
      found: true,
      id: 'patient-1',
      record: {
        PatientNumber: '70508',
        CUID: '222',
        RoomNumber: '2',
        CommunityName: 'Test Community',
      },
    });
    getCommunityEnrichmentMock.mockImplementation((_communityId: number, room?: string | number | null) => {
      const normalized = room != null ? String(room).trim() : '';
      if (normalized === '2') {
        return Promise.resolve({ CUID: '222', CommunityName: 'Test Community', CommunityGroup: 'Wing' });
      }
      return Promise.resolve({ CommunityName: 'Test Community' });
    });
    fetchAllResidentDataMock.mockResolvedValueOnce({
      resident: {
        Classification: 'Intervene 12',
        ProductType: 'Intervene 12',
        PhysicalMoveInDate: '2026-01-10',
      },
      basicInfo: {},
      insurance: [],
      roomAssignments: [{ RoomNumber: '2', IsPrimary: true, IsActiveAssignment: true }],
      diagnosesAndAllergies: [],
      contacts: [],
      community: { CommunityName: 'Test Community' },
    });
    findActiveOrLatestServiceRowMock.mockResolvedValue({ found: false });
    listOpenServiceRowsForPatientMock.mockImplementation(async ({ cuid }: { cuid?: string }) => {
      if (cuid && cuid !== '111') return [];
      return [
        {
          id: 'svc-room-1',
          record: {
            ServiceType: 'Intervene 12',
            StartDate: '2026-01-10',
            CUID: '111',
            RoomNumber: '1',
            PatientNumber: '70508',
          },
        },
      ];
    });

    await handleAlisEvent(
      {
        CompanyKey: 'appstoresandbox',
        CommunityId: 113,
        EventType: 'resident.room_changed',
        EventMessageId: 'evt-room-change-already-moved',
        EventMessageDate: '2026-06-01T15:00:00Z',
        NotificationData: {
          ResidentId: 70508,
          AssignedRoom: '2',
          UnassignedRoom: '1',
        },
      },
      10,
      'appstoresandbox',
    );

    const boundaryDate = '06/01/2026 11:00:00';
    expect(updateRecordByIdMock).toHaveBeenCalledWith('Service_Table_API', 'svc-room-1', {
      EndDate: boundaryDate,
    });
    expect(upsertByFieldsMock).toHaveBeenCalledWith(
      'Service_Table_API',
      expect.arrayContaining([
        { field: 'CUID', value: '111' },
        { field: 'ServiceType', value: 'Vacant' },
      ]),
      expect.objectContaining({
        CUID: '111',
        RoomNumber: '1',
        ServiceType: 'Vacant',
        StartDate: boundaryDate,
      }),
    );
    expect(upsertByFieldsMock).toHaveBeenCalledWith(
      'Service_Table_API',
      expect.arrayContaining([
        { field: 'CUID', value: '222' },
        { field: 'PatientNumber', value: '70508' },
        { field: 'ServiceType', value: 'Intervene 12' },
      ]),
      expect.objectContaining({
        PatientNumber: '70508',
        CUID: '222',
        RoomNumber: '2',
        ServiceType: 'Intervene 12',
        StartDate: boundaryDate,
      }),
    );
  });

  it('does not overwrite On_Prem/Off_Prem from API when an open off-prem episode exists', async () => {
    findOpenOffPremEpisodeMock.mockResolvedValueOnce({
      found: true,
      id: 'ep-open',
      record: { OffPremStart: '2026-01-18T12:00:00' },
    });
    fetchAllResidentDataMock.mockResolvedValueOnce({
      resident: {
        Classification: 'Assisted Living',
        ProductType: 'Assisted Living',
        PhysicalMoveInDate: '2026-01-10',
        IsOnLeave: false,
      },
      basicInfo: {},
      insurance: [],
      roomAssignments: [{ RoomNumber: '101', IsPrimary: true, IsActiveAssignment: true }],
      diagnosesAndAllergies: [],
      contacts: [],
      community: null,
    });

    const event = {
      CompanyKey: 'appstoresandbox',
      CommunityId: 113,
      EventType: 'residents.health_profile_updated',
      EventMessageId: 'evt-stale-leave-flag',
      EventMessageDate: '2026-01-22T12:00:00Z',
      NotificationData: {
        ResidentId: 70508,
        RoomNumber: '101',
      },
    };

    await handleAlisEvent(event, 10, 'appstoresandbox');

    expect(findOpenOffPremEpisodeMock).toHaveBeenCalled();
    const patientPatch = updateRecordByIdMock.mock.calls.find(
      (call) => call[0] === 'CarePatientTable_API',
    )?.[2] as Record<string, unknown> | undefined;
    expect(patientPatch).toBeDefined();
    expect(patientPatch).not.toHaveProperty('On_Prem');
    expect(patientPatch).not.toHaveProperty('Off_Prem');
  });

  it('basic_info_updated does not create or transition service rows when patient already moved out', async () => {
    findRecordByFieldsMock.mockResolvedValueOnce({
      found: true,
      id: 'patient-1',
      record: {
        PatientNumber: '70508',
        CUID: '259',
        Move_Out_Date: '2026-01-20',
        Service_End_Date: '2026-01-20',
      },
    });
    fetchAllResidentDataMock.mockResolvedValueOnce({
      resident: {
        Classification: 'Intervene',
        ProductType: 'Intervene',
        PhysicalMoveInDate: '2026-01-10',
      },
      basicInfo: {},
      insurance: [],
      roomAssignments: [{ RoomNumber: '101', IsPrimary: true, IsActiveAssignment: true }],
      diagnosesAndAllergies: [],
      contacts: [],
      community: null,
    });

    const event = {
      CompanyKey: 'appstoresandbox',
      CommunityId: 113,
      EventType: 'residents.basic_info_updated',
      EventMessageId: 'evt-after-moveout',
      EventMessageDate: '2026-01-23T12:00:00Z',
      NotificationData: {
        ResidentId: 70508,
        RoomNumber: '101',
        Classification: 'Intervene',
      },
    };

    await handleAlisEvent(event, 10, 'appstoresandbox');

    expect(findActiveOrLatestServiceRowMock).not.toHaveBeenCalled();
    const serviceUpserts = upsertByFieldsMock.mock.calls.filter(
      (call) => call[0] === 'Service_Table_API',
    );
    expect(serviceUpserts).toHaveLength(0);
  });

  it('move_in_out_info_updated does not transition service rows after move-out without room movement data', async () => {
    findRecordByFieldsMock.mockResolvedValueOnce({
      found: true,
      id: 'patient-1',
      record: {
        PatientNumber: '392350',
        CUID: '965',
        CommunityName: 'YourLife Pensacola',
        RoomNumber: '218',
        Move_Out_Date: '04/22/2026',
        Service_End_Date: '04/22/2026',
      },
    });
    fetchAllResidentDataMock.mockReset();
    fetchAllResidentDataMock.mockResolvedValue({
      resident: {
        ProductType: '',
      },
      basicInfo: {},
      insurance: [],
      roomAssignments: [],
      diagnosesAndAllergies: [],
      contacts: [],
      community: null,
    });
    findActiveOrLatestServiceRowMock.mockResolvedValueOnce({
      found: true,
      id: 'svc-vacant',
      record: {
        PatientNumber: '392350',
        CUID: '965',
        ServiceType: 'Vacant',
        StartDate: '04/24/2026 19:35:23',
      },
    });

    const event = {
      CompanyKey: 'appstoresandbox',
      CommunityId: 113,
      EventType: 'residents.move_in_out_info_updated',
      EventMessageId: 'evt-delayed-move-in-out-info',
      EventMessageDate: '2026-04-24T19:35:17.6921976Z',
      NotificationData: {
        ResidentId: 392350,
      },
    };

    await handleAlisEvent(event, 10, 'appstoresandbox');

    expect(findActiveOrLatestServiceRowMock).not.toHaveBeenCalled();
    expect(updateRecordByIdMock).not.toHaveBeenCalledWith('Service_Table_API', expect.any(String), expect.any(Object));
    const serviceUpserts = upsertByFieldsMock.mock.calls.filter(
      (call) => call[0] === 'Service_Table_API',
    );
    expect(serviceUpserts).toHaveLength(0);
  });

  it('skips stale fallback Unassigned transition when active row is later Vacant', async () => {
    findRecordByFieldsMock.mockResolvedValueOnce({
      found: true,
      id: 'patient-1',
      record: {
        PatientNumber: '392350',
        CUID: '965',
        CommunityName: 'YourLife Pensacola',
        RoomNumber: '218',
      },
    });
    getCommunityEnrichmentMock.mockResolvedValue({
      CUID: '965',
      CommunityName: 'YourLife Pensacola',
    });
    findCommunityByIdAndRoomNumberMock.mockResolvedValue({
      found: true,
      record: { CUID: '965', CommunityName: 'YourLife Pensacola', RoomNumber: '218' },
    });
    fetchAllResidentDataMock.mockReset();
    fetchAllResidentDataMock.mockResolvedValue({
      resident: {
        ProductType: '',
      },
      basicInfo: {},
      insurance: [],
      roomAssignments: [],
      diagnosesAndAllergies: [],
      contacts: [],
      community: null,
    });
    findActiveOrLatestServiceRowMock.mockResolvedValueOnce({
      found: true,
      id: 'svc-vacant',
      record: {
        PatientNumber: '392350',
        CUID: '965',
        ServiceType: 'Vacant',
        StartDate: '04/24/2026 19:35:23',
      },
    });

    const event = {
      CompanyKey: 'appstoresandbox',
      CommunityId: 113,
      EventType: 'residents.basic_info_updated',
      EventMessageId: 'evt-stale-unassigned-after-vacant',
      EventMessageDate: '2026-04-24T19:35:17.6921976Z',
      NotificationData: {
        ResidentId: 392350,
      },
    };

    await handleAlisEvent(event, 10, 'appstoresandbox');

    expect(findActiveOrLatestServiceRowMock).toHaveBeenCalledWith({
      patientNumber: '392350',
      cuid: '965',
    });
    expect(updateRecordByIdMock).not.toHaveBeenCalledWith('Service_Table_API', 'svc-vacant', expect.any(Object));
    const serviceUpserts = upsertByFieldsMock.mock.calls.filter(
      (call) => call[0] === 'Service_Table_API',
    );
    expect(serviceUpserts).toHaveLength(0);
  });

  it('formats service boundaries in the community zone, including across November 1', async () => {
    findCommunityByIdAndRoomNumberMock.mockResolvedValue({
      found: true,
      record: { CUID: '259', CommunityName: 'YourLife Pensacola', RoomNumber: '305B' },
    });
    findActiveOrLatestServiceRowMock.mockReset();
    findActiveOrLatestServiceRowMock.mockResolvedValue({
      found: true,
      id: 'svc-old',
      record: { ServiceType: 'Assisted Living', StartDate: '2026-01-10' },
    });
    fetchAllResidentDataMock.mockResolvedValue({
      resident: { Classification: 'Memory Care' },
      basicInfo: {},
      insurance: [],
      roomAssignments: [],
      diagnosesAndAllergies: [],
      contacts: [],
      community: { CommunityName: 'YourLife Pensacola' },
    });

    await handleAlisEvent(
      {
        CompanyKey: 'appstoresandbox',
        CommunityId: 932,
        EventType: 'residents.basic_info_updated',
        EventMessageId: 'evt-pensacola-time',
        EventMessageDate: '2026-10-28T18:41:05Z',
        NotificationData: {
          ResidentId: 70508,
          RoomNumber: '305B',
          Classification: 'Memory Care',
        },
      },
      10,
      'appstoresandbox',
    );

    expect(updateRecordByIdMock).toHaveBeenCalledWith('Service_Table_API', 'svc-old', {
      EndDate: '10/28/2026 13:41:05',
    });

    findCommunityByIdAndRoomNumberMock.mockResolvedValue({
      found: true,
      record: { CUID: '260', CommunityName: 'YourLife Tallahassee', RoomNumber: '155' },
    });
    updateRecordByIdMock.mockClear();

    await handleAlisEvent(
      {
        CompanyKey: 'appstoresandbox',
        CommunityId: 933,
        EventType: 'residents.basic_info_updated',
        EventMessageId: 'evt-tallahassee-time',
        EventMessageDate: '2026-11-02T18:41:05Z',
        NotificationData: {
          ResidentId: 70508,
          RoomNumber: '155',
          Classification: 'Memory Care',
        },
      },
      10,
      'appstoresandbox',
    );

    expect(updateRecordByIdMock).toHaveBeenCalledWith('Service_Table_API', 'svc-old', {
      EndDate: '11/02/2026 13:41:05',
    });
  });

  it('keeps a date-only effective date without a clock time', async () => {
    findCommunityByIdAndRoomNumberMock.mockResolvedValue({
      found: true,
      record: { CUID: '259', CommunityName: 'YourLife Pensacola', RoomNumber: '305B' },
    });

    await handleAlisEvent(
      {
        CompanyKey: 'appstoresandbox',
        CommunityId: 932,
        EventType: 'resident.room_unassigned',
        EventMessageId: 'evt-date-only',
        EventMessageDate: '2026-10-28T18:41:05Z',
        NotificationData: {
          ResidentId: 70508,
          UnassignedRoom: '305B',
          AsOfDateUTC: '2026-10-24',
        },
      },
      10,
      'appstoresandbox',
    );

    expect(updateRecordByIdMock).toHaveBeenCalledWith('Service_Table_API', 'svc-1', {
      EndDate: '10/24/2026',
    });
  });

  it('writes CommunityGroup from the community row onto new service rows', async () => {
    findCommunityByIdAndRoomNumberMock.mockResolvedValue({
      found: true,
      record: {
        CUID: '259',
        CommunityName: 'YourLife Pensacola',
        CommunityGroup: 'YourLife',
        RoomNumber: '305B',
      },
    });

    await handleAlisEvent(
      {
        CompanyKey: 'appstoresandbox',
        CommunityId: 932,
        EventType: 'residents.move_in',
        EventMessageId: 'evt-community-group',
        EventMessageDate: '2026-10-24T15:00:00Z',
        NotificationData: { ResidentId: 70508, RoomNumber: '305B' },
      },
      10,
      'appstoresandbox',
    );

    expect(upsertByFieldsMock).toHaveBeenCalledWith(
      'Service_Table_API',
      expect.any(Array),
      expect.objectContaining({
        CommunityGroup: 'YourLife',
        CommunityName: 'YourLife Pensacola',
      }),
    );
  });

  it('move-in writes the community address when the resident has none', async () => {
    getCommunityEnrichmentMock.mockResolvedValue({
      CUID: '259',
      CommunityName: 'YourLife Pensacola',
      Address: '123 Community Way',
      City: 'Pensacola',
      State: 'FL',
      Zip: '32501',
    });
    findRecordByFieldsMock.mockResolvedValue({ found: false });
    findByPatientNumberMock.mockResolvedValue({ found: false });

    await handleAlisEvent(
      {
        CompanyKey: 'appstoresandbox',
        CommunityId: 932,
        EventType: 'residents.move_in',
        EventMessageId: 'evt-address-fallback',
        EventMessageDate: '2026-10-24T15:00:00Z',
        NotificationData: { ResidentId: 70508, RoomNumber: '305B' },
      },
      10,
      'appstoresandbox',
    );

    expect(upsertByFieldsMock).toHaveBeenCalledWith(
      'CarePatientTable_API',
      expect.any(Array),
      expect.objectContaining({
        PatientAddress: '123 Community Way',
        PatientAddressCity: 'Pensacola',
        PatientAddressState: 'FL',
        PatientAddressZip: '32501',
      }),
    );
  });

  it('update keeps a stored patient address instead of replacing it with the community', async () => {
    getCommunityEnrichmentMock.mockResolvedValue({
      CUID: '259',
      CommunityName: 'YourLife Pensacola',
      Address: '123 Community Way',
      City: 'Pensacola',
      State: 'FL',
      Zip: '32501',
    });
    findRecordByFieldsMock.mockResolvedValue({
      found: true,
      id: 'patient-1',
      record: {
        PatientNumber: '70508',
        CUID: '259',
        PatientAddress: '400 Stored St',
        PatientAddressCity: 'Pensacola',
        PatientAddressState: 'FL',
        PatientAddressZip: '32502',
      },
    });

    await handleAlisEvent(
      {
        CompanyKey: 'appstoresandbox',
        CommunityId: 932,
        EventType: 'residents.basic_info_updated',
        EventMessageId: 'evt-keep-address',
        EventMessageDate: '2026-10-24T15:00:00Z',
        NotificationData: { ResidentId: 70508, RoomNumber: '305B' },
      },
      10,
      'appstoresandbox',
    );

    expect(updateRecordByIdMock).toHaveBeenCalledWith(
      'CarePatientTable_API',
      'patient-1',
      expect.objectContaining({
        PatientAddress: '400 Stored St',
        PatientAddressZip: '32502',
      }),
    );
  });

  it.each(['move-out-first', 'unassign-first'])(
    'keeps one room-level vacant when move-out and room-unassigned run %s',
    async (order) => {
      const openPatientRows = [
        {
          id: 'svc-resident',
          record: { ServiceType: 'Assisted Living', PatientNumber: '70508', EndDate: '' },
        },
      ];
      const vacantRows: Array<{ id: string; record: Record<string, unknown> }> = [];
      listOpenServiceRowsForPatientMock.mockImplementation(async () =>
        openPatientRows.filter((row) => row.record.EndDate === ''),
      );
      listOpenServiceRowsByCuidAndServiceTypeMock.mockImplementation(async () =>
        vacantRows.filter((row) => row.record.EndDate === ''),
      );
      updateRecordByIdMock.mockImplementation(async (table: string, id: string, patch: { EndDate?: string }) => {
        if (table !== 'Service_Table_API' || !patch.EndDate) return;
        for (const row of [...openPatientRows, ...vacantRows]) {
          if (row.id === id) row.record.EndDate = patch.EndDate;
        }
      });
      upsertByFieldsMock.mockImplementation(async (table: string, _filters: unknown, record: Record<string, unknown>) => {
        if (table === 'Service_Table_API' && record.ServiceType === 'Vacant') {
          vacantRows.push({ id: `vac-${vacantRows.length + 1}`, record: { ...record, EndDate: '' } });
        }
        return { action: 'insert', id: 'new' };
      });

      const moveOut = {
        CompanyKey: 'appstoresandbox',
        CommunityId: 932,
        EventType: 'residents.move_out',
        EventMessageId: `evt-move-out-${order}`,
        EventMessageDate: '2026-10-28T18:41:05Z',
        NotificationData: { ResidentId: 70508, RoomNumber: '305B', MoveOutDate: '2026-10-28' },
      };
      const unassign = {
        CompanyKey: 'appstoresandbox',
        CommunityId: 932,
        EventType: 'resident.room_unassigned',
        EventMessageId: `evt-unassign-${order}`,
        EventMessageDate: '2026-10-28T18:41:05Z',
        NotificationData: {
          ResidentId: 70508,
          UnassignedRoom: '305B',
          AsOfDateUTC: '2026-10-24T05:00:00Z',
        },
      };
      const events = order === 'move-out-first' ? [moveOut, unassign] : [unassign, moveOut];
      for (const event of events) {
        await handleAlisEvent(event, 10, 'appstoresandbox');
      }

      const openVacants = vacantRows.filter((row) => row.record.EndDate === '');
      expect(openVacants).toHaveLength(1);
      expect(openVacants[0]?.record.PatientNumber).toBeUndefined();
    },
  );

  it('move-in closes every open vacant on the room', async () => {
    listOpenServiceRowsByCuidAndServiceTypeMock.mockResolvedValue([
      { id: 'vac-room', record: { ServiceType: 'Vacant', EndDate: '' } },
      { id: 'vac-resident', record: { ServiceType: 'Vacant', PatientNumber: '70508', EndDate: '' } },
    ]);

    await handleAlisEvent(
      {
        CompanyKey: 'appstoresandbox',
        CommunityId: 932,
        EventType: 'residents.move_in',
        EventMessageId: 'evt-move-in-closes-vacant',
        EventMessageDate: '2026-10-24T15:00:00Z',
        NotificationData: { ResidentId: 70508, RoomNumber: '305B' },
      },
      10,
      'appstoresandbox',
    );

    expect(updateRecordByIdMock).toHaveBeenCalledWith('Service_Table_API', 'vac-room', {
      EndDate: '01/10/2026',
    });
    expect(updateRecordByIdMock).toHaveBeenCalledWith('Service_Table_API', 'vac-resident', {
      EndDate: '01/10/2026',
    });
  });

  it('treats 182 A and 182A as the same room', async () => {
    await handleAlisEvent(
      {
        CompanyKey: 'appstoresandbox',
        CommunityId: 113,
        EventType: 'residents.move_in',
        EventMessageId: 'evt-room-space',
        EventMessageDate: '2026-10-24T15:00:00Z',
        NotificationData: { ResidentId: 70508, RoomNumber: '182 A' },
      },
      10,
      'appstoresandbox',
    );

    expect(getCommunityEnrichmentMock).toHaveBeenCalledWith(113, '182A', undefined);
    expect(findCommunityByIdAndRoomNumberMock).toHaveBeenCalledWith(113, '182A', 'Test Community');
    expect(upsertByFieldsMock).toHaveBeenCalledWith(
      'CarePatientTable_API',
      expect.any(Array),
      expect.objectContaining({ RoomNumber: '182A' }),
    );
  });

  it('does not reopen a service row for an update older than the resident move-out', async () => {
    await handleAlisEvent(
      {
        CompanyKey: 'appstoresandbox',
        CommunityId: 932,
        EventType: 'residents.move_out',
        EventMessageId: 'evt-move-out-watermark',
        EventMessageDate: '2026-10-28T18:41:05Z',
        NotificationData: { ResidentId: 70508, RoomNumber: '305B', MoveOutDate: '2026-10-28' },
      },
      10,
      'appstoresandbox',
    );

    upsertByFieldsMock.mockClear();
    findActiveOrLatestServiceRowMock.mockResolvedValue({
      found: true,
      id: 'svc-closed',
      record: {
        ServiceType: 'Assisted Living',
        StartDate: '01/10/2026',
        EndDate: '10/28/2026 14:41:05',
      },
    });

    await handleAlisEvent(
      {
        CompanyKey: 'appstoresandbox',
        CommunityId: 932,
        EventType: 'residents.basic_info_updated',
        EventMessageId: 'evt-stale-update',
        EventMessageDate: '2026-10-28T18:40:59Z',
        NotificationData: { ResidentId: 70508, RoomNumber: '305B', Classification: 'Intervene 12' },
      },
      10,
      'appstoresandbox',
    );

    const serviceWrites = upsertByFieldsMock.mock.calls.filter((call) => call[0] === 'Service_Table_API');
    expect(serviceWrites).toHaveLength(0);
  });
});
