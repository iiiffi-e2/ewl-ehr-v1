import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import { errorToIssueDetails, recordEventIssue } from '../../domains/eventIssues.js';
import {
  fetchAllResidentData,
  resolveAlisCredentials,
  type AllResidentData,
} from '../alisClient.js';
import type { AlisEvent } from '../../webhook/schemas.js';
import type { AlisPayload } from '../alis/types.js';

import {
  findActiveOrLatestServiceRow,
  findOpenOffPremEpisode,
  listOpenServiceRowsByCuidAndServiceType,
  listOpenServiceRowsForPatient,
  findByPatientNumber,
  findCommunityByIdAndRoomNumber,
  findRecordByFields,
  upsertOffPremEpisodeByEpisodeId,
  upsertByFields,
  updateRecordById,
} from './caspioClient.js';
import { getCommunityEnrichment } from './caspioCommunityEnrichment.js';
import type { CarePatientTableApiRecord } from './caspioMapper.js';
import {
  mapOffPremEndPatch,
  mapOffPremStartEpisode,
  mapCommunityRecord,
  mapPatientRecord,
  mapServiceRecord,
  residentNameFromRecords,
  redactForLogs,
  retainStoredPatientAddress,
} from './caspioMapper.js';
import {
  communityTimeZone,
  formatCaspioDateTime,
  parseCaspioSortableDate,
} from './caspioDateTime.js';
import {
  ROOM_VACANCY_SERVICE_TYPE,
  SERVICE_LINE_UNASSIGNED_CLASSIFICATION,
  UNASSIGNED_ROOM_LABEL,
} from './serviceLineTypes.js';
import {
  isStaleResidentUpdate,
  rememberResidentLifecycle,
  residentLifecycleKey,
} from '../../workers/residentEventLock.js';

/** Prefer NotificationData room over stale API data for these event types. */
const ROOM_NOTIFICATION_PRIORITY_EVENT_TYPES = new Set([
  'resident.room_assigned',
  'resident.room_changed',
  'residents.move_in_out_info_updated',
]);

function trimNonEmpty(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const t = value.trim();
  return t.length > 0 ? t : undefined;
}

function normalizeRoomIdentifier(value: string | undefined): string | undefined {
  const trimmed = trimNonEmpty(value);
  if (!trimmed) return undefined;
  const compact = trimmed.replace(/\s+/g, '');
  return compact.length > 0 ? compact : undefined;
}

function normalizeCommunityName(value: string | undefined): string | undefined {
  const trimmed = trimNonEmpty(value);
  if (!trimmed) return undefined;
  const collapsed = trimmed.replace(/\s+/g, ' ').trim();
  return collapsed.length > 0 ? collapsed : undefined;
}

function hasMeaningfulCaspioDate(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === 'string' && value.trim().length === 0) return false;
  return true;
}

function isPatientRecordMovedOut(record?: CarePatientTableApiRecord): boolean {
  if (!record) return false;
  return (
    hasMeaningfulCaspioDate(record.Move_Out_Date) || hasMeaningfulCaspioDate(record.Service_End_Date)
  );
}

function parseServiceDate(value: unknown): number {
  return parseCaspioSortableDate(value);
}

function stripPremFieldsFromPatch(patch: Partial<CarePatientTableApiRecord>): void {
  delete patch.On_Prem;
  delete patch.Off_Prem;
  delete patch.On_Prem_Date;
  delete patch.Off_Prem_Date;
}

function getPatientRoomNumber(record?: CarePatientTableApiRecord): string | undefined {
  const value = record?.RoomNumber ?? record?.ApartmentNumber;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'string') return value;
  return undefined;
}

function applyPreferredRoomFromEvent(
  event: AlisEvent,
  patientRecord: CarePatientTableApiRecord,
  roomNumber: string | undefined,
): void {
  const normalizedRoom = normalizeRoomIdentifier(roomNumber);
  if (normalizedRoom && ROOM_NOTIFICATION_PRIORITY_EVENT_TYPES.has(event.EventType)) {
    patientRecord.RoomNumber = normalizedRoom;
    return;
  }
  if (!getPatientRoomNumber(patientRecord) && normalizedRoom) {
    patientRecord.RoomNumber = normalizedRoom;
  }
}

function chooseRoomNumberForUpdate(
  event: AlisEvent,
  mappedRoomNumber: string | undefined,
  existingRoomNumber: string | undefined,
  roomNumber: string | undefined,
): string | undefined {
  const normalizedMapped = normalizeRoomIdentifier(mappedRoomNumber);
  const normalizedExisting = normalizeRoomIdentifier(existingRoomNumber);
  const normalizedEventRoom = normalizeRoomIdentifier(roomNumber);

  if (normalizedEventRoom && ROOM_NOTIFICATION_PRIORITY_EVENT_TYPES.has(event.EventType)) {
    return normalizedEventRoom;
  }

  if (
    normalizedEventRoom &&
    normalizedMapped &&
    /^\d+$/.test(normalizedMapped) &&
    new RegExp(`^${normalizedMapped}[A-Za-z]+$`).test(normalizedEventRoom)
  ) {
    return normalizedEventRoom;
  }

  if (
    !normalizedEventRoom &&
    normalizedMapped &&
    normalizedExisting &&
    /^\d+$/.test(normalizedMapped) &&
    new RegExp(`^${normalizedMapped}[A-Za-z]+$`).test(normalizedExisting)
  ) {
    return normalizedExisting;
  }

  return normalizedMapped ?? normalizedEventRoom;
}

/** New room after a move (ALIS `resident.room_changed`, etc.). */
function extractAssignedRoom(event: AlisEvent): string | undefined {
  const notificationData = event.NotificationData as Record<string, unknown> | undefined;
  if (!notificationData) return undefined;
  return extractStringValue(notificationData, ['AssignedRoom', 'assignedRoom']);
}

/** Room the resident is moving out of (ALIS `resident.room_changed`). */
function extractUnassignedRoom(event: AlisEvent): string | undefined {
  const notificationData = event.NotificationData as Record<string, unknown> | undefined;
  if (!notificationData) return undefined;
  return extractStringValue(notificationData, ['UnassignedRoom', 'unassignedRoom']);
}

async function resolveCuidForCommunityRoom(
  communityId: number,
  room: string | undefined,
  communityName: string | undefined,
): Promise<string | undefined> {
  const normalizedRoom = normalizeRoomIdentifier(trimNonEmpty(room));
  if (!normalizedRoom) return undefined;
  const enrichment = await getCommunityEnrichment(
    communityId,
    normalizedRoom,
    normalizeCommunityName(communityName),
  );
  return enrichment.CUID;
}

type ServiceCommunityContext = {
  matched: boolean;
  cuid?: string;
  communityName?: string;
  communityGroup?: string;
  roomNumber?: string;
};

/**
 * Extract numeric value from object with fallback keys
 */
function extractNumericValue(
  payload: Record<string, unknown> | undefined,
  keys: string[],
): number | undefined {
  if (!payload) return undefined;
  for (const key of keys) {
    const value = payload[key];
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value;
    }
    if (typeof value === 'string' && value.trim().length > 0) {
      const parsed = Number(value);
      if (Number.isFinite(parsed)) {
        return parsed;
      }
    }
  }
  return undefined;
}

function extractStringValue(
  payload: Record<string, unknown> | undefined,
  keys: string[],
): string | undefined {
  if (!payload) return undefined;
  for (const key of keys) {
    const value = payload[key];
    if (typeof value === 'string' && value.trim().length > 0) {
      return value.trim();
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
      return String(value);
    }
  }
  return undefined;
}

function extractNestedStringValue(
  payload: unknown,
  keys: string[],
  depth = 0,
): string | undefined {
  if (!payload || depth > 3) return undefined;

  if (Array.isArray(payload)) {
    for (const item of payload) {
      const nested = extractNestedStringValue(item, keys, depth + 1);
      if (nested) return nested;
    }
    return undefined;
  }

  if (typeof payload !== 'object') {
    return undefined;
  }

  const record = payload as Record<string, unknown>;
  const direct = extractStringValue(record, keys);
  if (direct) return direct;

  for (const value of Object.values(record)) {
    const nested = extractNestedStringValue(value, keys, depth + 1);
    if (nested) return nested;
  }

  return undefined;
}

/**
 * Extract residentId from event NotificationData
 */
function extractResidentId(event: AlisEvent): number {
  const residentId = extractNumericValue(event.NotificationData, ['ResidentId', 'residentId']);

  if (residentId !== undefined) {
    return residentId;
  }

  throw new Error('ResidentId is required in NotificationData');
}

async function extractResidentIdOrRecordIssue(
  event: AlisEvent,
  companyId: number,
  communityId: number,
): Promise<number> {
  const residentId = extractNumericValue(event.NotificationData, ['ResidentId', 'residentId']);

  if (residentId !== undefined) {
    return residentId;
  }

  await recordEventIssue({
    companyId,
    eventType: event.EventType,
    eventMessageId: event.EventMessageId,
    communityId,
    stage: 'webhook_payload',
    severity: 'error',
    message: 'ResidentId is required in NotificationData',
    details: {
      notificationData: event.NotificationData ?? null,
    },
    retryable: false,
  });

  throw new Error('ResidentId is required in NotificationData');
}

function extractRoomNumber(event: AlisEvent): string | undefined {
  const notificationData = event.NotificationData as Record<string, unknown> | undefined;
  if (!notificationData) return undefined;

  // New room for the resident (e.g. ALIS room change); takes precedence over generic RoomNumber.
  const assigned = extractAssignedRoom(event);
  if (assigned) return assigned;

  const direct = extractStringValue(notificationData, [
    'RoomNumber',
    'roomNumber',
    'Room',
    'room',
    'ApartmentNumber',
    'apartmentNumber',
    'NewRoomNumber',
    'newRoomNumber',
    'ToRoomNumber',
    'toRoomNumber',
  ]);
  if (direct) return direct;

  const roomsAssigned = notificationData.RoomsAssigned;
  if (Array.isArray(roomsAssigned)) {
    for (const item of roomsAssigned) {
      if (!item || typeof item !== 'object') continue;
      const record = item as Record<string, unknown>;
      const room = extractStringValue(record, ['RoomNumber', 'Room', 'roomNumber', 'room']);
      if (room) return room;
    }
  }

  const roomsUnassigned = notificationData.RoomsUnassigned;
  if (Array.isArray(roomsUnassigned)) {
    for (const item of roomsUnassigned) {
      if (!item || typeof item !== 'object') continue;
      const record = item as Record<string, unknown>;
      const room = extractStringValue(record, ['RoomNumber', 'Room', 'roomNumber', 'room']);
      if (room) return room;
    }
  }

  return undefined;
}

function hasRoomMovementData(event: AlisEvent): boolean {
  const notificationData = event.NotificationData as Record<string, unknown> | undefined;
  if (!notificationData) return false;
  if (extractAssignedRoom(event) || extractUnassignedRoom(event)) {
    return true;
  }
  if (event.EventType === 'resident.room_assigned' || event.EventType === 'resident.room_changed') {
    return Boolean(
      extractStringValue(notificationData, [
        'RoomNumber',
        'roomNumber',
        'Room',
        'room',
        'ApartmentNumber',
        'apartmentNumber',
      ]),
    );
  }
  for (const key of ['RoomsAssigned', 'roomsAssigned', 'RoomsUnassigned', 'roomsUnassigned']) {
    const value = notificationData[key];
    if (typeof value === 'string' && value.trim().length > 0) {
      return true;
    }
    if (Array.isArray(value)) {
      const hasRoom = value.some((item) => {
        if (!item || typeof item !== 'object') return false;
        return Boolean(extractStringValue(item as Record<string, unknown>, ['RoomNumber', 'Room', 'roomNumber', 'room']));
      });
      if (hasRoom) {
        return true;
      }
    }
  }
  return false;
}

function selectValidDateString(params: {
  primary: unknown;
  fallback: string | undefined;
  eventType: string;
  eventMessageId: string | number;
  residentId: number;
  communityId: number;
  leaveId?: number;
  fieldName: string;
}): string | undefined {
  const {
    primary,
    fallback,
    eventType,
    eventMessageId,
    residentId,
    communityId,
    leaveId,
    fieldName,
  } = params;

  const primaryString =
    typeof primary === 'string' && primary.trim().length > 0 ? primary : undefined;
  const fallbackString =
    typeof fallback === 'string' && fallback.trim().length > 0 ? fallback : undefined;
  const selected = primaryString ?? fallbackString;

  if (!selected) {
    logger.warn(
      {
        eventMessageId,
        eventType,
        residentId,
        communityId,
        leaveId,
        fieldName,
      },
      'leave_event_missing_date',
    );
    return undefined;
  }

  const parsed = new Date(selected);
  if (Number.isNaN(parsed.getTime())) {
    logger.warn(
      {
        eventMessageId,
        eventType,
        residentId,
        communityId,
        leaveId,
        fieldName,
        dateValue: selected,
      },
      'leave_event_invalid_date',
    );
    return undefined;
  }

  return selected;
}

/**
 * Get today's date in YYYY-MM-DD format
 */
function getTodayDateString(): string {
  const now = new Date();
  return now.toISOString().split('T')[0];
}

async function applyCommunityEnrichment(
  communityId: number,
  roomNumber: string | undefined,
  communityName?: string,
): Promise<{
  CUID?: string;
  CommunityName?: string;
  Address?: string;
  City?: string;
  State?: string;
  Zip?: string;
  CommunityGroup?: string;
}> {
  try {
    const enrichment = await getCommunityEnrichment(communityId, roomNumber, communityName);
    logger.info(
      {
        communityId,
        roomNumber: roomNumber ?? null,
        resolvedCuid: enrichment.CUID ?? null,
        resolvedCommunityName: enrichment.CommunityName ?? null,
      },
      'patient_community_context_resolved',
    );
    return {
      CUID: enrichment.CUID,
      CommunityName: enrichment.CommunityName,
      Address: enrichment.Address,
      City: enrichment.City,
      State: enrichment.State,
      Zip: enrichment.Zip,
      CommunityGroup: enrichment.CommunityGroup,
    };
  } catch (error) {
    logger.warn(
      {
        communityId,
        hasRoomNumber: Boolean(roomNumber),
        error: error instanceof Error ? error.message : String(error),
      },
      'caspio_community_enrichment_failed',
    );
    return {};
  }
}

async function fetchFullResidentDataIfNeeded(
  companyId: number,
  companyKey: string,
  residentId: number,
  communityId: number | null,
  existing?: AllResidentData | null,
): Promise<AllResidentData> {
  if (existing) {
    return existing;
  }

  const credentials = await resolveAlisCredentials(companyId, companyKey);
  return fetchAllResidentData(credentials, residentId, communityId);
}

/**
 * Build AlisPayload from fetched resident data for mapper reuse.
 */
function buildAlisPayload(
  residentId: number,
  event: AlisEvent,
  fullResidentData: AllResidentData,
): AlisPayload {
  return {
    success: true,
    residentId,
    timestamp: event.EventMessageDate,
    apiBase: '',
    data: {
      resident: fullResidentData.resident,
      basicInfo: fullResidentData.basicInfo,
      insurance: fullResidentData.insurance,
      roomAssignments: fullResidentData.roomAssignments,
      diagnosesAndAllergies: fullResidentData.diagnosesAndAllergies,
      diagnosesAndAllergiesFull: fullResidentData.diagnosesAndAllergiesFull ?? null,
      contacts: fullResidentData.contacts,
      community: fullResidentData.community ?? null,
    },
    counts: {
      insurance: fullResidentData.insurance.length,
      roomAssignments: fullResidentData.roomAssignments.length,
      diagnosesAndAllergies: fullResidentData.diagnosesAndAllergies.length,
      contacts: fullResidentData.contacts.length,
    },
  };
}

async function findExistingPatient(
  patientNumber: string,
  cuid?: string,
): Promise<{ found: boolean; id?: string; record?: CarePatientTableApiRecord }> {
  if (cuid) {
    const match = await findRecordByFields(env.CASPIO_TABLE_NAME, [
      { field: 'PatientNumber', value: patientNumber },
      { field: 'CUID', value: cuid },
    ]);
    if (match.found) {
      return { found: true, id: match.id, record: match.record as CarePatientTableApiRecord };
    }
  }

  const fallback = await findByPatientNumber(env.CASPIO_TABLE_NAME, patientNumber);
  return {
    found: fallback.found,
    id: fallback.id,
    record: fallback.raw as CarePatientTableApiRecord | undefined,
  };
}

/** ALIS "ServiceType" (e.g. MC, AL) is a different concept from Caspio service-line classification — do not use it here. */
function getClassification(
  event: AlisEvent,
  residentData?: Record<string, unknown>,
  basicInfoData?: Record<string, unknown>,
): string | undefined {
  const classificationKeys = ['Classification', 'classification'];
  const notificationData = event.NotificationData as Record<string, unknown> | undefined;
  return (
    extractStringValue(notificationData, classificationKeys) ??
    extractNestedStringValue(notificationData, classificationKeys) ??
    (residentData ? extractStringValue(residentData, classificationKeys) : undefined) ??
    (basicInfoData ? extractStringValue(basicInfoData, classificationKeys) : undefined)
  );
}

function normalizeServiceType(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  return trimmed.toLowerCase();
}

function normalizeScenarioDate(primary?: string, fallback?: string): string {
  const value = (primary && primary.trim().length > 0 ? primary : undefined) ?? fallback ?? getTodayDateString();
  return value;
}

function normalizeScenarioDateTime(
  primary: string | undefined,
  fallback: string | undefined,
  communityName: string | undefined,
): string {
  const value = primary && primary.trim().length > 0 ? primary : fallback;
  return formatCaspioDateTime(value, communityTimeZone(communityName));
}

function isDefaultEndDateValue(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  if (normalized.length === 0) {
    return true;
  }
  return (
    normalized.startsWith('0001-01-01') ||
    normalized.startsWith('1900-01-01') ||
    normalized.startsWith('01/01/1900') ||
    normalized.startsWith('1/1/1900')
  );
}

function isOpenServiceRow(endDate: unknown): boolean {
  if (endDate === undefined || endDate === null) {
    return true;
  }
  if (typeof endDate === 'string') {
    if (isDefaultEndDateValue(endDate)) {
      return true;
    }
    const parsed = Date.parse(endDate);
    return Number.isNaN(parsed) ? false : new Date(parsed).getUTCFullYear() <= 1900;
  }
  if (endDate instanceof Date) {
    return Number.isNaN(endDate.getTime()) ? true : endDate.getUTCFullYear() <= 1900;
  }
  return false;
}

async function resolveServiceCommunityContext(params: {
  event: AlisEvent;
  companyId: number;
  residentId: number;
  communityId: number;
  fallbackRoomNumber?: string;
  fallbackCommunityName?: string;
}): Promise<ServiceCommunityContext> {
  const requestedRoomNumber = normalizeRoomIdentifier(
    extractRoomNumber(params.event) ?? params.fallbackRoomNumber,
  );

  const roomNumber = requestedRoomNumber;
  if (!roomNumber) {
    await recordEventIssue({
      companyId: params.companyId,
      eventType: params.event.EventType,
      eventMessageId: params.event.EventMessageId,
      residentId: params.residentId,
      communityId: params.communityId,
      stage: 'caspio_service_precheck',
      severity: 'warning',
      message: 'Service write skipped because room number could not be resolved',
      details: { reason: 'missing_room_number' },
      retryable: false,
    });
    logger.warn(
      {
        eventMessageId: params.event.EventMessageId,
        eventType: params.event.EventType,
        residentId: params.residentId,
        communityId: params.communityId,
      },
      'service_write_skipped_missing_room_number',
    );
    return { matched: false };
  }

  const communityName = normalizeCommunityName(params.fallbackCommunityName);
  if (!communityName) {
    await recordEventIssue({
      companyId: params.companyId,
      eventType: params.event.EventType,
      eventMessageId: params.event.EventMessageId,
      residentId: params.residentId,
      communityId: params.communityId,
      stage: 'caspio_service_precheck',
      severity: 'warning',
      message: 'Service write skipped because community name could not be resolved',
      details: { roomNumber, reason: 'missing_community_name' },
      retryable: false,
    });
    logger.warn(
      {
        eventMessageId: params.event.EventMessageId,
        eventType: params.event.EventType,
        residentId: params.residentId,
        communityId: params.communityId,
        roomNumber,
      },
      'service_write_skipped_missing_community_name',
    );
    return { matched: false };
  }

  const communityMatch = await findCommunityByIdAndRoomNumber(
    params.communityId,
    roomNumber,
    communityName,
  );
  if (!communityMatch.found || !communityMatch.record) {
    await recordEventIssue({
      companyId: params.companyId,
      eventType: params.event.EventType,
      eventMessageId: params.event.EventMessageId,
      residentId: params.residentId,
      communityId: params.communityId,
      stage: 'caspio_community_lookup',
      severity: 'warning',
      message: 'Service write skipped because community room was not found in Caspio',
      details: { roomNumber, communityName },
      retryable: false,
    });
    logger.warn(
      {
        eventMessageId: params.event.EventMessageId,
        eventType: params.event.EventType,
        residentId: params.residentId,
        communityId: params.communityId,
        roomNumber,
        communityName,
      },
      'service_write_skipped_community_room_not_found',
    );
    return { matched: false };
  }

  const cuid =
    typeof communityMatch.record.CUID === 'string' && communityMatch.record.CUID.trim().length > 0
      ? communityMatch.record.CUID.trim()
      : undefined;
  const matchedCommunityName =
    typeof communityMatch.record.CommunityName === 'string' &&
    communityMatch.record.CommunityName.trim().length > 0
      ? communityMatch.record.CommunityName.trim()
      : communityName;
  const matchedRoomNumber =
    normalizeRoomIdentifier(
      extractStringValue(communityMatch.record as Record<string, unknown>, [
        'RoomNumber',
        'roomNumber',
        'Room',
        'room',
        'ApartmentNumber',
        'Apartment',
      ]),
    ) ?? roomNumber;

  if (!cuid) {
    await recordEventIssue({
      companyId: params.companyId,
      eventType: params.event.EventType,
      eventMessageId: params.event.EventMessageId,
      residentId: params.residentId,
      communityId: params.communityId,
      stage: 'caspio_community_lookup',
      severity: 'warning',
      message: 'Service write skipped because matched community row has no CUID',
      details: { roomNumber, communityName },
      retryable: false,
    });
    logger.warn(
      {
        eventMessageId: params.event.EventMessageId,
        eventType: params.event.EventType,
        residentId: params.residentId,
        communityId: params.communityId,
        roomNumber,
        communityName,
      },
      'service_write_skipped_missing_cuid',
    );
    return { matched: false };
  }

  logger.info(
    {
      eventMessageId: params.event.EventMessageId,
      eventType: params.event.EventType,
      residentId: params.residentId,
      communityId: params.communityId,
      roomNumber: matchedRoomNumber,
      resolvedCuid: cuid,
      resolvedCommunityName: matchedCommunityName ?? null,
    },
    'service_community_context_resolved',
  );

  const communityGroup =
    typeof communityMatch.record.CommunityGroup === 'string' &&
    communityMatch.record.CommunityGroup.trim().length > 0
      ? communityMatch.record.CommunityGroup.trim()
      : undefined;

  return {
    matched: true,
    cuid,
    communityName: matchedCommunityName,
    communityGroup,
    roomNumber: matchedRoomNumber,
  };
}

async function createServiceRow(params: {
  patientNumber?: string;
  cuid: string;
  communityName?: string;
  communityGroup?: string;
  roomNumber?: string;
  serviceType?: string;
  startDate: string;
  endDate?: string;
  eventMessageId?: string | number;
  eventType?: string;
  residentId?: number;
  communityId?: number;
  source?: string;
  residentName?: string;
}): Promise<void> {
  const serviceRecord = mapServiceRecord({
    patientNumber: params.patientNumber,
    cuid: params.cuid,
    communityName: params.communityName,
    communityGroup: params.communityGroup,
    roomNumber: params.roomNumber,
    serviceType: params.serviceType,
    startDate: params.startDate,
    endDate: params.endDate,
    residentName: params.patientNumber ? params.residentName : undefined,
  });
  const { Service_ID, ...serviceRecordForWrite } = serviceRecord;
  const filters: Array<{ field: string; value: string | number | boolean }> = [
    { field: 'CUID', value: params.cuid },
    { field: 'StartDate', value: params.startDate },
  ];
  if (params.patientNumber) {
    filters.push({ field: 'PatientNumber', value: params.patientNumber });
  }
  if (params.serviceType) {
    filters.push({ field: 'ServiceType', value: params.serviceType });
  }

  if (params.patientNumber && params.serviceType) {
    const openRows = await listOpenServiceRowsForPatient({
      patientNumber: params.patientNumber,
      cuid: params.cuid,
    });
    const sameOpenLine = openRows.filter((row) => {
      if (normalizeServiceType(row.record.ServiceType) !== normalizeServiceType(params.serviceType)) {
        return false;
      }
      return readServiceRowCuid(row.record) === params.cuid;
    });
    if (sameOpenLine.length > 0) {
      await writeResidentNameOnRows(sameOpenLine, params.residentName);
      logger.info(
        {
          eventMessageId: params.eventMessageId,
          eventType: params.eventType,
          residentId: params.residentId,
          communityId: params.communityId,
          source: params.source,
          patientNumber: params.patientNumber,
          cuid: params.cuid,
          serviceType: params.serviceType,
          startDate: params.startDate,
          existingIds: sameOpenLine.map((row) => row.id),
        },
        'service_row_skipped_existing_open_line',
      );
      return;
    }
  }

  const result = await upsertByFields(
    env.CASPIO_SERVICE_TABLE_NAME,
    filters,
    serviceRecordForWrite as Record<string, unknown>,
  );
  logger.info(
    {
      eventMessageId: params.eventMessageId,
      eventType: params.eventType,
      residentId: params.residentId,
      communityId: params.communityId,
      source: params.source,
      patientNumber: params.patientNumber ?? null,
      cuid: params.cuid,
      roomNumber: params.roomNumber ?? null,
      serviceType: params.serviceType ?? null,
      startDate: params.startDate,
      endDate: params.endDate ?? null,
      action: result.action,
      caspioId: result.id ?? null,
    },
    'service_row_upserted',
  );
}

async function writeResidentNameOnRows(
  rows: Array<{ id: string; record: { ResidentName?: unknown } }>,
  residentName: string | undefined,
): Promise<void> {
  if (!residentName) return;
  for (const row of rows) {
    const current = typeof row.record.ResidentName === 'string' ? row.record.ResidentName.trim() : '';
    if (current === residentName) continue;
    await updateRecordById(env.CASPIO_SERVICE_TABLE_NAME, row.id, { ResidentName: residentName });
  }
}

async function closeLatestServiceRow(params: {
  companyId: number;
  patientNumber: string;
  cuid: string;
  endDate: string;
  eventMessageId?: string | number;
  eventType?: string;
  residentId?: number;
  communityId?: number;
  source?: string;
}): Promise<void> {
  const openRows = await listOpenServiceRowsForPatient({
    patientNumber: params.patientNumber,
    cuid: params.cuid,
  });

  if (openRows.length === 0) {
    await recordEventIssue({
      companyId: params.companyId,
      eventType: params.eventType ?? 'unknown',
      eventMessageId: String(params.eventMessageId ?? ''),
      residentId: params.residentId,
      communityId: params.communityId,
      stage: 'caspio_service_lookup',
      severity: 'warning',
      message: 'Service close skipped because no existing service row was found',
      details: {
        source: params.source ?? null,
        patientNumber: params.patientNumber,
        cuid: params.cuid,
      },
      retryable: false,
    });
    logger.warn(
      {
        eventMessageId: params.eventMessageId,
        eventType: params.eventType,
        residentId: params.residentId,
        communityId: params.communityId,
        source: params.source,
        patientNumber: params.patientNumber,
        cuid: params.cuid,
      },
      'service_close_skipped_no_existing_row',
    );
    return;
  }

  for (const serviceRow of openRows) {
    if (serviceRow.record?.EndDate === params.endDate) {
      continue;
    }
    await updateRecordById(env.CASPIO_SERVICE_TABLE_NAME, serviceRow.id, { EndDate: params.endDate });
    logger.info(
      {
        eventMessageId: params.eventMessageId,
        eventType: params.eventType,
        residentId: params.residentId,
        communityId: params.communityId,
        source: params.source,
        serviceRowId: serviceRow.id,
        patientNumber: params.patientNumber,
        cuid: params.cuid,
        endDate: params.endDate,
      },
      'service_row_closed',
    );
  }
}

async function closeOpenVacantServiceRowForCuid(params: {
  cuid: string;
  endDate: string;
  eventMessageId?: string | number;
  eventType?: string;
  residentId?: number;
  communityId?: number;
  source?: string;
}): Promise<void> {
  const openVacantRows = await listOpenServiceRowsByCuidAndServiceType({
    cuid: params.cuid,
    serviceType: ROOM_VACANCY_SERVICE_TYPE,
  });

  if (openVacantRows.length === 0) {
    logger.info(
      {
        eventMessageId: params.eventMessageId,
        eventType: params.eventType,
        residentId: params.residentId,
        communityId: params.communityId,
        source: params.source,
        cuid: params.cuid,
      },
      'destination_vacant_service_row_not_found',
    );
    return;
  }

  for (const openVacantRow of openVacantRows) {
    await updateRecordById(env.CASPIO_SERVICE_TABLE_NAME, openVacantRow.id, { EndDate: params.endDate });
    logger.info(
      {
        eventMessageId: params.eventMessageId,
        eventType: params.eventType,
        residentId: params.residentId,
        communityId: params.communityId,
        source: params.source,
        serviceRowId: openVacantRow.id,
        cuid: params.cuid,
        endDate: params.endDate,
      },
      'destination_vacant_service_row_closed',
    );
  }
}

async function ensureOpenRoomVacant(params: {
  cuid: string;
  communityName?: string;
  communityGroup?: string;
  roomNumber?: string;
  startDate: string;
  eventMessageId?: string | number;
  eventType?: string;
  residentId?: number;
  communityId?: number;
  source: string;
}): Promise<void> {
  const openVacantRows = await listOpenServiceRowsByCuidAndServiceType({
    cuid: params.cuid,
    serviceType: ROOM_VACANCY_SERVICE_TYPE,
  });
  if (openVacantRows.length > 0) {
    logger.info(
      {
        eventMessageId: params.eventMessageId,
        eventType: params.eventType,
        residentId: params.residentId,
        communityId: params.communityId,
        source: params.source,
        cuid: params.cuid,
        openVacantCount: openVacantRows.length,
      },
      'room_vacant_skipped_open_row_exists',
    );
    return;
  }

  await createServiceRow({
    cuid: params.cuid,
    communityName: params.communityName,
    communityGroup: params.communityGroup,
    roomNumber: params.roomNumber,
    serviceType: ROOM_VACANCY_SERVICE_TYPE,
    startDate: params.startDate,
    eventMessageId: params.eventMessageId,
    eventType: params.eventType,
    residentId: params.residentId,
    communityId: params.communityId,
    source: params.source,
  });
}

function readServiceRowCuid(record: { CUID?: string; [key: string]: unknown } | undefined): string | undefined {
  const value = record?.CUID ?? record?.cuid;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  return undefined;
}

function readServiceRowRoom(record: { RoomNumber?: string; [key: string]: unknown } | undefined): string | undefined {
  const value = record?.RoomNumber ?? record?.Room ?? record?.roomNumber ?? record?.room;
  if (typeof value === 'number' && Number.isFinite(value)) return normalizeRoomIdentifier(String(value));
  if (typeof value === 'string') return normalizeRoomIdentifier(value);
  return undefined;
}

/**
 * Rooms the resident is leaving. A CUID change is one signal. An open service row on a
 * different CUID is the other: the patient row may already show the new room when an earlier
 * update moved it, or the old-room community lookup may miss, and the Intervene line stays open.
 */
async function roomsLeftBehindOnMove(params: {
  event: AlisEvent;
  patientNumber: string;
  destinationCuid: string;
  previousCuid?: string;
  previousRoom?: string;
}): Promise<Array<{ cuid: string; roomNumber?: string }>> {
  const roomMove =
    ROOM_NOTIFICATION_PRIORITY_EVENT_TYPES.has(params.event.EventType) ||
    hasRoomMovementData(params.event);
  const cuidChanged = Boolean(params.previousCuid && params.previousCuid !== params.destinationCuid);
  if (!roomMove && !cuidChanged) return [];

  const rooms = new Map<string, { cuid: string; roomNumber?: string }>();
  const remember = (cuid: string | undefined, roomNumber: string | undefined) => {
    if (!cuid || cuid === params.destinationCuid) return;
    const existing = rooms.get(cuid);
    if (!existing) {
      rooms.set(cuid, { cuid, roomNumber });
      return;
    }
    if (!existing.roomNumber && roomNumber) existing.roomNumber = roomNumber;
  };

  if (roomMove) {
    const openRows = await listOpenServiceRowsForPatient({ patientNumber: params.patientNumber });
    for (const row of openRows) {
      remember(readServiceRowCuid(row.record), readServiceRowRoom(row.record));
    }
  }
  remember(params.previousCuid, params.previousRoom);
  if (rooms.size === 1 && params.previousRoom) {
    const only = [...rooms.values()][0];
    if (only && !only.roomNumber) only.roomNumber = params.previousRoom;
  }
  return [...rooms.values()];
}

/**
 * Service rows are keyed by PatientNumber + CUID. CUID is resolved from the Caspio community
 * table by (CommunityId, CommunityName, room number). Data model: each room has a distinct CUID—two rooms
 * must not share the same CUID—so an in-community room change implies a CUID change whenever
 * enrichment uses room-level rows.
 *
 * For `resident.room_changed`, use NotificationData `UnassignedRoom` / `AssignedRoom` to
 * resolve old vs new CUID from the community table; fall back to the stored patient row when
 * the payload omits a room. Also close any open resident service row whose CUID is not the
 * destination, including when the patient row was already moved and the old-room lookup misses.
 * Close those rows, insert a room Vacant line on each old CUID (no PatientNumber), then open
 * the resident’s active service line on the new CUID.
 */
async function applyRoomTransferServiceTable(params: {
  event: AlisEvent;
  companyId: number;
  companyKey: string;
  residentId: number;
  communityId: number;
  patientNumber: string;
  previousCuid: string;
  nextCuid: string;
  previousRoom?: string;
  oldRooms?: Array<{ cuid: string; roomNumber?: string }>;
  nextCommunityName?: string;
  nextCommunityGroup?: string;
  incomingServiceType: string | undefined;
  residentName?: string;
}): Promise<void> {
  await rememberResidentLifecycle(
    residentLifecycleKey(params.companyId, params.residentId),
    params.event.EventMessageDate,
  );

  const boundaryDate = normalizeScenarioDateTime(
    params.event.EventMessageDate,
    undefined,
    params.nextCommunityName,
  );

  let incomingServiceType = params.incomingServiceType;
  if (!incomingServiceType) {
    const fullResidentData = await fetchFullResidentDataIfNeeded(
      params.companyId,
      params.companyKey,
      params.residentId,
      params.communityId,
    );
    const resident = fullResidentData.resident as Record<string, unknown>;
    const basicInfo = fullResidentData.basicInfo as Record<string, unknown>;
    incomingServiceType = getClassification(params.event, resident, basicInfo);
  }

  const resolvedServiceType =
    incomingServiceType ?? SERVICE_LINE_UNASSIGNED_CLASSIFICATION;

  const oldRooms = (
    params.oldRooms && params.oldRooms.length > 0
      ? params.oldRooms
      : [{ cuid: params.previousCuid, roomNumber: params.previousRoom }]
  ).filter((room) => room.cuid.length > 0 && room.cuid !== params.nextCuid);

  for (const oldRoom of oldRooms) {
    const previousRoomTrimmed = normalizeRoomIdentifier(oldRoom.roomNumber);
    const oldRoomEnrichment = previousRoomTrimmed
      ? await getCommunityEnrichment(params.communityId, previousRoomTrimmed, params.nextCommunityName)
      : undefined;

    await closeLatestServiceRow({
      companyId: params.companyId,
      patientNumber: params.patientNumber,
      cuid: oldRoom.cuid,
      endDate: boundaryDate,
      eventMessageId: params.event.EventMessageId,
      eventType: params.event.EventType,
      residentId: params.residentId,
      communityId: params.communityId,
      source: 'room_transfer_close_old',
    });

    await ensureOpenRoomVacant({
      cuid: oldRoom.cuid,
      communityName: oldRoomEnrichment?.CommunityName ?? undefined,
      communityGroup: oldRoomEnrichment?.CommunityGroup,
      roomNumber: previousRoomTrimmed,
      startDate: boundaryDate,
      eventMessageId: params.event.EventMessageId,
      eventType: params.event.EventType,
      residentId: params.residentId,
      communityId: params.communityId,
      source: 'room_transfer_old_room_vacant',
    });
  }

  const destinationRows = await listOpenServiceRowsForPatient({
    patientNumber: params.patientNumber,
    cuid: params.nextCuid,
  });
  const destinationAlreadyOpen = destinationRows.some((row) => {
    const rowCuid = readServiceRowCuid(row.record);
    if (!rowCuid || rowCuid !== params.nextCuid) return false;
    const serviceType = typeof row.record.ServiceType === 'string' ? row.record.ServiceType : undefined;
    return normalizeServiceType(serviceType) === normalizeServiceType(resolvedServiceType);
  });
  if (!destinationAlreadyOpen) {
    await createServiceRow({
      patientNumber: params.patientNumber,
      cuid: params.nextCuid,
      communityName: params.nextCommunityName,
      communityGroup: params.nextCommunityGroup,
      roomNumber: normalizeRoomIdentifier(extractAssignedRoom(params.event) ?? extractRoomNumber(params.event)),
      serviceType: resolvedServiceType,
      startDate: boundaryDate,
      eventMessageId: params.event.EventMessageId,
      eventType: params.event.EventType,
      residentId: params.residentId,
      communityId: params.communityId,
      residentName: params.residentName,
      source: 'room_transfer_new_room',
    });
  }

  await closeOpenVacantServiceRowForCuid({
    cuid: params.nextCuid,
    endDate: boundaryDate,
    eventMessageId: params.event.EventMessageId,
    eventType: params.event.EventType,
    residentId: params.residentId,
    communityId: params.communityId,
    source: 'room_transfer_destination_vacant',
  });
  if (destinationAlreadyOpen) {
    await closeDuplicateOpenServiceRows(destinationRows, resolvedServiceType, boundaryDate);
    await writeResidentNameOnRows(destinationRows, params.residentName);
  }

  logger.info(
    {
      eventMessageId: params.event.EventMessageId,
      eventType: params.event.EventType,
      residentId: params.residentId,
      communityId: params.communityId,
      patientNumber: params.patientNumber,
      previousCuid: params.previousCuid,
      nextCuid: params.nextCuid,
      previousRooms: oldRooms.map((room) => ({
        cuid: room.cuid,
        roomNumber: normalizeRoomIdentifier(room.roomNumber) ?? null,
      })),
      serviceType: resolvedServiceType,
    },
    'room_transfer_service_completed',
  );
}

async function closeOpenOffPremEpisode(params: {
  patientNumber: string;
  cuid?: string;
  leaveId?: number;
  offPremEnd: string;
  closeReason: 'leave_end' | 'move_out';
}): Promise<void> {
  const openEpisode = await findOpenOffPremEpisode({
    patientNumber: params.patientNumber,
    cuid: params.cuid,
    leaveId: params.leaveId,
  });

  if (!openEpisode.found || !openEpisode.id || !openEpisode.record?.OffPremStart) {
    logger.warn(
      {
        patientNumber: params.patientNumber,
        cuid: params.cuid,
        leaveId: params.leaveId,
      },
      'off_prem_open_episode_not_found',
    );
    return;
  }

  const closePatch = mapOffPremEndPatch({
    offPremStart: String(openEpisode.record.OffPremStart),
    offPremEnd: params.offPremEnd,
    closeReason: params.closeReason,
  });
  await updateRecordById(env.CASPIO_OFF_PREM_HISTORY_TABLE_NAME, openEpisode.id, closePatch);
}

/**
 * Handle move-in event
 */
async function handleMoveInEvent(
  event: AlisEvent,
  companyId: number,
  companyKey: string,
  residentId: number,
  communityId: number,
): Promise<void> {
  logger.info(
    { eventMessageId: event.EventMessageId, residentId, communityId },
    'handling_move_in_event',
  );

  const fullResidentData = await fetchFullResidentDataIfNeeded(
    companyId,
    companyKey,
    residentId,
    communityId,
  );

  const payload = buildAlisPayload(residentId, event, fullResidentData);
  const roomNumber = normalizeRoomIdentifier(extractRoomNumber(event));
  const mappedCommunity = mapCommunityRecord(payload);
  const mappedCommunityName = mappedCommunity.CommunityName;
  const communityContext = await applyCommunityEnrichment(communityId, roomNumber, mappedCommunityName);
  const existingPatient = await findExistingPatient(String(residentId), communityContext.CUID);
  const patientRecord = mapPatientRecord(payload, {
    ...communityContext,
    Address: communityContext.Address ?? mappedCommunity.Address,
    City: communityContext.City ?? mappedCommunity.City,
    State: communityContext.State ?? mappedCommunity.State,
    Zip: communityContext.Zip ?? mappedCommunity.Zip,
  });
  retainStoredPatientAddress(patientRecord, existingPatient.record, payload);
  patientRecord.PatientNumber = String(residentId);
  if (roomNumber) {
    patientRecord.RoomNumber = roomNumber;
  }
  if (!patientRecord.Service_Start_Date) {
    patientRecord.Service_Start_Date = patientRecord.Move_in_Date ?? getTodayDateString();
  }

  const result = await upsertByFields(
    env.CASPIO_TABLE_NAME,
    patientRecord.CUID
      ? [
          { field: 'PatientNumber', value: patientRecord.PatientNumber },
          { field: 'CUID', value: patientRecord.CUID },
        ]
      : [{ field: 'PatientNumber', value: patientRecord.PatientNumber }],
    patientRecord as Record<string, unknown>,
  );

  const resident = fullResidentData.resident as Record<string, unknown>;
  const basicInfo = fullResidentData.basicInfo as Record<string, unknown>;
  const serviceType =
    getClassification(event, resident, basicInfo) ?? SERVICE_LINE_UNASSIGNED_CLASSIFICATION;
  const serviceCommunity = await resolveServiceCommunityContext({
    event,
    companyId,
    residentId,
    communityId,
    fallbackRoomNumber: normalizeRoomIdentifier(getPatientRoomNumber(patientRecord)),
    fallbackCommunityName: communityContext.CommunityName ?? mappedCommunityName,
  });
  if (serviceCommunity.matched && serviceCommunity.cuid) {
    const startDate = normalizeScenarioDateTime(
      patientRecord.Move_in_Date,
      event.EventMessageDate,
      serviceCommunity.communityName,
    );
    await closeOpenVacantServiceRowForCuid({
      cuid: serviceCommunity.cuid,
      endDate: startDate,
      eventMessageId: event.EventMessageId,
      eventType: event.EventType,
      residentId,
      communityId,
      source: 'move_in_close_vacant',
    });
    await createServiceRow({
      patientNumber: String(residentId),
      cuid: serviceCommunity.cuid,
      communityName: serviceCommunity.communityName,
      communityGroup: serviceCommunity.communityGroup,
      roomNumber: serviceCommunity.roomNumber,
      serviceType,
      startDate,
      eventMessageId: event.EventMessageId,
      eventType: event.EventType,
      residentId,
      communityId,
      residentName: residentNameFromRecords(
        resident,
        basicInfo,
        event.NotificationData as Record<string, unknown> | undefined,
      ),
      source: 'move_in',
    });
  }

  logger.info(
    {
      eventMessageId: event.EventMessageId,
      residentId,
      communityId,
      action: result.action,
      caspioId: result.id,
    },
    'move_in_event_upserted_patient_and_service',
  );
}

/**
 * Handle move-out event
 */
async function handleMoveOutEvent(
  event: AlisEvent,
  companyId: number,
  companyKey: string,
  residentId: number,
  communityId: number,
): Promise<void> {
  logger.info(
    { eventMessageId: event.EventMessageId, residentId, communityId },
    'handling_move_out_event',
  );

  const roomNumber = normalizeRoomIdentifier(extractRoomNumber(event));
  const communityContext = await applyCommunityEnrichment(communityId, roomNumber);
  const existing = await findExistingPatient(String(residentId), communityContext.CUID);

  if (!existing.found || !existing.id) {
    await recordEventIssue({
      companyId,
      eventType: event.EventType,
      eventMessageId: event.EventMessageId,
      residentId,
      communityId,
      stage: 'caspio_patient_lookup',
      severity: 'warning',
      message: 'Move-out event skipped because resident was not found in Caspio',
      details: {
        requestedCuid: communityContext.CUID ?? null,
        roomNumber: roomNumber ?? null,
      },
      retryable: false,
    });
    logger.warn(
      {
        eventMessageId: event.EventMessageId,
        residentId,
        communityId,
      },
      'move_out_event_resident_not_found_skipping',
    );
    return;
  }

  const notificationData = event.NotificationData as Record<string, unknown> | undefined;
  const moveOutDate = normalizeScenarioDate(
    extractStringValue(notificationData, ['PhysicalMoveOutDate', 'MoveOutDate', 'MoveOutDateTime']),
    event.EventMessageDate,
  );

  const updateData: Partial<CarePatientTableApiRecord> = {
    PatientNumber: String(residentId),
    CUID: communityContext.CUID,
    CommunityName: communityContext.CommunityName,
    On_Prem: false,
    Off_Prem: false,
  };

  if (!existing.record?.Move_Out_Date) {
    updateData.Move_Out_Date = moveOutDate;
  }

  if (!existing.record?.Service_End_Date) {
    updateData.Service_End_Date = moveOutDate;
  }

  await updateRecordById(env.CASPIO_TABLE_NAME, existing.id, updateData);
  await rememberResidentLifecycle(residentLifecycleKey(companyId, residentId), event.EventMessageDate);

  await fetchFullResidentDataIfNeeded(
    companyId,
    companyKey,
    residentId,
    communityId,
  );

  logger.info(
    {
      eventMessageId: event.EventMessageId,
      residentId,
      communityId,
      caspioId: existing.id,
    },
    'move_out_event_updated_patient_record',
  );

  const serviceCommunity = await resolveServiceCommunityContext({
    event,
    companyId,
    residentId,
    communityId,
    fallbackRoomNumber: normalizeRoomIdentifier(getPatientRoomNumber(existing.record)),
    fallbackCommunityName:
      communityContext.CommunityName ?? trimNonEmpty(existing.record?.CommunityName),
  });
  if (serviceCommunity.matched && serviceCommunity.cuid) {
    const serviceBoundaryDate = formatCaspioDateTime(
      event.EventMessageDate,
      communityTimeZone(serviceCommunity.communityName ?? communityContext.CommunityName),
    );
    await closeLatestServiceRow({
      companyId,
      patientNumber: String(residentId),
      cuid: serviceCommunity.cuid,
      endDate: serviceBoundaryDate,
      eventMessageId: event.EventMessageId,
      eventType: event.EventType,
      residentId,
      communityId,
      source: 'move_out',
    });
  }

  await closeOpenOffPremEpisode({
    patientNumber: String(residentId),
    cuid: communityContext.CUID,
    offPremEnd: moveOutDate,
    closeReason: 'move_out',
  });
}

/**
 * Handle `resident.room_unassigned`: the resident is removed from their room but stays in the
 * community (NOT a move-out). NotificationData carries `UnassignedRoom` (the vacated room) and
 * `AsOfDateUTC` (the effective date); `AssignedRoom` is null because there is no replacement room.
 *
 * Effect:
 *  - Patient row: `RoomNumber` -> `UNASSIGNED_ROOM_LABEL` ("Unassigned"); CUID/prem/move-out
 *    fields are left untouched so the resident remains in-community.
 *  - Service table: close the resident's active line on the old room's CUID and open a room-level
 *    `Vacant` line (no PatientNumber) on that CUID, both dated at `AsOfDateUTC`.
 */
async function handleRoomUnassignedEvent(
  event: AlisEvent,
  companyId: number,
  residentId: number,
  communityId: number,
): Promise<void> {
  logger.info(
    { eventMessageId: event.EventMessageId, residentId, communityId },
    'handling_room_unassigned_event',
  );

  const notificationData = event.NotificationData as Record<string, unknown> | undefined;
  const unassignedRoom = normalizeRoomIdentifier(extractUnassignedRoom(event));

  if (!unassignedRoom) {
    await recordEventIssue({
      companyId,
      eventType: event.EventType,
      eventMessageId: event.EventMessageId,
      residentId,
      communityId,
      stage: 'webhook_payload',
      severity: 'warning',
      message: 'Room-unassigned event skipped because UnassignedRoom was missing',
      details: { notificationData: notificationData ?? null },
      retryable: false,
    });
    logger.warn(
      { eventMessageId: event.EventMessageId, residentId, communityId },
      'room_unassigned_event_missing_unassigned_room_skipping',
    );
    return;
  }

  const communityContext = await applyCommunityEnrichment(communityId, unassignedRoom);
  const existing = await findExistingPatient(String(residentId), communityContext.CUID);

  if (!existing.found || !existing.id) {
    await recordEventIssue({
      companyId,
      eventType: event.EventType,
      eventMessageId: event.EventMessageId,
      residentId,
      communityId,
      stage: 'caspio_patient_lookup',
      severity: 'warning',
      message: 'Room-unassigned event skipped because resident was not found in Caspio',
      details: {
        requestedCuid: communityContext.CUID ?? null,
        roomNumber: unassignedRoom,
      },
      retryable: false,
    });
    logger.warn(
      { eventMessageId: event.EventMessageId, residentId, communityId },
      'room_unassigned_event_resident_not_found_skipping',
    );
    return;
  }

  await updateRecordById(env.CASPIO_TABLE_NAME, existing.id, {
    PatientNumber: String(residentId),
    RoomNumber: UNASSIGNED_ROOM_LABEL,
  });
  await rememberResidentLifecycle(residentLifecycleKey(companyId, residentId), event.EventMessageDate);

  logger.info(
    {
      eventMessageId: event.EventMessageId,
      residentId,
      communityId,
      caspioId: existing.id,
      previousRoom: unassignedRoom,
    },
    'room_unassigned_event_updated_patient_record',
  );

  const serviceCommunity = await resolveServiceCommunityContext({
    event,
    companyId,
    residentId,
    communityId,
    fallbackRoomNumber:
      unassignedRoom ?? normalizeRoomIdentifier(getPatientRoomNumber(existing.record)),
    fallbackCommunityName:
      communityContext.CommunityName ?? trimNonEmpty(existing.record?.CommunityName),
  });

  if (!serviceCommunity.matched || !serviceCommunity.cuid) {
    return;
  }

  const boundaryDate = normalizeScenarioDateTime(
    extractStringValue(notificationData, ['AsOfDateUTC', 'asOfDateUTC']),
    event.EventMessageDate,
    serviceCommunity.communityName ?? communityContext.CommunityName,
  );

  await closeLatestServiceRow({
    companyId,
    patientNumber: String(residentId),
    cuid: serviceCommunity.cuid,
    endDate: boundaryDate,
    eventMessageId: event.EventMessageId,
    eventType: event.EventType,
    residentId,
    communityId,
    source: 'room_unassigned_close',
  });

  await ensureOpenRoomVacant({
    cuid: serviceCommunity.cuid,
    communityName: serviceCommunity.communityName,
    communityGroup: serviceCommunity.communityGroup,
    roomNumber: serviceCommunity.roomNumber,
    startDate: boundaryDate,
    eventMessageId: event.EventMessageId,
    eventType: event.EventType,
    residentId,
    communityId,
    source: 'room_unassigned_room_vacant',
  });

  logger.info(
    {
      eventMessageId: event.EventMessageId,
      residentId,
      communityId,
      cuid: serviceCommunity.cuid,
      previousRoom: serviceCommunity.roomNumber ?? unassignedRoom,
    },
    'room_unassigned_service_completed',
  );
}

/**
 * Handle other update events (basic_info_updated, created, contact.updated, etc.)
 */
async function handleUpdateEvent(
  event: AlisEvent,
  companyId: number,
  companyKey: string,
  residentId: number,
  communityId: number,
): Promise<void> {
  logger.info(
    { eventMessageId: event.EventMessageId, residentId, communityId, eventType: event.EventType },
    'handling_update_event',
  );

  const roomNumber = normalizeRoomIdentifier(extractRoomNumber(event));
  let communityContext = await applyCommunityEnrichment(communityId, roomNumber);
  const existing = await findExistingPatient(String(residentId), communityContext.CUID);

  if (!existing.found || !existing.id) {
    await recordEventIssue({
      companyId,
      eventType: event.EventType,
      eventMessageId: event.EventMessageId,
      residentId,
      communityId,
      stage: 'caspio_patient_lookup',
      severity: 'warning',
      message: 'Update event skipped because resident was not found in Caspio',
      details: {
        requestedCuid: communityContext.CUID ?? null,
        roomNumber: roomNumber ?? null,
      },
      retryable: false,
    });
    logger.info(
      {
        eventMessageId: event.EventMessageId,
        residentId,
        communityId,
        eventType: event.EventType,
      },
      'update_event_resident_not_found_ignoring',
    );
    return;
  }

  const fullResidentData = await fetchFullResidentDataIfNeeded(
    companyId,
    companyKey,
    residentId,
    communityId,
  );

  const payload = buildAlisPayload(residentId, event, fullResidentData);
  const mappedCommunity = mapCommunityRecord(payload);
  const mappedCommunityName = mappedCommunity.CommunityName;
  const patientRecord = mapPatientRecord(payload, {
    ...communityContext,
    Address: communityContext.Address ?? mappedCommunity.Address,
    City: communityContext.City ?? mappedCommunity.City,
    State: communityContext.State ?? mappedCommunity.State,
    Zip: communityContext.Zip ?? mappedCommunity.Zip,
  });
  retainStoredPatientAddress(patientRecord, existing.record, payload);
  applyPreferredRoomFromEvent(event, patientRecord, roomNumber);
  const selectedRoomNumber = chooseRoomNumberForUpdate(
    event,
    getPatientRoomNumber(patientRecord),
    getPatientRoomNumber(existing.record),
    roomNumber,
  );
  if (selectedRoomNumber) {
    patientRecord.RoomNumber = selectedRoomNumber;
  }
  const effectiveRoom = selectedRoomNumber ?? roomNumber;
  communityContext = await applyCommunityEnrichment(
    communityId,
    effectiveRoom,
    patientRecord.CommunityName ?? mappedCommunityName ?? trimNonEmpty(existing.record?.CommunityName),
  );
  patientRecord.CUID = communityContext.CUID ?? patientRecord.CUID;
  patientRecord.CommunityName = communityContext.CommunityName ?? patientRecord.CommunityName;
  patientRecord.PatientNumber = String(residentId);
  const patchWithoutMoveIn =
    event.EventType === 'residents.move_in_out_info_updated'
      ? patientRecord
      : (({ Move_in_Date, ...rest }) => rest)(patientRecord);

  if (isPatientRecordMovedOut(existing.record)) {
    stripPremFieldsFromPatch(patchWithoutMoveIn);
  } else {
    const openEpisode = await findOpenOffPremEpisode({
      patientNumber: String(residentId),
      cuid: trimNonEmpty(patientRecord.CUID) ?? trimNonEmpty(existing.record?.CUID),
    });
    if (openEpisode.found) {
      stripPremFieldsFromPatch(patchWithoutMoveIn);
    }
  }

  logger.debug(
    {
      eventMessageId: event.EventMessageId,
      residentId,
      communityId,
      caspioId: existing.id,
      patchKeys: Object.keys(patchWithoutMoveIn),
    },
    'update_event_applying_patch',
  );

  const unassignedRoomStr = extractUnassignedRoom(event);
  const transferCommunityName =
    mappedCommunityName ?? trimNonEmpty(existing.record?.CommunityName);
  const previousCuidFromUnassignedRoom = await resolveCuidForCommunityRoom(
    communityId,
    unassignedRoomStr,
    transferCommunityName,
  );
  const previousCuid =
    previousCuidFromUnassignedRoom ?? trimNonEmpty(existing.record?.CUID);
  const destinationRoom =
    normalizeRoomIdentifier(extractAssignedRoom(event) ?? extractRoomNumber(event)) ??
    normalizeRoomIdentifier(getPatientRoomNumber(patientRecord));
  const storedRoom = normalizeRoomIdentifier(getPatientRoomNumber(existing.record));
  const previousRoom =
    normalizeRoomIdentifier(unassignedRoomStr) ??
    (storedRoom && storedRoom !== destinationRoom ? storedRoom : undefined);
  const nextCuid = trimNonEmpty(patientRecord.CUID);
  const isCuidRoomTransfer = Boolean(
    previousCuid && nextCuid && previousCuid !== nextCuid,
  );

  await updateRecordById(env.CASPIO_TABLE_NAME, existing.id, patchWithoutMoveIn);

  const resident = fullResidentData.resident as Record<string, unknown>;
  const basicInfo = fullResidentData.basicInfo as Record<string, unknown>;
  let classificationForService = getClassification(event, resident, basicInfo);
  const caspioRowLooksMovedOut = isPatientRecordMovedOut(existing.record);
  const roomEventAllowsServiceDespiteMoveOutFields =
    caspioRowLooksMovedOut &&
    ROOM_NOTIFICATION_PRIORITY_EVENT_TYPES.has(event.EventType) &&
    hasRoomMovementData(event);
  const staleLifecycle = await isStaleResidentUpdate(
    residentLifecycleKey(companyId, residentId),
    event.EventMessageDate,
  );
  const skipServiceTransitions =
    staleLifecycle || (caspioRowLooksMovedOut && !roomEventAllowsServiceDespiteMoveOutFields);
  if (staleLifecycle) {
    logger.info(
      {
        eventMessageId: event.EventMessageId,
        eventType: event.EventType,
        residentId,
        communityId,
        eventMessageDate: event.EventMessageDate,
      },
      'update_event_service_skipped_stale_lifecycle',
    );
  }
  if (roomEventAllowsServiceDespiteMoveOutFields) {
    logger.info(
      {
        eventMessageId: event.EventMessageId,
        eventType: event.EventType,
        residentId,
        communityId,
      },
      'update_event_service_room_event_proceeds_despite_move_out_fields_on_row',
    );
  }
  if (skipServiceTransitions) {
    if (!staleLifecycle) {
      logger.info(
        {
          eventMessageId: event.EventMessageId,
          eventType: event.EventType,
          residentId,
          communityId,
        },
        'update_event_service_skipped_patient_moved_out',
      );
    }
  } else {
    const oldRooms = nextCuid
      ? await roomsLeftBehindOnMove({
          event,
          patientNumber: String(residentId),
          destinationCuid: nextCuid,
          previousCuid,
          previousRoom,
        })
      : [];
    if (nextCuid && oldRooms.length > 0) {
      await applyRoomTransferServiceTable({
        event,
        companyId,
        companyKey,
        residentId,
        communityId,
        patientNumber: String(residentId),
        previousCuid: oldRooms[0]?.cuid ?? nextCuid,
        nextCuid,
        previousRoom: oldRooms[0]?.roomNumber ?? previousRoom,
        oldRooms,
        nextCommunityName: patientRecord.CommunityName ?? communityContext.CommunityName,
        nextCommunityGroup: communityContext.CommunityGroup,
        incomingServiceType: classificationForService,
        residentName: residentNameFromRecords(
          resident,
          basicInfo,
          event.NotificationData as Record<string, unknown> | undefined,
        ),
      });
    } else {
    const serviceRoomFallback =
      normalizeRoomIdentifier(getPatientRoomNumber(patientRecord)) ??
      normalizeRoomIdentifier(getPatientRoomNumber(existing.record));
    const serviceCommunity = await resolveServiceCommunityContext({
      event,
      companyId,
      residentId,
      communityId,
      fallbackRoomNumber: serviceRoomFallback,
      fallbackCommunityName:
        patientRecord.CommunityName ?? communityContext.CommunityName ?? trimNonEmpty(existing.record?.CommunityName),
    });
    if (serviceCommunity.matched && serviceCommunity.cuid) {
      const boundaryDate = normalizeScenarioDateTime(
        event.EventMessageDate,
        undefined,
        serviceCommunity.communityName,
      );
      const existingService = await findActiveOrLatestServiceRow({
        patientNumber: String(residentId),
        cuid: serviceCommunity.cuid,
      });

      const currentServiceType =
        existingService.found && existingService.record && typeof existingService.record.ServiceType === 'string'
          ? existingService.record.ServiceType
          : undefined;

      const preliminaryIncoming =
        classificationForService ?? SERVICE_LINE_UNASSIGNED_CLASSIFICATION;
      const preliminaryHasChanged =
        !currentServiceType ||
        normalizeServiceType(currentServiceType) !== normalizeServiceType(preliminaryIncoming);

      if (
        event.EventType === 'residents.basic_info_updated' &&
        (!classificationForService || !preliminaryHasChanged)
      ) {
        const refreshedResidentData = await fetchFullResidentDataIfNeeded(
          companyId,
          companyKey,
          residentId,
          communityId,
        );
        const refreshedResident = refreshedResidentData.resident as Record<string, unknown>;
        const refreshedBasicInfo = refreshedResidentData.basicInfo as Record<string, unknown>;
        const refreshedServiceType = getClassification(event, refreshedResident, refreshedBasicInfo);
        if (refreshedServiceType) {
          classificationForService = refreshedServiceType;
        }
      }

      const incomingServiceType =
        classificationForService ?? SERVICE_LINE_UNASSIGNED_CLASSIFICATION;
      const isFallbackUnassigned = classificationForService === undefined;

      const hasChanged =
        !currentServiceType ||
        normalizeServiceType(currentServiceType) !== normalizeServiceType(incomingServiceType);

      if (!existingService.found || !existingService.id || !existingService.record) {
        logger.info(
          {
            eventMessageId: event.EventMessageId,
            eventType: event.EventType,
            residentId,
            communityId,
            source: 'update_event',
            patientNumber: String(residentId),
            cuid: serviceCommunity.cuid,
            currentServiceType: currentServiceType ?? null,
            incomingServiceType,
            hasChanged,
            existingServiceFound: false,
          },
          'service_transition_evaluated',
        );
        await createServiceRow({
          patientNumber: String(residentId),
          cuid: serviceCommunity.cuid,
          communityName: serviceCommunity.communityName,
          communityGroup: serviceCommunity.communityGroup,
          roomNumber: serviceCommunity.roomNumber,
          serviceType: incomingServiceType,
          startDate: boundaryDate,
          eventMessageId: event.EventMessageId,
          eventType: event.EventType,
          residentId,
          communityId,
          residentName: residentNameFromRecords(
            resident,
            basicInfo,
            event.NotificationData as Record<string, unknown> | undefined,
          ),
          source: 'update_event_insert_first_service',
        });
      } else {
        const active = isOpenServiceRow(existingService.record.EndDate);
        logger.info(
          {
            eventMessageId: event.EventMessageId,
            eventType: event.EventType,
            residentId,
            communityId,
            source: 'update_event',
            serviceRowId: existingService.id,
            patientNumber: String(residentId),
            cuid: serviceCommunity.cuid,
            currentServiceType: currentServiceType ?? null,
            incomingServiceType,
            hasChanged,
            active,
            currentStartDate: existingService.record.StartDate ?? null,
            currentEndDate: existingService.record.EndDate ?? null,
            boundaryDate,
          },
          'service_transition_evaluated',
        );

        const currentStartDateMs = parseServiceDate(existingService.record.StartDate);
        const boundaryDateMs = parseServiceDate(boundaryDate);
        const staleFallbackUnassignedAfterVacant =
          active &&
          hasChanged &&
          isFallbackUnassigned &&
          normalizeServiceType(currentServiceType) === normalizeServiceType(ROOM_VACANCY_SERVICE_TYPE) &&
          normalizeServiceType(incomingServiceType) ===
            normalizeServiceType(SERVICE_LINE_UNASSIGNED_CLASSIFICATION) &&
          currentStartDateMs !== Number.NEGATIVE_INFINITY &&
          boundaryDateMs !== Number.NEGATIVE_INFINITY &&
          boundaryDateMs <= currentStartDateMs;

        if (staleFallbackUnassignedAfterVacant) {
          logger.info(
            {
              eventMessageId: event.EventMessageId,
              eventType: event.EventType,
              residentId,
              communityId,
              source: 'update_event_stale_unassigned_after_vacant',
              serviceRowId: existingService.id,
              patientNumber: String(residentId),
              cuid: serviceCommunity.cuid,
              currentServiceType: currentServiceType ?? null,
              incomingServiceType,
              currentStartDate: existingService.record.StartDate ?? null,
              boundaryDate,
            },
            'service_transition_skipped_stale_unassigned_after_vacant',
          );
          return;
        }

        if (active && hasChanged) {
          await updateRecordById(env.CASPIO_SERVICE_TABLE_NAME, existingService.id, {
            EndDate: boundaryDate,
          });
          logger.info(
            {
              eventMessageId: event.EventMessageId,
              eventType: event.EventType,
              residentId,
              communityId,
              source: 'update_event_classification_change',
              serviceRowId: existingService.id,
              patientNumber: String(residentId),
              cuid: serviceCommunity.cuid,
              endDate: boundaryDate,
            },
            'service_row_closed',
          );
          await createServiceRow({
            patientNumber: String(residentId),
            cuid: serviceCommunity.cuid,
            communityName: serviceCommunity.communityName,
            communityGroup: serviceCommunity.communityGroup,
            roomNumber: serviceCommunity.roomNumber,
            serviceType: incomingServiceType,
            startDate: boundaryDate,
            eventMessageId: event.EventMessageId,
            eventType: event.EventType,
            residentId,
            communityId,
            residentName: residentNameFromRecords(
              resident,
              basicInfo,
              event.NotificationData as Record<string, unknown> | undefined,
            ),
            source: 'update_event_classification_change',
          });
        } else if (!active) {
          await createServiceRow({
            patientNumber: String(residentId),
            cuid: serviceCommunity.cuid,
            communityName: serviceCommunity.communityName,
            communityGroup: serviceCommunity.communityGroup,
            roomNumber: serviceCommunity.roomNumber,
            serviceType: incomingServiceType,
            startDate: boundaryDate,
            eventMessageId: event.EventMessageId,
            eventType: event.EventType,
            residentId,
            communityId,
            residentName: residentNameFromRecords(
              resident,
              basicInfo,
              event.NotificationData as Record<string, unknown> | undefined,
            ),
            source: 'update_event_existing_closed_row',
          });
        } else if (!hasChanged) {
          if (existingService.id && existingService.record) {
            await writeResidentNameOnRows(
              [{ id: existingService.id, record: existingService.record }],
              residentNameFromRecords(
                resident,
                basicInfo,
                event.NotificationData as Record<string, unknown> | undefined,
              ),
            );
          }
          logger.info(
            {
              eventMessageId: event.EventMessageId,
              eventType: event.EventType,
              residentId,
              communityId,
              patientNumber: String(residentId),
              cuid: serviceCommunity.cuid,
              currentServiceType: currentServiceType ?? null,
              incomingServiceType,
              active,
            },
            'service_row_unchanged_no_write',
          );
        }
      }
    }
    }
  }

  logger.info(
    {
      eventMessageId: event.EventMessageId,
      residentId,
      communityId,
      caspioId: existing.id,
      eventType: event.EventType,
    },
    'update_event_applied_patch',
  );
}

/**
 * Handle leave start event
 */
async function handleLeaveStartEvent(
  event: AlisEvent,
  companyId: number,
  communityId: number,
): Promise<void> {
  const notificationData = event.NotificationData || {};
  const residentId = extractNumericValue(notificationData, ['ResidentId', 'residentId']);
  const leaveId = extractNumericValue(notificationData, ['LeaveId', 'leaveId']);

  if (!residentId) {
    await recordEventIssue({
      companyId,
      eventType: event.EventType,
      eventMessageId: event.EventMessageId,
      communityId,
      stage: 'webhook_payload',
      severity: 'warning',
      message: 'Leave start event skipped because ResidentId was missing',
      details: { leaveId: leaveId ?? null },
      retryable: false,
    });
    logger.warn(
      {
        eventMessageId: event.EventMessageId,
        eventType: event.EventType,
        communityId,
        leaveId,
      },
      'leave_event_missing_resident_id',
    );
    return;
  }

  const leaveStartDate = selectValidDateString({
    primary: (notificationData as Record<string, unknown>).StartDateTime,
    fallback: event.EventMessageDate,
    eventType: event.EventType,
    eventMessageId: event.EventMessageId,
    residentId,
    communityId,
    leaveId,
    fieldName: 'StartDateTime',
  });

  if (!leaveStartDate) {
    return;
  }

  const communityContext = await applyCommunityEnrichment(communityId, undefined);
  const existing = await findExistingPatient(String(residentId), communityContext.CUID);
  if (!existing.found || !existing.id) {
    await recordEventIssue({
      companyId,
      eventType: event.EventType,
      eventMessageId: event.EventMessageId,
      residentId,
      communityId,
      stage: 'caspio_patient_lookup',
      severity: 'warning',
      message: 'Leave start event skipped because resident was not found in Caspio',
      details: {
        leaveId: leaveId ?? null,
        requestedCuid: communityContext.CUID ?? null,
      },
      retryable: false,
    });
    logger.info(
      {
        eventMessageId: event.EventMessageId,
        eventType: event.EventType,
        residentId,
        communityId,
        leaveId,
      },
      'leave_event_resident_not_found_ignoring',
    );
    return;
  }

  const patch: Partial<CarePatientTableApiRecord> = {
    Off_Prem: true,
    Off_Prem_Date: leaveStartDate,
    On_Prem: false,
  };

  await updateRecordById(env.CASPIO_TABLE_NAME, existing.id, patch);

  const offPremEpisode = mapOffPremStartEpisode({
    patientNumber: String(residentId),
    cuid: communityContext.CUID,
    communityName: communityContext.CommunityName,
    leaveId,
    offPremStart: leaveStartDate,
  });
  await upsertOffPremEpisodeByEpisodeId(offPremEpisode);

  logger.info(
    {
      eventMessageId: event.EventMessageId,
      eventType: event.EventType,
      residentId,
      communityId,
      leaveId,
      caspioId: existing.id,
      patchKeys: Object.keys(patch),
    },
    'leave_start_event_applied_patch',
  );
}

/**
 * Handle leave end event
 */
async function handleLeaveEndEvent(
  event: AlisEvent,
  companyId: number,
  communityId: number,
): Promise<void> {
  const notificationData = event.NotificationData || {};
  const residentId = extractNumericValue(notificationData, ['ResidentId', 'residentId']);
  const leaveId = extractNumericValue(notificationData, ['LeaveId', 'leaveId']);

  if (!residentId) {
    await recordEventIssue({
      companyId,
      eventType: event.EventType,
      eventMessageId: event.EventMessageId,
      communityId,
      stage: 'webhook_payload',
      severity: 'warning',
      message: 'Leave end event skipped because ResidentId was missing',
      details: { leaveId: leaveId ?? null },
      retryable: false,
    });
    logger.warn(
      {
        eventMessageId: event.EventMessageId,
        eventType: event.EventType,
        communityId,
        leaveId,
      },
      'leave_event_missing_resident_id',
    );
    return;
  }

  const leaveEndDate = selectValidDateString({
    primary: (notificationData as Record<string, unknown>).EndDateTime,
    fallback: event.EventMessageDate,
    eventType: event.EventType,
    eventMessageId: event.EventMessageId,
    residentId,
    communityId,
    leaveId,
    fieldName: 'EndDateTime',
  });

  if (!leaveEndDate) {
    return;
  }

  const communityContext = await applyCommunityEnrichment(communityId, undefined);
  const existing = await findExistingPatient(String(residentId), communityContext.CUID);
  if (!existing.found || !existing.id) {
    await recordEventIssue({
      companyId,
      eventType: event.EventType,
      eventMessageId: event.EventMessageId,
      residentId,
      communityId,
      stage: 'caspio_patient_lookup',
      severity: 'warning',
      message: 'Leave end event skipped because resident was not found in Caspio',
      details: {
        leaveId: leaveId ?? null,
        requestedCuid: communityContext.CUID ?? null,
      },
      retryable: false,
    });
    logger.info(
      {
        eventMessageId: event.EventMessageId,
        eventType: event.EventType,
        residentId,
        communityId,
        leaveId,
      },
      'leave_event_resident_not_found_ignoring',
    );
    return;
  }

  const patch: Partial<CarePatientTableApiRecord> = {
    On_Prem: true,
    On_Prem_Date: leaveEndDate,
    Off_Prem: false,
  };

  await updateRecordById(env.CASPIO_TABLE_NAME, existing.id, patch);

  await closeOpenOffPremEpisode({
    patientNumber: String(residentId),
    cuid: communityContext.CUID,
    leaveId,
    offPremEnd: leaveEndDate,
    closeReason: 'leave_end',
  });

  logger.info(
    {
      eventMessageId: event.EventMessageId,
      eventType: event.EventType,
      residentId,
      communityId,
      leaveId,
      caspioId: existing.id,
      patchKeys: Object.keys(patch),
    },
    'leave_end_event_applied_patch',
  );
}

export type ServiceSnapshotResult =
  | 'unchanged'
  | 'service_changed'
  | 'room_changed'
  | 'created'
  | 'skipped_missing_room_start'
  | 'skipped_missing_cuid';

type SnapshotRoom = {
  roomNumber?: string;
  bed?: string;
  startDate?: string;
  isPrimary: boolean;
  isActive: boolean;
  endDate: unknown;
};

function assignmentIsOpen(endDate: unknown): boolean {
  if (!hasMeaningfulCaspioDate(endDate)) return true;
  if (typeof endDate === 'string' && isDefaultEndDateValue(endDate)) return true;
  return false;
}

function readSnapshotRooms(value: unknown): SnapshotRoom[] {
  if (!Array.isArray(value)) return [];
  const rooms: SnapshotRoom[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    rooms.push({
      roomNumber: normalizeRoomIdentifier(
        extractStringValue(record, ['RoomNumber', 'roomNumber', 'Room', 'room']),
      ),
      bed: extractStringValue(record, ['bedLetter', 'BedLetter', 'bed', 'Bed']),
      startDate: extractStringValue(record, [
        'StartDate',
        'startDate',
        'AssignmentDate',
        'assignmentDate',
        'assignmentDateUTC',
        'AssignmentDateUTC',
      ]),
      isPrimary:
        record.IsPrimary === true ||
        record.isPrimary === true ||
        record.IsPrimary === 'true' ||
        record.isPrimary === 'true',
      isActive: record.IsActiveAssignment === true || record.isActiveAssignment === true,
      endDate: record.EndDate ?? record.endDate ?? record.EndDateUTC ?? record.endDateUTC,
    });
  }
  return rooms;
}

function selectCurrentRoom(
  payload: AlisPayload,
): { roomNumber?: string; bed?: string; startDate?: string } | undefined {
  const assignments = readSnapshotRooms(payload.data.roomAssignments);
  const resident = payload.data.resident as Record<string, unknown>;
  const residentRooms = readSnapshotRooms(resident.Rooms ?? resident.rooms);
  const candidates = assignments.length > 0 ? assignments : residentRooms;
  const open = candidates.filter(
    (row) => assignmentIsOpen(row.endDate) && row.roomNumber && row.startDate,
  );
  const active = open.filter((row) => row.isActive);
  const pool = active.length > 0 ? active : open;
  const current = pool.find((row) => row.isPrimary) ?? pool[0];
  if (!current) return undefined;
  return { roomNumber: current.roomNumber, bed: current.bed, startDate: current.startDate };
}

function roomLookupCandidates(roomNumber: string, bed: string | undefined): string[] {
  const trimmedBed = bed?.trim();
  if (!trimmedBed) return [roomNumber];
  return [`${roomNumber} ${trimmedBed}`, `${roomNumber}${trimmedBed}`, roomNumber];
}

function serviceStartDay(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  const mdy = trimmed.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (mdy) {
    return `${mdy[1].padStart(2, '0')}/${mdy[2].padStart(2, '0')}/${mdy[3]}`;
  }
  const iso = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!iso) return undefined;
  return `${iso[2]}/${iso[3]}/${iso[1]}`;
}

function sameServiceRoom(
  rowRoom: string | undefined,
  roomNumber: string,
  bed: string | undefined,
): boolean {
  if (!rowRoom) return false;
  const compact = (value: string) => value.replace(/\s+/g, '').toLowerCase();
  return roomLookupCandidates(roomNumber, bed).some((candidate) => compact(candidate) === compact(rowRoom));
}

async function closeDuplicateOpenServiceRows(
  rows: Array<{ id: string; record: { ServiceType?: string; StartDate?: string } }>,
  serviceType: string,
  boundaryDate: string,
): Promise<void> {
  const wanted = normalizeServiceType(serviceType);
  const matches = rows.filter((row) => normalizeServiceType(row.record.ServiceType) === wanted);
  if (matches.length <= 1) return;
  const boundaryDay = serviceStartDay(boundaryDate);
  const ranked = [...matches].sort((left, right) => {
    const leftPreferred =
      boundaryDay !== undefined && serviceStartDay(left.record.StartDate) === boundaryDay ? 0 : 1;
    const rightPreferred =
      boundaryDay !== undefined && serviceStartDay(right.record.StartDate) === boundaryDay ? 0 : 1;
    if (leftPreferred !== rightPreferred) return leftPreferred - rightPreferred;
    return parseServiceDate(left.record.StartDate) - parseServiceDate(right.record.StartDate);
  });
  for (const extra of ranked.slice(1)) {
    await updateRecordById(env.CASPIO_SERVICE_TABLE_NAME, extra.id, { EndDate: boundaryDate });
    logger.info(
      {
        serviceRowId: extra.id,
        serviceType,
        startDate: extra.record.StartDate ?? null,
        endDate: boundaryDate,
        keptServiceRowId: ranked[0]?.id ?? null,
      },
      'duplicate_open_service_row_closed',
    );
  }
}

function classificationFromPayload(payload: AlisPayload): string | undefined {
  const resident = payload.data.resident as Record<string, unknown>;
  const basicInfo = payload.data.basicInfo as Record<string, unknown>;
  return (
    extractStringValue(resident, ['Classification', 'classification']) ??
    extractStringValue(basicInfo, ['Classification', 'classification'])
  );
}

function carriedServiceType(
  rows: Array<{ record: { ServiceType?: string } }>,
): string | undefined {
  for (const row of rows) {
    const serviceType = row.record.ServiceType;
    if (
      serviceType &&
      normalizeServiceType(serviceType) !== normalizeServiceType(ROOM_VACANCY_SERVICE_TYPE)
    ) {
      return serviceType;
    }
  }
  return undefined;
}

/**
 * Compare the resident's current ALIS room and classification with open Caspio service rows.
 * Write only when the service type or room changed. The new row's StartDate is the open
 * room assignment start date. A room change follows the same close / Vacant / open sequence
 * as a live `resident.room_changed` event.
 */
export async function reconcileResidentServiceSnapshot(params: {
  companyId: number;
  residentId: number;
  communityId: number;
  payload: AlisPayload;
}): Promise<ServiceSnapshotResult> {
  const patientNumber = String(params.residentId);
  const currentRoom = selectCurrentRoom(params.payload);
  const startDate = currentRoom?.startDate;
  const roomNumber = currentRoom?.roomNumber;
  if (!startDate || !roomNumber) {
    logger.info(
      {
        residentId: params.residentId,
        communityId: params.communityId,
        hasStartDate: Boolean(startDate),
        hasRoomNumber: Boolean(roomNumber),
      },
      'backfill_service_skipped_missing_room_start',
    );
    return 'skipped_missing_room_start';
  }

  const community = params.payload.data.community as Record<string, unknown> | null | undefined;
  const communityName = normalizeCommunityName(
    extractStringValue(community ?? undefined, ['CommunityName', 'communityName']),
  );
  const boundaryDate = normalizeScenarioDateTime(startDate, undefined, communityName);
  const lookupRooms = roomLookupCandidates(roomNumber, currentRoom?.bed);
  let enrichment = await getCommunityEnrichment(params.communityId, lookupRooms[0], communityName);
  let matchedRoomNumber = lookupRooms[0];
  if (!enrichment.CUID) {
    for (const candidate of lookupRooms.slice(1)) {
      enrichment = await getCommunityEnrichment(params.communityId, candidate, communityName);
      matchedRoomNumber = candidate;
      if (enrichment.CUID) break;
    }
  }
  if (!enrichment.CUID && communityName) {
    for (const candidate of lookupRooms) {
      enrichment = await getCommunityEnrichment(params.communityId, candidate, undefined);
      matchedRoomNumber = candidate;
      if (enrichment.CUID) break;
    }
  }
  const destinationCuid = enrichment.CUID;
  if (!destinationCuid) {
    logger.info(
      {
        residentId: params.residentId,
        communityId: params.communityId,
        roomNumber,
        bed: currentRoom?.bed ?? null,
        lookupRooms,
        communityName: communityName ?? null,
      },
      'backfill_service_skipped_missing_cuid',
    );
    return 'skipped_missing_cuid';
  }
  const serviceRoomNumber = matchedRoomNumber;
  const residentName = residentNameFromRecords(
    params.payload.data.resident as Record<string, unknown>,
    params.payload.data.basicInfo as Record<string, unknown>,
  );

  const classification = classificationFromPayload(params.payload);
  const openRows = (await listOpenServiceRowsForPatient({ patientNumber })).filter((row) =>
    isOpenServiceRow(row.record.EndDate),
  );
  const destinationRows = openRows.filter((row) => {
    const rowCuid = readServiceRowCuid(row.record);
    const rowRoom = readServiceRowRoom(row.record);
    return rowCuid === destinationCuid || sameServiceRoom(rowRoom, roomNumber, currentRoom?.bed);
  });
  const leftBehind: Array<{ cuid: string; roomNumber?: string }> = [];
  const seenLeftBehind = new Set<string>();
  for (const row of openRows) {
    if (destinationRows.includes(row)) continue;
    const rowCuid = readServiceRowCuid(row.record);
    const rowRoom = readServiceRowRoom(row.record);
    let cuid = rowCuid;
    if (!cuid && rowRoom) {
      cuid = await resolveCuidForCommunityRoom(params.communityId, rowRoom, communityName);
    }
    if (!cuid || cuid === destinationCuid || seenLeftBehind.has(cuid)) continue;
    seenLeftBehind.add(cuid);
    leftBehind.push({ cuid, roomNumber: rowRoom });
  }

  const incomingServiceType =
    classification ??
    carriedServiceType(destinationRows.length > 0 ? destinationRows : openRows) ??
    SERVICE_LINE_UNASSIGNED_CLASSIFICATION;
  const eventMessageId = `backfill-${params.residentId}`;
  const eventType = 'backfill.service';

  if (leftBehind.length > 0) {
    for (const oldRoom of leftBehind) {
      const oldEnrichment = oldRoom.roomNumber
        ? await getCommunityEnrichment(params.communityId, oldRoom.roomNumber, communityName)
        : undefined;
      await closeLatestServiceRow({
        companyId: params.companyId,
        patientNumber,
        cuid: oldRoom.cuid,
        endDate: boundaryDate,
        eventMessageId,
        eventType,
        residentId: params.residentId,
        communityId: params.communityId,
        source: 'backfill_room_transfer_close_old',
      });
      await ensureOpenRoomVacant({
        cuid: oldRoom.cuid,
        communityName: oldEnrichment?.CommunityName ?? communityName,
        communityGroup: oldEnrichment?.CommunityGroup ?? enrichment.CommunityGroup,
        roomNumber: oldRoom.roomNumber,
        startDate: boundaryDate,
        eventMessageId,
        eventType,
        residentId: params.residentId,
        communityId: params.communityId,
        source: 'backfill_room_transfer_old_room_vacant',
      });
    }

    const destinationAlreadyOpen = destinationRows.some(
      (row) => normalizeServiceType(row.record.ServiceType) === normalizeServiceType(incomingServiceType),
    );
    if (!destinationAlreadyOpen) {
      for (const row of destinationRows) {
        await updateRecordById(env.CASPIO_SERVICE_TABLE_NAME, row.id, { EndDate: boundaryDate });
      }
      await createServiceRow({
        patientNumber,
        cuid: destinationCuid,
        communityName: enrichment.CommunityName ?? communityName,
        communityGroup: enrichment.CommunityGroup,
        roomNumber: serviceRoomNumber,
        serviceType: incomingServiceType,
        startDate: boundaryDate,
        eventMessageId,
        eventType,
        residentId: params.residentId,
        communityId: params.communityId,
        residentName,
        source: 'backfill_room_transfer_new_room',
      });
    } else {
      await closeDuplicateOpenServiceRows(destinationRows, incomingServiceType, boundaryDate);
      await writeResidentNameOnRows(destinationRows, residentName);
    }
    await closeOpenVacantServiceRowForCuid({
      cuid: destinationCuid,
      endDate: boundaryDate,
      eventMessageId,
      eventType,
      residentId: params.residentId,
      communityId: params.communityId,
      source: 'backfill_room_transfer_destination_vacant',
    });
    return 'room_changed';
  }

  const matchingDestination = destinationRows.some(
    (row) => normalizeServiceType(row.record.ServiceType) === normalizeServiceType(incomingServiceType),
  );
  if (matchingDestination || (!classification && destinationRows.length > 0)) {
    if (matchingDestination) {
      await closeDuplicateOpenServiceRows(destinationRows, incomingServiceType, boundaryDate);
    }
    await writeResidentNameOnRows(destinationRows, residentName);
    return 'unchanged';
  }

  if (destinationRows.length > 0) {
    await closeLatestServiceRow({
      companyId: params.companyId,
      patientNumber,
      cuid: destinationCuid,
      endDate: boundaryDate,
      eventMessageId,
      eventType,
      residentId: params.residentId,
      communityId: params.communityId,
      source: 'backfill_service_change_close',
    });
    await createServiceRow({
      patientNumber,
      cuid: destinationCuid,
      communityName: enrichment.CommunityName ?? communityName,
      communityGroup: enrichment.CommunityGroup,
      roomNumber: serviceRoomNumber,
      serviceType: incomingServiceType,
      startDate: boundaryDate,
      eventMessageId,
      eventType,
      residentId: params.residentId,
      communityId: params.communityId,
      residentName,
      source: 'backfill_service_change_open',
    });
    return 'service_changed';
  }

  await createServiceRow({
    patientNumber,
    cuid: destinationCuid,
    communityName: enrichment.CommunityName ?? communityName,
    communityGroup: enrichment.CommunityGroup,
    roomNumber: serviceRoomNumber,
    serviceType: incomingServiceType,
    startDate: boundaryDate,
    eventMessageId,
    eventType,
    residentId: params.residentId,
    communityId: params.communityId,
    residentName,
    source: 'backfill_service_create',
  });
  await closeOpenVacantServiceRowForCuid({
    cuid: destinationCuid,
    endDate: boundaryDate,
    eventMessageId,
    eventType,
    residentId: params.residentId,
    communityId: params.communityId,
    source: 'backfill_service_create_close_vacant',
  });
  return 'created';
}

/**
 * Main event handler - routes events by EventType
 */
export async function handleAlisEvent(
  event: AlisEvent,
  companyId: number,
  companyKey: string,
): Promise<void> {
  const eventMessageId = event.EventMessageId;
  const eventType = event.EventType;

  logger.info(
    { eventMessageId, eventType, companyKey },
    'handle_alis_event_start',
  );

  try {
    const communityId = event.CommunityId;

    if (!communityId) {
      await recordEventIssue({
        companyId,
        eventType,
        eventMessageId,
        stage: 'webhook_payload',
        severity: 'warning',
        message: 'Event skipped before Caspio processing because CommunityId was missing',
        details: { companyKey },
        retryable: false,
      });
      logger.warn(
        { eventMessageId, eventType },
        'event_missing_community_id_skipping',
      );
      return;
    }

    // Route by event type
    switch (eventType) {
      case 'residents.move_in':
        {
          const residentId = await extractResidentIdOrRecordIssue(event, companyId, communityId);
          await handleMoveInEvent(event, companyId, companyKey, residentId, communityId);
        }
        break;

      case 'residents.leave_start':
        await handleLeaveStartEvent(event, companyId, communityId);
        break;

      case 'residents.leave_end':
        await handleLeaveEndEvent(event, companyId, communityId);
        break;

      case 'residents.move_out':
        {
          const residentId = await extractResidentIdOrRecordIssue(event, companyId, communityId);
          await handleMoveOutEvent(event, companyId, companyKey, residentId, communityId);
        }
        break;

      case 'resident.room_unassigned':
        {
          const residentId = await extractResidentIdOrRecordIssue(event, companyId, communityId);
          await handleRoomUnassignedEvent(event, companyId, residentId, communityId);
        }
        break;

      default:
        {
          const residentId = await extractResidentIdOrRecordIssue(event, companyId, communityId);
          // All other event types (basic_info_updated, created, contact.updated, etc.)
          await handleUpdateEvent(event, companyId, companyKey, residentId, communityId);
        }
        break;
    }

    logger.info(
      { eventMessageId, eventType },
      'handle_alis_event_completed',
    );
  } catch (error) {
    logger.error(
      {
        eventMessageId,
        eventType,
        error: error instanceof Error ? error.message : String(error),
        event: redactForLogs(event),
      },
      'handle_alis_event_failed',
    );
    throw error;
  }
}

