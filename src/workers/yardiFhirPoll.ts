import { Job, Worker } from 'bullmq';

import { env } from '../config/env.js';
import { logger } from '../config/logger.js';
import {
  getConfiguredYardiFhirPollTargets,
  parseYardiFhirPollTargets,
} from '../integrations/yardi/yardiFhirPollConfig.js';
import { createRedisSyncCursorStore } from '../integrations/yardi/yardiFhirPollCursor.js';
import { runYardiFhirSyncForTarget } from '../integrations/yardi/yardiFhirSync.js';
import type {
  YardiFhirPollTarget,
  YardiFhirSyncSummary,
} from '../integrations/yardi/yardiFhirTypes.js';

import { getRedisConnection } from './connection.js';
import { YARDI_FHIR_POLL_QUEUE, yardiFhirPollQueue } from './queue.js';
import type { YardiFhirPollJobData } from './types.js';

export function startYardiFhirPollWorker(): Worker<YardiFhirPollJobData> {
  const worker = new Worker<YardiFhirPollJobData>(
    YARDI_FHIR_POLL_QUEUE,
    async (job) => processJob(job),
    {
      connection: getRedisConnection(),
      concurrency: 1,
    },
  );

  worker.on('failed', (job, error) => {
    if (!job) return;
    logger.error(
      {
        jobId: job.id,
        error: error?.message,
      },
      'yardi_fhir_poll_job_failed',
    );
  });

  worker.on('completed', (job) => {
    logger.info({ jobId: job.id }, 'yardi_fhir_poll_job_completed');
  });

  return worker;
}

export async function registerYardiFhirPollSchedule(): Promise<void> {
  if (!env.YARDI_FHIR_POLL_ENABLED) {
    logger.info('yardi_fhir_poll_schedule_disabled');
    return;
  }

  const targets = getConfiguredYardiFhirPollTargets();
  if (targets.length === 0) {
    logger.warn('yardi_fhir_poll_enabled_without_targets');
    return;
  }

  await yardiFhirPollQueue.add(
    'yardi-fhir-poll-scheduled',
    {},
    {
      jobId: 'yardi-fhir-poll-repeat',
      repeat: {
        every: env.YARDI_FHIR_POLL_INTERVAL_MS,
      },
      removeOnComplete: true,
      removeOnFail: false,
    },
  );

  logger.info(
    {
      intervalMs: env.YARDI_FHIR_POLL_INTERVAL_MS,
      targetCount: targets.length,
    },
    'yardi_fhir_poll_schedule_registered',
  );
}

async function processJob(job: Job<YardiFhirPollJobData>): Promise<YardiFhirSyncSummary[]> {
  const cursorStore = createRedisSyncCursorStore();
  const targets = resolveTargets(job.data);

  logger.info(
    {
      jobId: job.id,
      targetCount: targets.length,
      skipCaspio: job.data.skipCaspio ?? false,
      skipService: job.data.skipService !== false,
    },
    'yardi_fhir_poll_job_started',
  );

  const summaries: YardiFhirSyncSummary[] = [];
  for (const target of targets) {
    try {
      summaries.push(
        await runYardiFhirSyncForTarget(target, {
          cursorStore,
          skipCaspio: job.data.skipCaspio,
          skipService: job.data.skipService,
        }),
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error(
        {
          jobId: job.id,
          companyKey: target.companyKey,
          communityId: target.communityId,
          organizationId: target.organizationId,
          error: message,
        },
        'yardi_fhir_poll_target_failed',
      );
      summaries.push(failedTargetSummary(target, message));
    }
  }
  return summaries;
}

function failedTargetSummary(target: YardiFhirPollTarget, message: string): YardiFhirSyncSummary {
  const now = new Date().toISOString();
  return {
    companyKey: target.companyKey,
    communityId: target.communityId,
    organizationId: target.organizationId,
    startedAt: now,
    completedAt: now,
    patientsDiscovered: 0,
    patientsProcessed: 0,
    patientsSucceeded: 0,
    patientsFailed: 0,
    errors: [{ patientId: '(community)', message }],
  };
}

function resolveTargets(data: YardiFhirPollJobData): YardiFhirPollTarget[] {
  if (data.companyKey && data.communityId && data.organizationId) {
    return [
      {
        companyKey: data.companyKey,
        communityId: data.communityId,
        organizationId: data.organizationId,
      },
    ];
  }

  return getConfiguredYardiFhirPollTargets();
}

export { parseYardiFhirPollTargets };
