import { Router } from 'express';
import swaggerUi from 'swagger-ui-express';

import { openApiDocument } from '../docs/openapi.js';
import {
  verifyAlisConnectivity,
  createAlisClient,
  fetchAllResidentData,
  resolveAlisCredentials,
  AlisApiError,
} from '../integrations/alisClient.js';
import { prisma } from '../db/prisma.js';
import { getRedisConnection } from '../workers/connection.js';
import {
  RESIDENT_BACKFILL_QUEUE,
  residentBackfillQueue,
  YARDI_FHIR_POLL_QUEUE,
  yardiFhirPollQueue,
} from '../workers/queue.js';
import { parseYardiFhirPollTargets } from '../integrations/yardi/yardiFhirPollConfig.js';
import { getConfiguredYardiHl7PollTargets } from '../integrations/yardi/yardiHl7PollConfig.js';
import { YardiFhirClient } from '../integrations/yardi/yardiFhirClient.js';
import { logger } from '../config/logger.js';
import { alisWebhookHandler, handleWebhookBySource } from '../webhook/handler.js';
import { env } from '../config/env.js';
import { pushToCaspio } from '../integrations/caspio/pushToCaspio.js';
import { upsertAlisCredential } from '../admin/credentials.js';
import {
  executeYardiFhirGetRequest,
  getYardiFhirTestConfig,
  parseYardiCarePlanCheckInput,
  parseYardiFhirTestSyncInput,
  runYardiCarePlanCheck,
  runYardiFhirTestSync,
  testYardiFhirAuthentication,
} from '../admin/yardiFhirTest.js';
import {
  getYardiHl7TestConfig,
  runYardiHl7Test,
  YardiHl7TestValidationError,
} from '../admin/yardiHl7Test.js';
import {
  listUnmatchedCuids,
  resolveUnmatchedCuid,
  UnmatchedCuidQueryError,
} from '../domains/unmatchedCuid.js';

import type { AlisPayload } from '../integrations/alis/types.js';

import { authWebhook } from './middleware/authWebhook.js';
import { authAdmin } from './middleware/authAdmin.js';

export const router = Router();

router.get('/health', (_req, res) => {
  res.json({ status: 'ok' });
});

// Redirect to webhook monitor
router.get('/monitor', (_req, res) => {
  res.redirect('/public/webhook-monitor.html');
});

// Admin page: Resident backfill
router.get('/admin/backfill-residents', authAdmin, (_req, res) => {
  res.redirect('/public/resident-backfill.html');
});

// Admin page: Event issue troubleshooting
router.get('/admin/event-issues-page', authAdmin, (_req, res) => {
  res.redirect('/public/event-issues.html');
});

// Admin page: Yardi FHIR API tester
router.get('/admin/yardi-fhir-test', authAdmin, (_req, res) => {
  res.redirect('/public/yardi-fhir-test.html');
});

// Admin page: Yardi HL7 workflow tester
router.get('/admin/yardi-hl7-test', authAdmin, (_req, res) => {
  res.redirect('/public/yardi-hl7-test.html');
});

// Admin page: Event processing issues
router.get('/admin/event-issues-dashboard', authAdmin, (_req, res) => {
  res.redirect('/public/event-issues.html');
});

// Admin page: Unmatched room CUIDs
router.get('/admin/unmatched-cuids', authAdmin, (_req, res) => {
  res.redirect('/public/unmatched-cuids.html');
});

router.get('/admin/unmatched-cuids/rows', authAdmin, async (req, res) => {
  try {
    const status = typeof req.query.status === 'string' ? req.query.status : undefined;
    const communityRaw = req.query.communityId;
    let communityId: number | undefined;
    if (typeof communityRaw === 'string' && communityRaw.trim() !== '') {
      communityId = Number(communityRaw);
      if (!Number.isInteger(communityId)) {
        res.status(400).json({ success: false, error: 'communityId must be an integer' });
        return;
      }
    }
    const rows = await listUnmatchedCuids({
      status: (status as 'open' | 'resolved' | 'all' | undefined) ?? 'open',
      communityId,
    });
    res.json({ success: true, rows });
  } catch (error) {
    if (error instanceof UnmatchedCuidQueryError) {
      res.status(400).json({ success: false, error: error.message });
      return;
    }
    res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
    });
  }
});

router.post('/admin/unmatched-cuids/:id/resolve', authAdmin, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) {
    res.status(400).json({ success: false, error: 'id must be an integer' });
    return;
  }
  try {
    const row = await resolveUnmatchedCuid(id);
    if (!row) {
      res.status(404).json({ success: false, error: 'Unmatched CUID row not found' });
      return;
    }
    res.json({ success: true, row });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
    });
  }
});

router.get('/health/deps', async (_req, res) => {
  const result = await healthCheck();
  const statusCode = result.status === 'ok' ? 200 : 503;
  res.status(statusCode).json(result);
});

router.post('/webhook/alis', authWebhook, async (req, res, next) => {
  try {
    await alisWebhookHandler(req, res);
  } catch (error) {
    next(error);
  }
});

router.post('/webhook/yardi/fhir', authWebhook, async (req, res, next) => {
  try {
    await handleWebhookBySource('yardi-fhir', req, res);
  } catch (error) {
    next(error);
  }
});

// Temporary secure endpoint to test ALIS Communities API
// Protected with BasicAuth but NOT IP allowlist (unlike webhook endpoint)
router.get('/admin/test-communities', authAdmin, async (_req, res) => {
  try {
    logger.info('admin_test_communities_called');

    const credentials = {
      username: env.ALIS_TEST_USERNAME,
      password: env.ALIS_TEST_PASSWORD,
    };

    const client = createAlisClient(credentials);
    const communities = await client.getCommunities();

    logger.info(
      {
        count: communities.length,
        communities: communities.map((c) => ({
          id: c.CommunityId ?? c.communityId,
          name: c.CommunityName ?? c.communityName,
          companyKey: c.CompanyKey ?? c.companyKey,
        })),
      },
      'test_communities_success',
    );

    res.json({
      success: true,
      count: communities.length,
      timestamp: new Date().toISOString(),
      apiEndpoint: `${env.ALIS_API_BASE}/v1/integration/communities`,
      communities: communities.map((c) => ({
        id: c.CommunityId ?? c.communityId,
        name: c.CommunityName ?? c.communityName,
        companyKey: c.CompanyKey ?? c.companyKey,
        address: c.Address ?? c.address,
        city: c.City ?? c.city,
        state: c.State ?? c.state,
        zipCode: c.ZipCode ?? c.zipCode,
        phone: c.Phone ?? c.phone,
      })),
    });
  } catch (error) {
    logger.error({ error }, 'test_communities_failed');

    res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
      timestamp: new Date().toISOString(),
      apiEndpoint: `${env.ALIS_API_BASE}/v1/integration/communities`,
    });
  }
});

// Admin endpoint to upsert ALIS credentials by company
router.post('/admin/alis-credentials', authAdmin, async (req, res) => {
  try {
    const { companyKey, username, password } = req.body ?? {};

    if (
      typeof companyKey !== 'string' ||
      typeof username !== 'string' ||
      typeof password !== 'string' ||
      !companyKey.trim() ||
      !username.trim() ||
      !password.trim()
    ) {
      return res.status(400).json({
        success: false,
        error: 'companyKey, username, and password are required',
        timestamp: new Date().toISOString(),
      });
    }

    const result = await upsertAlisCredential({
      companyKey: companyKey.trim(),
      username: username.trim(),
      password,
    });

    logger.info(
      { companyKey: companyKey.trim(), companyId: result.companyId },
      'admin_alis_credentials_upserted',
    );

    return res.json({
      success: true,
      companyId: result.companyId,
      username: result.username,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    logger.error({ error }, 'admin_alis_credentials_upsert_failed');
    return res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
      timestamp: new Date().toISOString(),
    });
  }
});

// Test endpoint: Get resident details from ALIS
router.get('/admin/test-resident/:residentId', authAdmin, async (req, res) => {
  try {
    const residentId = Number(req.params.residentId);

    if (!residentId || isNaN(residentId)) {
      return res.status(400).json({
        success: false,
        error: 'Invalid residentId parameter',
        timestamp: new Date().toISOString(),
      });
    }

    logger.info({ residentId }, 'admin_test_resident_called');

    const credentials = {
      username: env.ALIS_TEST_USERNAME,
      password: env.ALIS_TEST_PASSWORD,
    };

    const client = createAlisClient(credentials);
    const [detail, basicInfo] = await Promise.all([
      client.getResident(residentId),
      client.getResidentBasicInfo(residentId),
    ]);

    logger.info({ residentId }, 'test_resident_success');

    res.json({
      success: true,
      residentId,
      timestamp: new Date().toISOString(),
      apiEndpoint: `${env.ALIS_API_BASE}/v1/integration/residents/${residentId}`,
      data: {
        detail,
        basicInfo,
      },
    });
  } catch (error) {
    logger.error({ error, residentId: req.params.residentId }, 'test_resident_failed');

    const residentId = req.params.residentId;
    res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
      timestamp: new Date().toISOString(),
      apiEndpoint: `${env.ALIS_API_BASE}/v1/integration/residents/${residentId}`,
    });
  }
});

// Test endpoint: Get resident leaves from ALIS
router.get('/admin/test-leaves/:residentId', authAdmin, async (req, res) => {
  try {
    const residentId = Number(req.params.residentId);

    if (!residentId || isNaN(residentId)) {
      return res.status(400).json({
        success: false,
        error: 'Invalid residentId parameter',
        timestamp: new Date().toISOString(),
      });
    }

    logger.info({ residentId }, 'admin_test_leaves_called');

    const credentials = {
      username: env.ALIS_TEST_USERNAME,
      password: env.ALIS_TEST_PASSWORD,
    };

    const client = createAlisClient(credentials);
    const leaves = await client.getResidentLeaves(residentId);

    logger.info({ residentId, count: leaves.length }, 'test_leaves_success');

    res.json({
      success: true,
      residentId,
      count: leaves.length,
      timestamp: new Date().toISOString(),
      apiEndpoint: `${env.ALIS_API_BASE}/v1/integration/residents/${residentId}/leaves`,
      leaves,
    });
  } catch (error) {
    logger.error({ error, residentId: req.params.residentId }, 'test_leaves_failed');

    const residentId = req.params.residentId;
    res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
      timestamp: new Date().toISOString(),
      apiEndpoint: `${env.ALIS_API_BASE}/v1/integration/residents/${residentId}/leaves`,
    });
  }
});

// Test endpoint: List residents from ALIS with pagination
router.get('/admin/list-residents', authAdmin, async (req, res) => {
  try {
    const companyKey = req.query.companyKey as string | undefined;
    const communityId = req.query.communityId
      ? Number(req.query.communityId)
      : undefined;
    const page = req.query.page ? Number(req.query.page) : undefined;
    const pageSize = req.query.pageSize ? Number(req.query.pageSize) : undefined;
    const status = req.query.status as string | undefined;

    logger.info(
      { companyKey, communityId, page, pageSize, status },
      'admin_list_residents_called',
    );

    let credentials = {
      username: env.ALIS_TEST_USERNAME,
      password: env.ALIS_TEST_PASSWORD,
    };

    if (companyKey) {
      const company = await prisma.company.findUnique({
        where: { companyKey },
      });

      if (company) {
        credentials = await resolveAlisCredentials(company.id, companyKey);
      }
    }

    const client = createAlisClient(credentials);
    const result = await client.listResidents({
      companyKey: undefined,
      communityId,
      page,
      pageSize,
      status,
    });

    logger.info(
      {
        companyKey,
        communityId,
        page,
        count: result.residents.length,
        hasMore: result.hasMore,
      },
      'list_residents_success',
    );

    res.json({
      success: true,
      count: result.residents.length,
      hasMore: result.hasMore,
      timestamp: new Date().toISOString(),
      apiEndpoint: `${env.ALIS_API_BASE}/v1/integration/residents`,
      filters: {
        companyKey,
        communityId,
        page,
        pageSize,
        status,
      },
      residents: result.residents.map((r) => ({
        residentId: r.ResidentId ?? r.residentId,
        firstName: r.FirstName ?? r.firstName,
        lastName: r.LastName ?? r.lastName,
        status: r.Status ?? r.status,
        classification: r.Classification ?? r.classification,
        productType: r.ProductType ?? r.productType,
        dateOfBirth: r.DateOfBirth ?? r.dateOfBirth,
        rooms: r.Rooms ?? r.rooms,
      })),
    });
  } catch (error) {
    logger.error({ error }, 'list_residents_failed');

    const status =
      error instanceof AlisApiError && error.status && error.status >= 400 && error.status < 500
        ? error.status
        : 500;

    res.status(status).json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
      timestamp: new Date().toISOString(),
      apiEndpoint: `${env.ALIS_API_BASE}/v1/integration/residents`,
    });
  }
});

// Debug endpoint: Inspect raw ALIS residents response
router.get('/admin/debug-residents', authAdmin, async (req, res) => {
  try {
    const companyKey = req.query.companyKey as string | undefined;
    const communityId = req.query.communityId
      ? Number(req.query.communityId)
      : undefined;
    const page = req.query.page ? Number(req.query.page) : undefined;
    const pageSize = req.query.pageSize ? Number(req.query.pageSize) : undefined;
    const status = req.query.status as string | undefined;
    const useTestCreds = req.query.useTestCreds === 'true';

    let credentials = {
      username: env.ALIS_TEST_USERNAME,
      password: env.ALIS_TEST_PASSWORD,
    };
    let credentialSource: 'test' | 'company' = 'test';

    if (!useTestCreds && companyKey) {
      const company = await prisma.company.findUnique({
        where: { companyKey },
      });

      if (company) {
        credentials = await resolveAlisCredentials(company.id, companyKey);
        credentialSource = 'company';
      }
    }

    const client = createAlisClient(credentials);
    const result = await client.listResidents({
      companyKey: undefined,
      communityId,
      page,
      pageSize,
      status,
    });

    return res.json({
      success: true,
      timestamp: new Date().toISOString(),
      apiEndpoint: `${env.ALIS_API_BASE}/v1/integration/residents`,
      credentials: {
        source: credentialSource,
        username: credentials.username,
      },
      filters: {
        companyKey,
        communityId,
        page,
        pageSize,
        status,
        useTestCreds,
      },
      count: result.residents.length,
      hasMore: result.hasMore,
      residents: result.residents,
      raw: result.raw,
    });
  } catch (error) {
    logger.error({ error }, 'debug_residents_failed');

    const status =
      error instanceof AlisApiError && error.status && error.status >= 400 && error.status < 500
        ? error.status
        : 500;

    return res.status(status).json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
      timestamp: new Date().toISOString(),
    });
  }
});

// Admin endpoint: Queue resident backfill for a community
router.post('/admin/backfill-residents/run', authAdmin, async (req, res) => {
  try {
    const { companyKey } = req.body ?? {};
    const communityIdInput = req.body?.communityId;
    const communityId =
      typeof communityIdInput === 'string' ? Number(communityIdInput) : communityIdInput;

    if (
      typeof companyKey !== 'string' ||
      !companyKey.trim() ||
      typeof communityId !== 'number' ||
      !Number.isFinite(communityId)
    ) {
      return res.status(400).json({
        success: false,
        error: 'companyKey (string) and communityId (number) are required',
        timestamp: new Date().toISOString(),
      });
    }

    const normalizedCompanyKey = companyKey.trim();
    const normalizedCommunityId = Number(communityId);

    const company = await prisma.company.findUnique({
      where: { companyKey: normalizedCompanyKey },
      include: { alisCredential: true },
    });

    if (!company) {
      return res.status(404).json({
        success: false,
        error: `Company not found for key '${normalizedCompanyKey}'.`,
        timestamp: new Date().toISOString(),
      });
    }

    if (!company.alisCredential) {
      return res.status(400).json({
        success: false,
        error: `No ALIS credentials found for '${normalizedCompanyKey}'. Use /admin/alis-credentials first.`,
        timestamp: new Date().toISOString(),
      });
    }

    const credentials = await resolveAlisCredentials(company.id, normalizedCompanyKey);
    const client = createAlisClient(credentials);

    await client.listResidents({
      companyKey: undefined,
      communityId: normalizedCommunityId,
      status: 'CurrentResident',
      page: 1,
      pageSize: 1,
    });

    const jobId = `backfill-${normalizedCompanyKey}-${normalizedCommunityId}-${Date.now()}`;
    const job = await residentBackfillQueue.add(
      'resident-backfill',
      {
        companyKey: normalizedCompanyKey,
        communityId: normalizedCommunityId,
        status: 'CurrentResident',
      },
      {
        jobId,
      },
    );

    logger.info(
      {
        jobId: job.id,
        companyKey: normalizedCompanyKey,
        communityId: normalizedCommunityId,
      },
      'admin_backfill_residents_queued',
    );

    return res.json({
      success: true,
      jobId: job.id,
      queue: RESIDENT_BACKFILL_QUEUE,
      status: 'CurrentResident',
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    logger.error({ error }, 'admin_backfill_residents_failed');

    const status =
      error instanceof AlisApiError && error.status && error.status >= 400 && error.status < 500
        ? error.status
        : 500;

    return res.status(status).json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
      timestamp: new Date().toISOString(),
    });
  }
});

// Admin endpoint: Check backfill job status
router.get('/admin/backfill-residents/jobs/:jobId', authAdmin, async (req, res) => {
  try {
    const { jobId } = req.params;
    const job = await residentBackfillQueue.getJob(jobId);

    if (!job) {
      return res.status(404).json({
        success: false,
        error: 'Job not found',
        jobId,
        timestamp: new Date().toISOString(),
      });
    }

    const state = await job.getState();

    return res.json({
      success: true,
      jobId: job.id,
      state,
      progress: job.progress ?? null,
      returnValue: job.returnvalue ?? null,
      failedReason: job.failedReason ?? null,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    logger.error({ error }, 'admin_backfill_residents_status_failed');

    return res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
      timestamp: new Date().toISOString(),
    });
  }
});

router.post('/admin/yardi-fhir-sync/run', authAdmin, async (req, res) => {
  try {
    const companyKey = typeof req.body?.companyKey === 'string' ? req.body.companyKey.trim() : undefined;
    const communityIdRaw = req.body?.communityId;
    const organizationId =
      typeof req.body?.organizationId === 'string' ? req.body.organizationId.trim() : undefined;
    const skipCaspio = req.body?.skipCaspio === true;
    const skipService =
      req.body?.skipService === true ? true : req.body?.skipService === false ? false : undefined;
    const communityId =
      typeof communityIdRaw === 'number'
        ? communityIdRaw
        : typeof communityIdRaw === 'string'
          ? Number(communityIdRaw)
          : undefined;

    YardiFhirClient.assertConfigured();

    if (companyKey || communityId !== undefined || organizationId) {
      if (!companyKey || !organizationId || communityId === undefined || !Number.isFinite(communityId)) {
        return res.status(400).json({
          success: false,
          error: 'companyKey, communityId, and organizationId are required for targeted sync',
          timestamp: new Date().toISOString(),
        });
      }

      const company = await prisma.company.findUnique({ where: { companyKey } });
      if (!company) {
        return res.status(404).json({
          success: false,
          error: `Company not found for key '${companyKey}'`,
          timestamp: new Date().toISOString(),
        });
      }
    }

    const jobId = companyKey
      ? `yardi-fhir-sync-${companyKey}-${communityId}-${Date.now()}`
      : `yardi-fhir-sync-all-${Date.now()}`;

    const job = await yardiFhirPollQueue.add(
      'yardi-fhir-poll-manual',
      {
        companyKey,
        communityId,
        organizationId,
        skipCaspio,
        skipService,
      },
      {
        jobId,
        removeOnComplete: { age: 3600, count: 20 },
        removeOnFail: false,
      },
    );

    return res.status(202).json({
      success: true,
      jobId: job.id,
      queue: YARDI_FHIR_POLL_QUEUE,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    logger.error({ error }, 'admin_yardi_fhir_sync_failed');
    return res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
      timestamp: new Date().toISOString(),
    });
  }
});

router.get('/admin/yardi-hl7-poll/config', authAdmin, (_req, res) => {
  try {
    const targets = getConfiguredYardiHl7PollTargets();
    return res.json({
      success: true,
      pollEnabled: env.YARDI_HL7_POLL_ENABLED,
      pollIntervalMs: env.YARDI_HL7_POLL_INTERVAL_MS,
      hasTargetsEnv: Boolean(env.YARDI_HL7_POLL_TARGETS?.trim()),
      targetsEnvLength: env.YARDI_HL7_POLL_TARGETS?.length ?? 0,
      targets,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    return res.status(400).json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
      timestamp: new Date().toISOString(),
    });
  }
});

router.get('/admin/yardi-fhir-sync/config', authAdmin, (_req, res) => {
  try {
    const targets = parseYardiFhirPollTargets(env.YARDI_FHIR_POLL_TARGETS);
    return res.json({
      success: true,
      pollEnabled: env.YARDI_FHIR_POLL_ENABLED,
      pollIntervalMs: env.YARDI_FHIR_POLL_INTERVAL_MS,
      targets,
      configured: Boolean(env.YARDI_FHIR_TOKEN_URL && env.YARDI_FHIR_API_BASE_URL),
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    return res.status(400).json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
      timestamp: new Date().toISOString(),
    });
  }
});

router.get('/admin/yardi-fhir-sync/jobs/:jobId', authAdmin, async (req, res) => {
  try {
    const { jobId } = req.params;
    const job = await yardiFhirPollQueue.getJob(jobId);

    if (!job) {
      return res.status(404).json({
        success: false,
        error: 'Job not found',
        jobId,
        timestamp: new Date().toISOString(),
      });
    }

    const state = await job.getState();

    return res.json({
      success: true,
      jobId: job.id,
      state,
      progress: job.progress ?? null,
      returnValue: job.returnvalue ?? null,
      failedReason: job.failedReason ?? null,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    logger.error({ error }, 'admin_yardi_fhir_sync_status_failed');
    return res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
      timestamp: new Date().toISOString(),
    });
  }
});

router.get('/admin/yardi-fhir-test/config', authAdmin, (_req, res) => {
  return res.json({
    success: true,
    config: getYardiFhirTestConfig(),
    timestamp: new Date().toISOString(),
  });
});

router.get('/admin/yardi-hl7-test/config', authAdmin, (_req, res) => {
  try {
    return res.json({
      success: true,
      config: getYardiHl7TestConfig(),
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    return res.status(400).json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
      timestamp: new Date().toISOString(),
    });
  }
});

router.post('/admin/yardi-hl7-test/run', authAdmin, async (req, res) => {
  try {
    logger.info({ source: req.body?.source, mode: req.body?.mode }, 'admin_yardi_hl7_test_run_called');
    const result = await runYardiHl7Test(req.body ?? {});
    return res.json({
      ...result,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    if (error instanceof YardiHl7TestValidationError) {
      return res.status(400).json({
        success: false,
        error: error.message,
        timestamp: new Date().toISOString(),
      });
    }
    logger.error({ error }, 'admin_yardi_hl7_test_run_failed');
    return res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
      timestamp: new Date().toISOString(),
    });
  }
});

router.post('/admin/yardi-fhir-test/auth', authAdmin, async (_req, res) => {
  try {
    logger.info('admin_yardi_fhir_test_auth_called');
    const result = await testYardiFhirAuthentication();
    return res.json({
      ...result,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    logger.error({ error }, 'admin_yardi_fhir_test_auth_failed');
    return res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
      timestamp: new Date().toISOString(),
    });
  }
});

router.post('/admin/yardi-fhir-test/request', authAdmin, async (req, res) => {
  try {
    const path = typeof req.body?.path === 'string' ? req.body.path : '';
    const params =
      req.body?.params && typeof req.body.params === 'object' ? req.body.params : undefined;

    if (!path.trim()) {
      return res.status(400).json({
        success: false,
        error: 'path is required',
        timestamp: new Date().toISOString(),
      });
    }

    logger.info({ path, params }, 'admin_yardi_fhir_test_request_called');
    const result = await executeYardiFhirGetRequest(path, params);

    return res.status(result.success ? 200 : result.status).json({
      success: result.success,
      result,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    logger.error({ error }, 'admin_yardi_fhir_test_request_failed');
    return res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
      timestamp: new Date().toISOString(),
    });
  }
});

router.post('/admin/yardi-fhir-test/care-plan', authAdmin, async (req, res) => {
  try {
    const input = parseYardiCarePlanCheckInput(req.body);
    logger.info(
      {
        companyKey: input.companyKey,
        communityId: input.communityId,
        organizationId: input.organizationId,
        patientId: input.patientId ?? null,
      },
      'admin_yardi_care_plan_check_called',
    );

    const summary = await runYardiCarePlanCheck(input);
    return res.json({
      success: summary.patientsFailed === 0,
      summary,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    const status = message.includes('Company not found') ? 404 : message.includes('required') ? 400 : 500;
    logger.error({ error: message }, 'admin_yardi_care_plan_check_failed');
    return res.status(status).json({
      success: false,
      error: message,
      timestamp: new Date().toISOString(),
    });
  }
});

router.post('/admin/yardi-fhir-test/sync', authAdmin, async (req, res) => {
  try {
    const input = parseYardiFhirTestSyncInput(req.body);
    logger.info(
      {
        companyKey: input.companyKey,
        communityId: input.communityId,
        organizationId: input.organizationId,
        skipCaspio: input.skipCaspio,
        skipService: input.skipService,
      },
      'admin_yardi_fhir_test_sync_called',
    );

    const summary = await runYardiFhirTestSync(input);

    return res.json({
      success: summary.patientsFailed === 0,
      summary,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    const status = message.includes('Company not found') ? 404 : message.includes('required') ? 400 : 500;
    logger.error({ error: message }, 'admin_yardi_fhir_test_sync_failed');
    return res.status(status).json({
      success: false,
      error: message,
      timestamp: new Date().toISOString(),
    });
  }
});

// Test endpoint: Get full resident data with all related information
router.get('/admin/residents/:residentId/full-data', authAdmin, async (req, res) => {
  try {
    const residentId = Number(req.params.residentId);

    if (!residentId || isNaN(residentId)) {
      return res.status(400).json({
        success: false,
        error: 'Invalid residentId parameter',
        timestamp: new Date().toISOString(),
      });
    }

    logger.info({ residentId }, 'admin_full_resident_data_called');

    const credentials = {
      username: env.ALIS_TEST_USERNAME,
      password: env.ALIS_TEST_PASSWORD,
    };

    // fetchAllResidentData will automatically extract communityId from resident data if not provided
    const allData = await fetchAllResidentData(credentials, residentId, undefined);

    logger.info(
      {
        residentId,
        insuranceCount: allData.insurance.length,
        roomAssignmentsCount: allData.roomAssignments.length,
        diagnosesAndAllergiesCount: allData.diagnosesAndAllergies.length,
        contactsCount: allData.contacts.length,
        hasCommunity: !!allData.community,
        hasErrors: !!allData.errors && Object.keys(allData.errors).length > 0,
      },
      'full_resident_data_success',
    );

    res.json({
      success: true,
      residentId,
      timestamp: new Date().toISOString(),
      apiBase: env.ALIS_API_BASE,
      data: {
        resident: allData.resident,
        basicInfo: allData.basicInfo,
        insurance: allData.insurance,
        roomAssignments: allData.roomAssignments,
        diagnosesAndAllergies: allData.diagnosesAndAllergies,
        contacts: allData.contacts,
        community: allData.community,
      },
      counts: {
        insurance: allData.insurance.length,
        roomAssignments: allData.roomAssignments.length,
        diagnosesAndAllergies: allData.diagnosesAndAllergies.length,
        contacts: allData.contacts.length,
      },
      ...(allData.errors && Object.keys(allData.errors).length > 0
        ? { errors: allData.errors }
        : {}),
    });
  } catch (error) {
    logger.error(
      { error, residentId: req.params.residentId },
      'full_resident_data_failed',
    );

    const residentId = req.params.residentId;
    res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
      timestamp: new Date().toISOString(),
      apiBase: env.ALIS_API_BASE,
      residentId,
    });
  }
});

// Push resident data to Caspio
router.post('/admin/residents/:residentId/push-to-caspio', authAdmin, async (req, res) => {
  try {
    const residentId = Number(req.params.residentId);

    if (!residentId || isNaN(residentId)) {
      return res.status(400).json({
        success: false,
        error: 'Invalid residentId parameter',
        timestamp: new Date().toISOString(),
      });
    }

    logger.info({ residentId }, 'admin_push_to_caspio_called');

    const credentials = {
      username: env.ALIS_TEST_USERNAME,
      password: env.ALIS_TEST_PASSWORD,
    };

    // Fetch all resident data
    const allData = await fetchAllResidentData(credentials, residentId, undefined);

    // Construct AlisPayload for Caspio push
    const alisPayload: AlisPayload = {
      success: true,
      residentId,
      timestamp: new Date().toISOString(),
      apiBase: env.ALIS_API_BASE,
      data: {
        resident: allData.resident,
        basicInfo: allData.basicInfo,
        insurance: allData.insurance,
        roomAssignments: allData.roomAssignments,
        diagnosesAndAllergies: allData.diagnosesAndAllergies,
        diagnosesAndAllergiesFull: allData.diagnosesAndAllergiesFull,
        contacts: allData.contacts,
        community: allData.community,
      },
      counts: {
        insurance: allData.insurance.length,
        roomAssignments: allData.roomAssignments.length,
        diagnosesAndAllergies: allData.diagnosesAndAllergies.length,
        contacts: allData.contacts.length,
      },
    };

    // Push to Caspio
    const result = await pushToCaspio(alisPayload);

    logger.info(
      {
        residentId,
        action: result.action,
        caspioId: result.id,
      },
      'admin_push_to_caspio_success',
    );

    res.json({
      success: true,
      residentId,
      timestamp: new Date().toISOString(),
      caspio: {
        action: result.action,
        id: result.id,
      },
      data: {
        insuranceCount: allData.insurance.length,
        roomAssignmentsCount: allData.roomAssignments.length,
        diagnosesAndAllergiesCount: allData.diagnosesAndAllergies.length,
        contactsCount: allData.contacts.length,
      },
    });
  } catch (error) {
    logger.error(
      { error, residentId: req.params.residentId },
      'admin_push_to_caspio_failed',
    );

    const residentId = req.params.residentId;
    const status = error && typeof error === 'object' && 'response' in error
      ? (error as { response?: { status?: number } }).response?.status
      : undefined;

    res.status(status && status >= 400 && status < 500 ? status : 500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
      timestamp: new Date().toISOString(),
      residentId: Number.isNaN(Number(residentId)) ? residentId : Number(residentId),
      ...(status ? { caspioStatus: status } : {}),
    });
  }
});

// Webhook Testing Endpoints

// View all received webhook events (default: last 50, max 500)
const DEFAULT_WEBHOOK_EVENTS_LIMIT = 50;
const MAX_WEBHOOK_EVENTS_LIMIT = 500;

function parseDateQuery(value: unknown): Date | undefined {
  if (typeof value !== 'string' || value.trim().length === 0) {
    return undefined;
  }

  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}

router.get('/admin/event-issues', authAdmin, async (req, res) => {
  try {
    const requestedLimit = req.query.limit ? Number(req.query.limit) : DEFAULT_WEBHOOK_EVENTS_LIMIT;
    const limit = Math.min(Math.max(1, Math.floor(requestedLimit)), MAX_WEBHOOK_EVENTS_LIMIT);
    const severity = req.query.severity as string | undefined;
    const stage = req.query.stage as string | undefined;
    const eventType = req.query.eventType as string | undefined;
    const eventMessageId = req.query.eventMessageId as string | undefined;
    const residentId = req.query.residentId ? Number(req.query.residentId) : undefined;
    const unresolvedOnly = req.query.unresolvedOnly === 'true';
    const from = parseDateQuery(req.query.from);
    const to = parseDateQuery(req.query.to);
    const hours = req.query.hours ? Number(req.query.hours) : undefined;
    const windowStart =
      from ?? (hours && Number.isFinite(hours) && hours > 0 ? new Date(Date.now() - hours * 60 * 60 * 1000) : undefined);

    logger.info(
      {
        limit,
        severity,
        stage,
        eventType,
        eventMessageId,
        residentId,
        unresolvedOnly,
        from: windowStart?.toISOString(),
        to: to?.toISOString(),
      },
      'admin_event_issues_called',
    );

    const where: {
      severity?: string;
      stage?: string;
      eventType?: string;
      eventMessageId?: string;
      residentId?: number;
      resolvedAt?: null;
      createdAt?: {
        gte?: Date;
        lte?: Date;
      };
    } = {};
    if (severity) {
      where.severity = severity;
    }
    if (stage) {
      where.stage = stage;
    }
    if (eventType) {
      where.eventType = eventType;
    }
    if (eventMessageId) {
      where.eventMessageId = eventMessageId;
    }
    if (residentId !== undefined && Number.isFinite(residentId)) {
      where.residentId = residentId;
    }
    if (unresolvedOnly) {
      where.resolvedAt = null;
    }
    if (windowStart || to) {
      where.createdAt = {
        ...(windowStart ? { gte: windowStart } : {}),
        ...(to ? { lte: to } : {}),
      };
    }

    const [issues, severitySummary, stageSummary, totalCount, unresolvedCount] = await Promise.all([
      prisma.eventProcessingIssue.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: limit,
        include: {
          company: {
            select: {
              companyKey: true,
            },
          },
          eventLog: {
            select: {
              status: true,
              receivedAt: true,
              processedAt: true,
            },
          },
        },
      }),
      prisma.eventProcessingIssue.groupBy({
        by: ['severity'],
        _count: true,
        where,
      }),
      prisma.eventProcessingIssue.groupBy({
        by: ['stage'],
        _count: true,
        where,
        orderBy: {
          _count: {
            stage: 'desc',
          },
        },
        take: 10,
      }),
      prisma.eventProcessingIssue.count({ where }),
      prisma.eventProcessingIssue.count({
        where: {
          ...where,
          resolvedAt: null,
        },
      }),
    ]);

    return res.json({
      success: true,
      count: issues.length,
      totalCount,
      unresolvedCount,
      timestamp: new Date().toISOString(),
      filters: {
        severity,
        stage,
        eventType,
        eventMessageId,
        residentId,
        unresolvedOnly,
        from: windowStart?.toISOString(),
        to: to?.toISOString(),
        hours,
        limit,
      },
      summary: {
        severity: severitySummary.map((s) => ({
          severity: s.severity,
          count: s._count,
        })),
        stage: stageSummary.map((s) => ({
          stage: s.stage,
          count: s._count,
        })),
      },
      issues: issues.map((issue) => ({
        id: issue.id,
        eventLogId: issue.eventLogId,
        eventMessageId: issue.eventMessageId,
        eventType: issue.eventType,
        companyKey: issue.company.companyKey,
        communityId: issue.communityId,
        residentId: issue.residentId,
        stage: issue.stage,
        severity: issue.severity,
        message: issue.message,
        details: issue.details,
        retryable: issue.retryable,
        resolvedAt: issue.resolvedAt,
        createdAt: issue.createdAt,
        eventStatus: issue.eventLog?.status ?? null,
        eventReceivedAt: issue.eventLog?.receivedAt ?? null,
        eventProcessedAt: issue.eventLog?.processedAt ?? null,
      })),
    });
  } catch (error) {
    logger.error({ error }, 'event_issues_retrieval_failed');

    return res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
      timestamp: new Date().toISOString(),
    });
  }
});

router.get('/admin/webhook-events', authAdmin, async (req, res) => {
  try {
    const requestedLimit = req.query.limit ? Number(req.query.limit) : DEFAULT_WEBHOOK_EVENTS_LIMIT;
    const limit = Math.min(Math.max(1, Math.floor(requestedLimit)), MAX_WEBHOOK_EVENTS_LIMIT);
    const status = req.query.status as string | undefined;
    const eventType = req.query.eventType as string | undefined;

    logger.info({ limit, status, eventType }, 'admin_webhook_events_called');

    const where: any = {};
    if (status) {
      where.status = status;
    }
    if (eventType) {
      where.eventType = eventType;
    }

    const events = await prisma.eventLog.findMany({
      where,
      orderBy: { receivedAt: 'desc' },
      take: limit,
      include: {
        company: {
          select: {
            companyKey: true,
          },
        },
      },
    });

    const summary = await prisma.eventLog.groupBy({
      by: ['status'],
      _count: true,
    });

    logger.info(
      {
        count: events.length,
        filters: { status, eventType, limit },
      },
      'webhook_events_retrieved',
    );

    res.json({
      success: true,
      count: events.length,
      timestamp: new Date().toISOString(),
      filters: { status, eventType, limit },
      summary: summary.map((s) => ({
        status: s.status,
        count: s._count,
      })),
      events: events.map((e) => ({
        id: e.id,
        eventMessageId: e.eventMessageId,
        eventType: e.eventType,
        source: e.source,
        status: e.status,
        companyKey: e.company.companyKey,
        communityId: e.communityId,
        receivedAt: e.receivedAt,
        processedAt: e.processedAt,
        error: e.error,
        payload: e.payload,
      })),
    });
  } catch (error) {
    logger.error({ error }, 'webhook_events_retrieval_failed');

    res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
      timestamp: new Date().toISOString(),
    });
  }
});

// Simulate a webhook event for testing
router.post('/admin/simulate-webhook', authAdmin, async (req, res) => {
  try {
    const {
      eventType = 'test.event',
      companyKey = 'TEST_COMPANY',
      communityId = null,
      notificationData = {},
    } = req.body;

    const eventMessageId = `TEST_${Date.now()}_${Math.random().toString(36).substring(7)}`;
    const eventMessageDate = new Date().toISOString();

    const testPayload = {
      CompanyKey: companyKey,
      CommunityId: communityId,
      EventType: eventType,
      EventMessageId: eventMessageId,
      EventMessageDate: eventMessageDate,
      NotificationData: notificationData,
    };

    logger.info(
      {
        eventMessageId,
        eventType,
        companyKey,
      },
      'admin_simulate_webhook_called',
    );

    // Call the webhook handler directly
    const mockReq = {
      body: testPayload,
    } as any;

    const mockRes = {
      status: (code: number) => ({
        json: (data: any) => {
          logger.info(
            {
              statusCode: code,
              response: data,
            },
            'simulate_webhook_response',
          );
          return { statusCode: code, data };
        },
      }),
    } as any;

    const result = await alisWebhookHandler(mockReq, mockRes);

    res.json({
      success: true,
      message: 'Webhook simulation completed',
      timestamp: new Date().toISOString(),
      testPayload,
      result,
    });
  } catch (error) {
    logger.error({ error }, 'simulate_webhook_failed');

    res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
      timestamp: new Date().toISOString(),
    });
  }
});

// Get details of a specific webhook event
router.get('/admin/webhook-events/:eventMessageId', authAdmin, async (req, res) => {
  try {
    const { eventMessageId } = req.params;

    logger.info({ eventMessageId }, 'admin_webhook_event_detail_called');

    const event = await prisma.eventLog.findFirst({
      where: { eventMessageId },
      orderBy: { receivedAt: 'desc' },
      include: {
        company: {
          select: {
            id: true,
            companyKey: true,
            createdAt: true,
          },
        },
      },
    });

    if (!event) {
      return res.status(404).json({
        success: false,
        error: 'Event not found',
        eventMessageId,
        timestamp: new Date().toISOString(),
      });
    }

    logger.info({ eventMessageId, status: event.status }, 'webhook_event_detail_retrieved');

    res.json({
      success: true,
      timestamp: new Date().toISOString(),
      event: {
        id: event.id,
        eventMessageId: event.eventMessageId,
        eventType: event.eventType,
        source: event.source,
        status: event.status,
        company: event.company,
        communityId: event.communityId,
        receivedAt: event.receivedAt,
        processedAt: event.processedAt,
        error: event.error,
        payload: event.payload,
      },
    });
  } catch (error) {
    logger.error({ error, eventMessageId: req.params.eventMessageId }, 'webhook_event_detail_failed');

    res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
      timestamp: new Date().toISOString(),
    });
  }
});

// Real-time webhook event stream (Server-Sent Events)
// Only sends events that arrive after the client connects (no history dump).
router.get('/admin/webhook-events-stream', authAdmin, async (req, res) => {
  logger.info('admin_webhook_events_stream_connected');

  // Set up SSE headers
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no'); // Disable nginx buffering

  // Send initial connection message
  res.write(`data: ${JSON.stringify({ type: 'connected', message: 'Webhook event stream connected', timestamp: new Date().toISOString() })}\n\n`);

  // Start from current latest event so we only stream new events (no history)
  const latest = await prisma.eventLog.findFirst({
    orderBy: { id: 'desc' },
    select: { id: true },
  });
  let lastEventId = latest?.id ?? 0;

  const pollInterval = setInterval(async () => {
    try {
      const newEvents = await prisma.eventLog.findMany({
        where: {
          id: {
            gt: lastEventId,
          },
        },
        orderBy: {
          id: 'asc',
        },
        take: 10,
        include: {
          company: {
            select: {
              companyKey: true,
            },
          },
        },
      });

      if (newEvents.length > 0) {
        for (const event of newEvents) {
          const eventData = {
            type: 'event',
            data: {
              id: event.id,
              eventMessageId: event.eventMessageId,
              eventType: event.eventType,
              source: event.source,
              status: event.status,
              companyKey: event.company.companyKey,
              communityId: event.communityId,
              receivedAt: event.receivedAt,
              processedAt: event.processedAt,
              error: event.error,
              payload: event.payload,
            },
            timestamp: new Date().toISOString(),
          };

          res.write(`data: ${JSON.stringify(eventData)}\n\n`);
          lastEventId = event.id;
        }
      }

      // Send heartbeat every poll to keep connection alive
      res.write(`:heartbeat ${Date.now()}\n\n`);
    } catch (error) {
      logger.error({ error }, 'webhook_stream_poll_error');
    }
  }, 2000); // Poll every 2 seconds

  // Clean up on client disconnect
  req.on('close', () => {
    clearInterval(pollInterval);
    logger.info({ lastEventId }, 'admin_webhook_events_stream_disconnected');
  });
});

router.get('/docs.json', (_req, res) => {
  res.json(openApiDocument);
});

router.use('/docs', swaggerUi.serve, swaggerUi.setup(openApiDocument));

async function healthCheck(): Promise<{
  status: 'ok' | 'error';
  alis: string;
  database: string;
  redis: string;
}> {
  let alisStatus: string = 'ok';
  let dbStatus: string = 'ok';
  let redisStatus: string = 'ok';

  try {
    await verifyAlisConnectivity();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    alisStatus = `error: ${message}`;
    logger.error({ message }, 'healthcheck_alis_failed');
  }

  try {
    await prisma.$queryRaw`SELECT 1`;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    dbStatus = `error: ${message}`;
    logger.error({ message }, 'healthcheck_database_failed');
  }

  try {
    const redis = getRedisConnection();
    await redis.ping();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    redisStatus = `error: ${message}`;
    logger.error({ message }, 'healthcheck_redis_failed');
  }

  const overallStatus =
    alisStatus === 'ok' && dbStatus === 'ok' && redisStatus === 'ok' ? 'ok' : 'error';

  return {
    status: overallStatus,
    alis: alisStatus,
    database: dbStatus,
    redis: redisStatus,
  };
}
