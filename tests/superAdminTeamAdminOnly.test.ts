import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  getSavedAnalysisForActor,
  listSavedAnalysesForActor,
} from '../src/db/analysisRepository.ts';
import { createLocalUserWithCredentials } from '../src/db/authRepository.ts';
import { db } from '../src/db/index.ts';
import {
  collectFormAssignments,
  collectForms,
  organizationAuditEvents,
  organizationMemberships,
  organizationSettings,
  organizationStorageUsage,
  organizations,
  savedAnalyses,
  storedFiles,
  userCredentials,
  userRoleAssignments,
  users,
  validationJobs,
} from '../src/db/schema.ts';
import {
  isValidationJobCreatedBySuperAdmin,
  listValidationJobsPaginated,
} from '../src/db/validationRepository.ts';
import { hashPassword } from '../src/server/auth/password.ts';
import { resetServerEnvCacheForTest } from '../src/server/config/env.ts';
import { AuthorizationError } from '../src/server/errors/AppError.ts';
import {
  listAvailableDataSources,
  loadAnalysisDataset,
} from '../src/server/services/analysisDataSourceService.ts';
import { saveNewAnalysis } from '../src/server/services/analysisService.ts';
import {
  getCollectFormDetailForActor,
  listFormsVisibleToActor,
  releaseCollectFormToOrganizations,
  updateCollectFormAssignments,
} from '../src/server/services/collectService.ts';
import { uploadDirectFile } from '../src/server/services/storageService.ts';
import type { CollectFormSchema } from '../src/shared/types/collect.ts';

function makeSchema(title: string): CollectFormSchema {
  return {
    schemaFormatVersion: 1,
    title,
    nodes: [
      {
        kind: 'question',
        id: 'q-community',
        name: 'community',
        label: 'Community',
        type: 'text',
        validation: { required: true },
        questionNumber: 1,
      },
    ],
  };
}

describe('Super Admin -> Team Admin ONLY Isolation (Collect, Validation, Analysis)', () => {
  const runId = crypto.randomBytes(4).toString('hex');
  const testStorageDir = path.resolve(
    process.cwd(),
    `storage/test-m2-sa-isolation-${runId}`,
  );
  const prevStorageRoot = process.env.LOCAL_STORAGE_ROOT;

  let orgId = 0;
  let superUserId = 0;
  let teamAdminId = 0;
  let regularUserId = 0;
  let superCsvFileId = '';
  let superValJobId = 0;
  let adminValJobId = 0;

  beforeAll(async () => {
    process.env.LOCAL_STORAGE_ROOT = testStorageDir;
    resetServerEnvCacheForTest();
    await fsp.mkdir(testStorageDir, { recursive: true });

    const passwordHash = await hashPassword('M2Test#SAIsolation2026');

    const [org] = await db
      .insert(organizations)
      .values({
        slug: `sa-iso-org-${runId}`,
        name: `SA Isolation Org ${runId}`,
        code: `SAI-${runId.toUpperCase()}`,
        status: 'ACTIVE',
      })
      .returning();
    orgId = org.id;

    await db.insert(organizationSettings).values({ organizationId: orgId });

    const superUser = await createLocalUserWithCredentials({
      email: `sai-super-${runId}@m2test.local`,
      displayName: 'SA Isolation Super',
      passwordHash,
      platformRole: 'super_admin',
    });
    const teamAdmin = await createLocalUserWithCredentials({
      email: `sai-admin-${runId}@m2test.local`,
      displayName: 'SA Isolation Team Admin',
      passwordHash,
      platformRole: 'org_admin',
    });
    const regularUser = await createLocalUserWithCredentials({
      email: `sai-user-${runId}@m2test.local`,
      displayName: 'SA Isolation User',
      passwordHash,
      platformRole: 'org_user',
    });
    superUserId = superUser.id;
    teamAdminId = teamAdmin.id;
    regularUserId = regularUser.id;

    await db.insert(organizationMemberships).values([
      {
        organizationId: orgId,
        userId: teamAdminId,
        role: 'org_admin',
        status: 'active',
      },
      {
        organizationId: orgId,
        userId: regularUserId,
        role: 'org_user',
        status: 'active',
      },
    ]);

    const csvFile = await uploadDirectFile({
      organizationId: orgId,
      userId: superUserId,
      actorRole: 'super_admin',
      fileName: `sa-only-${runId}.csv`,
      mimeType: 'text/csv',
      payload: Buffer.from('state,count\nKano,15\nLagos,25\n', 'utf8'),
      sourceModuleId: 'm2-analysis',
    });
    superCsvFileId = csvFile.id;

    const [saJob] = await db
      .insert(validationJobs)
      .values({
        organizationId: orgId,
        jobCode: `VAL-SA-${runId.toUpperCase()}`,
        createdByUserId: superUserId,
        storedFileId: Number(superCsvFileId),
        fileName: `sa-val-${runId}.csv`,
        status: 'COMPLETED',
        phase: 'COMPLETED',
        providerMode: 'SANDBOX',
        totalRecords: 0,
        processedRecords: 0,
      })
      .returning();
    superValJobId = saJob.id;

    const adminCsv = await uploadDirectFile({
      organizationId: orgId,
      userId: teamAdminId,
      actorRole: 'org_admin',
      fileName: `admin-ok-${runId}.csv`,
      mimeType: 'text/csv',
      payload: Buffer.from('state,count\nAbuja,12\nKaduna,18\n', 'utf8'),
      sourceModuleId: 'm2-analysis',
    });
    const [adJob] = await db
      .insert(validationJobs)
      .values({
        organizationId: orgId,
        jobCode: `VAL-AD-${runId.toUpperCase()}`,
        createdByUserId: teamAdminId,
        storedFileId: Number(adminCsv.id),
        fileName: `admin-val-${runId}.csv`,
        status: 'COMPLETED',
        phase: 'COMPLETED',
        providerMode: 'SANDBOX',
        totalRecords: 0,
        processedRecords: 0,
      })
      .returning();
    adminValJobId = adJob.id;
  });

  afterAll(async () => {
    try {
      const orgForms = await db
        .select({ id: collectForms.id })
        .from(collectForms)
        .where(eq(collectForms.organizationId, orgId));
      const formIds = orgForms.map((f) => f.id);
      if (formIds.length > 0) {
        await db
          .delete(collectFormAssignments)
          .where(inArray(collectFormAssignments.formId, formIds));
        await db.delete(collectForms).where(inArray(collectForms.id, formIds));
      }
      await db
        .delete(validationJobs)
        .where(eq(validationJobs.organizationId, orgId));
      await db
        .delete(savedAnalyses)
        .where(eq(savedAnalyses.organizationId, orgId));
      await db.delete(storedFiles).where(eq(storedFiles.organizationId, orgId));
      await db
        .delete(organizationStorageUsage)
        .where(eq(organizationStorageUsage.organizationId, orgId));
      await db
        .delete(organizationAuditEvents)
        .where(eq(organizationAuditEvents.organizationId, orgId));
      await db
        .delete(organizationSettings)
        .where(eq(organizationSettings.organizationId, orgId));
      await db
        .delete(organizationMemberships)
        .where(eq(organizationMemberships.organizationId, orgId));
      await db.delete(organizations).where(eq(organizations.id, orgId));

      const uids = [superUserId, teamAdminId, regularUserId].filter((id) => id > 0);
      if (uids.length > 0) {
        await db
          .delete(userRoleAssignments)
          .where(inArray(userRoleAssignments.userId, uids));
        await db
          .delete(userCredentials)
          .where(inArray(userCredentials.userId, uids));
        await db.delete(users).where(inArray(users.id, uids));
      }
    } finally {
      if (prevStorageRoot === undefined) {
        delete process.env.LOCAL_STORAGE_ROOT;
      } else {
        process.env.LOCAL_STORAGE_ROOT = prevStorageRoot;
      }
      resetServerEnvCacheForTest();
      await fsp
        .rm(testStorageDir, { recursive: true, force: true })
        .catch(() => undefined);
    }
  });

  it('Collect: Super Admin releases go ONLY to Team Admin, never org_user; only Team Admin can push to users', async () => {
    // Even if client attempts assignToAllOrgUsers: true, server forces Team Admin only
    const release = await releaseCollectFormToOrganizations({
      title: `SA Release ${runId}`,
      schema: makeSchema(`SA Release ${runId}`),
      targetOrganizationIds: [orgId],
      assignToAllOrgUsers: true,
      initialStatus: 'ACTIVE',
      actorUserId: superUserId,
      actorRole: 'super_admin',
    });
    const formId = Number(release.released[0].formId);

    // Team Admin sees it & is explicitly assigned
    const adminForms = await listFormsVisibleToActor({
      organizationId: orgId,
      actorUserId: teamAdminId,
      actorRole: 'org_admin',
    });
    expect(adminForms.some((f) => f.id === String(formId))).toBe(true);

    const detail = await getCollectFormDetailForActor({
      organizationId: orgId,
      formId,
      actorUserId: teamAdminId,
      actorRole: 'org_admin',
    });
    expect(detail.assignments.every((a) => a.assignmentScope !== 'all_org_users')).toBe(true);
    expect(detail.assignments.map((a) => a.userId)).toEqual([String(teamAdminId)]);

    // Regular user does NOT see it
    const userFormsBefore = await listFormsVisibleToActor({
      organizationId: orgId,
      actorUserId: regularUserId,
      actorRole: 'org_user',
    });
    expect(userFormsBefore.some((f) => f.id === String(formId))).toBe(false);

    // Super Admin cannot assign to all_org_users or directly to org_user
    await expect(
      updateCollectFormAssignments({
        organizationId: orgId,
        formId,
        assignAllOrgUsers: true,
        userIds: [],
        actorUserId: superUserId,
        actorRole: 'super_admin',
      }),
    ).rejects.toBeInstanceOf(AuthorizationError);

    await expect(
      updateCollectFormAssignments({
        organizationId: orgId,
        formId,
        assignAllOrgUsers: false,
        userIds: [regularUserId],
        actorUserId: superUserId,
        actorRole: 'super_admin',
      }),
    ).rejects.toBeInstanceOf(AuthorizationError);

    // Super Admin CAN assign specifically to Team Admin
    const saAssignAdmin = await updateCollectFormAssignments({
      organizationId: orgId,
      formId,
      assignAllOrgUsers: false,
      userIds: [teamAdminId],
      actorUserId: superUserId,
      actorRole: 'super_admin',
    });
    expect(saAssignAdmin.map((a) => a.userId)).toEqual([String(teamAdminId)]);

    // Team Admin CAN push the form to their company's users
    await updateCollectFormAssignments({
      organizationId: orgId,
      formId,
      assignAllOrgUsers: true,
      userIds: [],
      actorUserId: teamAdminId,
      actorRole: 'org_admin',
    });
    const userFormsAfter = await listFormsVisibleToActor({
      organizationId: orgId,
      actorUserId: regularUserId,
      actorRole: 'org_user',
    });
    expect(userFormsAfter.some((f) => f.id === String(formId))).toBe(true);
  });

  it('Validation: hides Super Admin jobs from org_user while keeping them accessible to Team Admin', async () => {
    expect(await isValidationJobCreatedBySuperAdmin(orgId, superValJobId)).toBe(true);
    expect(await isValidationJobCreatedBySuperAdmin(orgId, adminValJobId)).toBe(false);

    const adminList = await listValidationJobsPaginated({
      organizationId: orgId,
      page: 1,
      limit: 50,
      excludeSuperAdminCreated: false,
    });
    expect(adminList.items.some((j) => j.id === String(superValJobId))).toBe(true);
    expect(adminList.items.some((j) => j.id === String(adminValJobId))).toBe(true);

    const userList = await listValidationJobsPaginated({
      organizationId: orgId,
      page: 1,
      limit: 50,
      excludeSuperAdminCreated: true,
    });
    expect(userList.items.some((j) => j.id === String(superValJobId))).toBe(false);
    expect(userList.items.some((j) => j.id === String(adminValJobId))).toBe(true);
  });

  it('Analysis: Super Admin saved analyses, uploaded files, and validation datasets are Team Admin only', async () => {
    const saAnalysis = await saveNewAnalysis({
      organizationId: orgId,
      actorUserId: superUserId,
      actorRole: 'super_admin',
      title: `SA Org Analysis ${runId}`,
      scope: 'organization',
      sourceType: 'stored_csv',
      sourceId: superCsvFileId,
      pivotConfig: {
        rows: ['state'],
        columns: [],
        values: [{ id: 'v1', fieldKey: 'count', aggregation: 'SUM' }],
        includeTotals: true,
      },
      filterConfig: { approvedOnly: false, rules: [] },
      chartConfig: {
        chartType: 'bar',
        title: 'SA Analysis',
        showLegend: true,
        showDataLabels: false,
      },
    });

    // Team Admin sees the Super Admin analysis
    const adminAnalyses = await listSavedAnalysesForActor({
      organizationId: orgId,
      actorUserId: teamAdminId,
      actorRole: 'org_admin',
      page: 1,
      limit: 50,
    });
    expect(adminAnalyses.items.some((a) => a.id === saAnalysis.id)).toBe(true);
    const adminDetail = await getSavedAnalysisForActor({
      organizationId: orgId,
      analysisId: Number(saAnalysis.id),
      actorUserId: teamAdminId,
      actorRole: 'org_admin',
    });
    expect(adminDetail.id).toBe(saAnalysis.id);

    // Regular user CANNOT list or open the Super Admin analysis
    const userAnalyses = await listSavedAnalysesForActor({
      organizationId: orgId,
      actorUserId: regularUserId,
      actorRole: 'org_user',
      page: 1,
      limit: 50,
    });
    expect(userAnalyses.items.some((a) => a.id === saAnalysis.id)).toBe(false);

    await expect(
      getSavedAnalysisForActor({
        organizationId: orgId,
        analysisId: Number(saAnalysis.id),
        actorUserId: regularUserId,
        actorRole: 'org_user',
      }),
    ).rejects.toBeInstanceOf(AuthorizationError);

    // Analysis Data Sources: org_user cannot see or load Super Admin CSV or validation job
    const userSources = await listAvailableDataSources({
      organizationId: orgId,
      actorUserId: regularUserId,
      actorRole: 'org_user',
    });
    expect(
      userSources.some(
        (s) => s.sourceType === 'stored_csv' && s.sourceId === superCsvFileId,
      ),
    ).toBe(false);
    expect(
      userSources.some(
        (s) =>
          s.sourceType === 'validation_job' &&
          s.sourceId === String(superValJobId),
      ),
    ).toBe(false);

    const adminSources = await listAvailableDataSources({
      organizationId: orgId,
      actorUserId: teamAdminId,
      actorRole: 'org_admin',
    });
    expect(
      adminSources.some(
        (s) => s.sourceType === 'stored_csv' && s.sourceId === superCsvFileId,
      ),
    ).toBe(true);

    await expect(
      loadAnalysisDataset({
        organizationId: orgId,
        actorUserId: regularUserId,
        actorRole: 'org_user',
        sourceType: 'stored_csv',
        sourceId: superCsvFileId,
      }),
    ).rejects.toBeInstanceOf(AuthorizationError);

    await expect(
      loadAnalysisDataset({
        organizationId: orgId,
        actorUserId: regularUserId,
        actorRole: 'org_user',
        sourceType: 'validation_job',
        sourceId: String(superValJobId),
      }),
    ).rejects.toBeInstanceOf(AuthorizationError);
  });
});
