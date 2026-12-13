const runYardiFhirSyncForTargetMock = jest.fn();
const getConfiguredYardiFhirPollTargetsMock = jest.fn();
let mockWorkerProcessor:
  | ((job: { id?: string; data: Record<string, unknown> }) => Promise<unknown>)
  | undefined;

jest.mock('bullmq', () => ({
  Worker: jest.fn().mockImplementation((_queueName, processor) => {
    mockWorkerProcessor = processor;
    return { on: jest.fn() };
  }),
}));

jest.mock('../../src/config/env.js', () => ({
  env: {
    YARDI_FHIR_POLL_ENABLED: false,
    YARDI_FHIR_POLL_INTERVAL_MS: 14_400_000,
  },
}));

jest.mock('../../src/config/logger.js', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

jest.mock('../../src/workers/connection.js', () => ({
  getRedisConnection: jest.fn(() => ({})),
}));

jest.mock('../../src/workers/queue.js', () => ({
  YARDI_FHIR_POLL_QUEUE: 'yardi-fhir-poll',
  yardiFhirPollQueue: {
    add: jest.fn(),
  },
}));

jest.mock('../../src/integrations/yardi/yardiFhirPollConfig.js', () => ({
  getConfiguredYardiFhirPollTargets: getConfiguredYardiFhirPollTargetsMock,
  parseYardiFhirPollTargets: jest.fn(),
}));

jest.mock('../../src/integrations/yardi/yardiFhirPollCursor.js', () => ({
  createRedisSyncCursorStore: jest.fn(() => ({
    get: jest.fn(),
    set: jest.fn(),
  })),
}));

jest.mock('../../src/integrations/yardi/yardiFhirSync.js', () => ({
  runYardiFhirSyncForTarget: runYardiFhirSyncForTargetMock,
}));

import { startYardiFhirPollWorker } from '../../src/workers/yardiFhirPoll.js';

describe('yardi FHIR poll worker', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockWorkerProcessor = undefined;
  });

  it('continues with the next organization when one community times out', async () => {
    getConfiguredYardiFhirPollTargetsMock.mockReturnValue([
      { companyKey: '3rivers', communityId: 501, organizationId: '237-1' },
      { companyKey: '3rivers', communityId: 502, organizationId: '240-1' },
    ]);
    runYardiFhirSyncForTargetMock
      .mockRejectedValueOnce(new Error('timeout of 60000ms exceeded'))
      .mockResolvedValueOnce({
        companyKey: '3rivers',
        communityId: 502,
        organizationId: '240-1',
        patientsDiscovered: 12,
        patientsProcessed: 12,
        patientsSucceeded: 12,
        patientsFailed: 0,
        errors: [],
      });

    startYardiFhirPollWorker();
    expect(mockWorkerProcessor).toBeDefined();

    const summaries = (await mockWorkerProcessor?.({ id: 'job-1', data: {} })) as Array<{
      organizationId: string;
      patientsSucceeded: number;
      errors: Array<{ message: string }>;
    }>;

    expect(runYardiFhirSyncForTargetMock).toHaveBeenCalledTimes(2);
    expect(summaries[0]).toMatchObject({
      organizationId: '237-1',
      errors: [{ message: 'timeout of 60000ms exceeded' }],
    });
    expect(summaries[1]).toMatchObject({
      organizationId: '240-1',
      patientsSucceeded: 12,
    });
  });
});
