import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createLocalUserWithCredentials } from '../src/db/authRepository.ts';
import { updateCollectFormStatus } from '../src/db/collectRepository.ts';
import { db } from '../src/db/index.ts';
import {
  collectFormAssignments,
  collectForms,
  collectPlatformDrafts,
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
} from '../src/db/schema.ts';
import { findActiveStoredFileByChecksum } from '../src/db/storageRepository.ts';
import { hashPassword } from '../src/server/auth/password.ts';
import { resetServerEnvCacheForTest } from '../src/server/config/env.ts';
import {
  AuthorizationError,
  ConflictError,
} from '../src/server/errors/AppError.ts';
import {
  duplicateSavedAnalysis,
  saveNewAnalysis,
} from '../src/server/services/analysisService.ts';
import {
  createOrImportInternalCollectForm,
  deleteCollectFormForOrg,
  deletePlatformFormForSuperAdmin,
  deployPlatformFormToOrganizations,
  importCollectFormFromUploadOrPayload,
  listFormsVisibleToActor,
  listPlatformFormsForSuperAdmin,
  releaseCollectFormToOrganizations,
  updatePlatformDraftForSuperAdmin,
} from '../src/server/services/collectService.ts';
import { uploadDirectFile } from '../src/server/services/storageService.ts';
import type { CollectFormSchema } from '../src/shared/types/collect.ts';
import {
  autoDetectSheetMapping,
  buildValidationHeaders,
  computeCbnNubanCheckDigit,
  validateInteractiveSheetRows,
} from '../src/shared/validation/nubanAndSheet.ts';

function makeValidGtBankAccount(serial9: string): string {
  const check = computeCbnNubanCheckDigit('058', serial9);
  if (check === null) throw new Error('Invalid serial9');
  return `${serial9}${check}`;
}

function makeSimpleSchema(title: string, fieldName = 'facility_name'): CollectFormSchema {
  return {
    schemaFormatVersion: 1,
    title,
    nodes: [
      {
        kind: 'question',
        id: `q-${fieldName}`,
        name: fieldName,
        label: 'Facility Name',
        type: 'text',
        validation: { required: true },
        questionNumber: 1,
      },
    ],
  };
}

describe('Collect Form Lifecycle & Cross-Module Duplicate Prevention', () => {
  const runId = crypto.randomBytes(4).toString('hex');
  const testStorageDir = path.resolve(
    process.cwd(),
    `storage/test-m2-dupguard-${runId}`,
  );
  const createdOrgIds: number[] = [];
  const createdUserIds: number[] = [];
  const createdDraftCodes: string[] = [];

  let orgAId = 0;
  let orgBId = 0;
  let superUserId = 0;
  let adminAUserId = 0;
  let userAId = 0;
  let userBId = 0;
  let storedCsvId = '';
  const prevStorageRoot = process.env.LOCAL_STORAGE_ROOT;

  beforeAll(async () => {
    process.env.LOCAL_STORAGE_ROOT = testStorageDir;
    resetServerEnvCacheForTest();
    await fsp.mkdir(testStorageDir, { recursive: true });

    const passwordHash = await hashPassword('M2Test#Lifecycle2026');

    const [orgA] = await db
      .insert(organizations)
      .values({
        slug: `dupguard-org-a-${runId}`,
        name: `DupGuard Org A ${runId}`,
        code: `DGA-${runId.toUpperCase()}`,
        status: 'ACTIVE',
      })
      .returning();
    const [orgB] = await db
      .insert(organizations)
      .values({
        slug: `dupguard-org-b-${runId}`,
        name: `DupGuard Org B ${runId}`,
        code: `DGB-${runId.toUpperCase()}`,
        status: 'ACTIVE',
      })
      .returning();
    orgAId = orgA.id;
    orgBId = orgB.id;
    createdOrgIds.push(orgAId, orgBId);

    await db.insert(organizationSettings).values([
      { organizationId: orgAId },
      { organizationId: orgBId },
    ]);

    const superUser = await createLocalUserWithCredentials({
      email: `dg-super-${runId}@m2test.local`,
      displayName: 'DG Super',
      passwordHash,
      platformRole: 'super_admin',
    });
    const adminA = await createLocalUserWithCredentials({
      email: `dg-admin-a-${runId}@m2test.local`,
      displayName: 'DG Admin A',
      passwordHash,
      platformRole: 'org_admin',
    });
    const userA = await createLocalUserWithCredentials({
      email: `dg-user-a-${runId}@m2test.local`,
      displayName: 'DG User A',
      passwordHash,
      platformRole: 'org_user',
    });
    const userB = await createLocalUserWithCredentials({
      email: `dg-user-b-${runId}@m2test.local`,
      displayName: 'DG User B',
      passwordHash,
      platformRole: 'org_user',
    });
    superUserId = superUser.id;
    adminAUserId = adminA.id;
    userAId = userA.id;
    userBId = userB.id;
    createdUserIds.push(superUserId, adminAUserId, userAId, userBId);

    await db.insert(organizationMemberships).values([
      { organizationId: orgAId, userId: adminAUserId, role: 'org_admin', status: 'ACTIVE' },
      { organizationId: orgAId, userId: userAId, role: 'org_user', status: 'ACTIVE' },
      { organizationId: orgBId, userId: userBId, role: 'org_user', status: 'ACTIVE' },
    ]);
  });

  afterAll(async () => {
    try {
      if (createdDraftCodes.length > 0) {
        await db
          .delete(collectPlatformDrafts)
          .where(inArray(collectPlatformDrafts.formCode, createdDraftCodes));
      }
      if (createdOrgIds.length > 0) {
        const orgForms = await db
          .select({ id: collectForms.id })
          .from(collectForms)
          .where(inArray(collectForms.organizationId, createdOrgIds));
        const formIds = orgForms.map((f) => f.id);
        if (formIds.length > 0) {
          await db
            .delete(collectFormAssignments)
            .where(inArray(collectFormAssignments.formId, formIds));
          await db
            .delete(collectForms)
            .where(inArray(collectForms.id, formIds));
        }
        await db
          .delete(savedAnalyses)
          .where(inArray(savedAnalyses.organizationId, createdOrgIds));
        await db
          .delete(storedFiles)
          .where(inArray(storedFiles.organizationId, createdOrgIds));
        await db
          .delete(organizationStorageUsage)
          .where(inArray(organizationStorageUsage.organizationId, createdOrgIds));
        await db
          .delete(organizationAuditEvents)
          .where(inArray(organizationAuditEvents.organizationId, createdOrgIds));
        await db
          .delete(organizationSettings)
          .where(inArray(organizationSettings.organizationId, createdOrgIds));
        await db
          .delete(organizationMemberships)
          .where(inArray(organizationMemberships.organizationId, createdOrgIds));
        await db
          .delete(organizations)
          .where(inArray(organizations.id, createdOrgIds));
      }
      if (createdUserIds.length > 0) {
        await db
          .delete(userRoleAssignments)
          .where(inArray(userRoleAssignments.userId, createdUserIds));
        await db
          .delete(userCredentials)
          .where(inArray(userCredentials.userId, createdUserIds));
        await db.delete(users).where(inArray(users.id, createdUserIds));
      }
    } finally {
      if (prevStorageRoot === undefined) {
        delete process.env.LOCAL_STORAGE_ROOT;
      } else {
        process.env.LOCAL_STORAGE_ROOT = prevStorageRoot;
      }
      resetServerEnvCacheForTest();
      await fsp.rm(testStorageDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('detects duplicate numeric S/N (1 vs 01), alphanumeric S/N, valid and malformed duplicate account numbers', () => {
    const headers = buildValidationHeaders(4);
    const mapping = autoDetectSheetMapping(headers);
    const acct1 = makeValidGtBankAccount('012345671');

    const rows = [
      {
        'S/N': '1',
        'Name of Account': 'Amina Musa',
        'Bank Name': 'GTBank',
        'Account Number': acct1,
      },
      {
        'S/N': '01', // normalized numeric duplicate of '1'
        'Name of Account': 'Musa Ali',
        'Bank Name': 'GTBank',
        'Account Number': acct1, // duplicate valid account number
      },
      {
        'S/N': 'SN-01',
        'Name of Account': 'Zainab Bello',
        'Bank Name': 'GTBank',
        'Account Number': '12345',
      },
      {
        'S/N': 'sn-01', // case-insensitive alphanumeric duplicate
        'Name of Account': 'Ibrahim Lawal',
        'Bank Name': 'GTBank',
        'Account Number': '123 45', // spaced duplicate malformed account number
      },
    ];

    const res = validateInteractiveSheetRows(rows, headers, mapping);
    expect(res.summaryByCode.DUPLICATE_SERIAL_NUMBER).toBe(4);
    expect(res.summaryByCode.DUPLICATE_ACCOUNT_NUMBER).toBe(4);
  });

  it('blocks duplicate file uploads by SHA-256 checksum inside the same organization', async () => {
    const csvPayload = Buffer.from(
      'region,beneficiaries,amount\nKano,10,5000\nKaduna,20,9000\n',
      'utf8',
    );
    const sha256 = crypto.createHash('sha256').update(csvPayload).digest('hex');

    const uploaded = await uploadDirectFile({
      organizationId: orgAId,
      userId: adminAUserId,
      actorRole: 'org_admin',
      fileName: `unique-analysis-${runId}.csv`,
      mimeType: 'text/csv',
      payload: csvPayload,
      sourceModuleId: 'm2-analysis',
    });
    storedCsvId = uploaded.id;

    const found = await findActiveStoredFileByChecksum(orgAId, sha256);
    expect(found?.id).toBe(uploaded.id);

    await expect(
      uploadDirectFile({
        organizationId: orgAId,
        userId: adminAUserId,
        actorRole: 'org_admin',
        fileName: `renamed-copy-${runId}.csv`,
        mimeType: 'text/csv',
        payload: csvPayload,
        sourceModuleId: 'm2-analysis',
      }),
    ).rejects.toBeInstanceOf(ConflictError);

    // Same file in a different organization is allowed
    const orgBUpload = await uploadDirectFile({
      organizationId: orgBId,
      userId: superUserId,
      actorRole: 'super_admin',
      fileName: `orgb-copy-${runId}.csv`,
      mimeType: 'text/csv',
      payload: csvPayload,
      sourceModuleId: 'm2-analysis',
    });
    expect(orgBUpload.id).toBeTruthy();
  });

  it('blocks duplicate nameless form imports with identical schema structure', async () => {
    const googleFormJson = {
      info: { title: `Duplicate Guard Survey ${runId}`, description: 'Test form' },
      items: [
        {
          title: 'Community Name',
          questionItem: { question: { required: true, textQuestion: {} } },
        },
      ],
    };

    const first = await importCollectFormFromUploadOrPayload({
      organizationId: orgAId,
      format: 'google_forms_json',
      title: `Duplicate Guard Survey ${runId}`,
      jsonPayload: googleFormJson,
      assignToAllOrgUsers: true,
      actorUserId: adminAUserId,
      actorRole: 'org_admin',
    });
    expect(first.form.id).toBeTruthy();

    await expect(
      importCollectFormFromUploadOrPayload({
        organizationId: orgAId,
        format: 'google_forms_json',
        title: `Duplicate Guard Survey ${runId}`,
        jsonPayload: googleFormJson,
        assignToAllOrgUsers: true,
        actorUserId: adminAUserId,
        actorRole: 'org_admin',
      }),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it('enforces Collect draft -> push -> delete lifecycle and RBAC isolation', async () => {
    // 1. org_user cannot release/update/delete platform forms
    await expect(
      releaseCollectFormToOrganizations({
        title: 'Unauthorized Form',
        schema: makeSimpleSchema('Unauthorized Form'),
        targetOrganizationIds: [orgAId],
        actorUserId: userAId,
        actorRole: 'org_user',
      }),
    ).rejects.toBeInstanceOf(AuthorizationError);

    // 2. Team Admin saves org-scoped DRAFT (hidden from org_user)
    const draftCode = `ORG-DRAFT-${runId.toUpperCase()}`;
    const orgDraft = await createOrImportInternalCollectForm({
      organizationId: orgAId,
      formCode: draftCode,
      title: `Org A Draft Form ${runId}`,
      schema: makeSimpleSchema(`Org A Draft Form ${runId}`),
      initialStatus: 'DRAFT',
      assignToAllOrgUsers: true,
      actorUserId: adminAUserId,
      actorRole: 'org_admin',
    });
    expect(orgDraft.form.status).toBe('DRAFT');

    const userAVisibleBefore = await listFormsVisibleToActor({
      organizationId: orgAId,
      actorUserId: userAId,
      actorRole: 'org_user',
    });
    expect(userAVisibleBefore.some((f) => f.id === orgDraft.form.id)).toBe(false);

    // Promote draft to ACTIVE -> visible to Org A user ONLY
    await updateCollectFormStatus({
      organizationId: orgAId,
      formId: Number(orgDraft.form.id),
      status: 'ACTIVE',
      actorUserId: adminAUserId,
    });
    const userAVisibleAfter = await listFormsVisibleToActor({
      organizationId: orgAId,
      actorUserId: userAId,
      actorRole: 'org_user',
    });
    const userBVisibleAfter = await listFormsVisibleToActor({
      organizationId: orgBId,
      actorUserId: userBId,
      actorRole: 'org_user',
    });
    expect(userAVisibleAfter.some((f) => f.id === orgDraft.form.id)).toBe(true);
    expect(userBVisibleAfter.some((f) => f.formCode === draftCode)).toBe(false);

    // Delete org form -> hidden immediately
    const delOrg = await deleteCollectFormForOrg({
      organizationId: orgAId,
      formId: Number(orgDraft.form.id),
      actorUserId: adminAUserId,
      actorRole: 'org_admin',
    });
    expect(delOrg.outcome).toBe('deleted');
    const userAVisibleDeleted = await listFormsVisibleToActor({
      organizationId: orgAId,
      actorUserId: userAId,
      actorRole: 'org_user',
    });
    expect(userAVisibleDeleted.some((f) => f.id === orgDraft.form.id)).toBe(false);

    // 3. Super Admin saves platform DRAFT (no orgs yet) -> updates -> pushes -> deletes
    const platformCode = `PLAT-DRAFT-${runId.toUpperCase()}`;
    createdDraftCodes.push(platformCode);
    const platDraft = await releaseCollectFormToOrganizations({
      formCode: platformCode,
      title: `Platform Draft ${runId}`,
      schema: makeSimpleSchema(`Platform Draft ${runId}`),
      targetOrganizationIds: [],
      initialStatus: 'DRAFT',
      actorUserId: superUserId,
      actorRole: 'super_admin',
    });
    expect(platDraft.savedAsDraft).toBe(true);

    const listedDrafts = await listPlatformFormsForSuperAdmin();
    const matchedDraft = listedDrafts.find((f) => f.formCode === platformCode);
    expect(matchedDraft?.isPlatformDraft).toBe(true);

    await updatePlatformDraftForSuperAdmin({
      formCode: platformCode,
      title: `Platform Draft Updated ${runId}`,
      schema: makeSimpleSchema(`Platform Draft Updated ${runId}`),
      actorRole: 'super_admin',
    });

    await expect(
      updatePlatformDraftForSuperAdmin({
        formCode: platformCode,
        title: 'Hack Attempt',
        schema: makeSimpleSchema('Hack Attempt'),
        actorRole: 'org_admin',
      }),
    ).rejects.toBeInstanceOf(AuthorizationError);

    const deployed = await deployPlatformFormToOrganizations({
      formCode: platformCode,
      targetOrganizationIds: [orgAId, orgBId],
      assignToAllOrgUsers: true,
      actorUserId: superUserId,
      actorRole: 'super_admin',
    });
    expect(deployed.released.length).toBe(2);

    const [remainingDraft] = await db
      .select()
      .from(collectPlatformDrafts)
      .where(eq(collectPlatformDrafts.formCode, platformCode));
    expect(remainingDraft).toBeUndefined();

    const delPlat = await deletePlatformFormForSuperAdmin({
      formCode: platformCode,
      actorUserId: superUserId,
      actorRole: 'super_admin',
    });
    expect(delPlat.deletedCount).toBe(2);
  });

  it('blocks duplicate saved analysis titles and auto-numbers duplicated copies', async () => {
    expect(storedCsvId).toBeTruthy();
    const title = `Regional Summary ${runId}`;

    const pivotConfig = {
      rows: ['region'],
      columns: [],
      values: [{ id: 'v1', fieldKey: 'amount', aggregation: 'SUM' as const }],
      includeTotals: true,
    };
    const filterConfig = {
      approvedOnly: false,
      rules: [],
    };
    const chartConfig = {
      chartType: 'bar' as const,
      title,
      showLegend: true,
      showDataLabels: false,
    };

    const saved = await saveNewAnalysis({
      organizationId: orgAId,
      actorUserId: adminAUserId,
      actorRole: 'org_admin',
      title,
      scope: 'private',
      sourceType: 'stored_csv',
      sourceId: storedCsvId,
      pivotConfig,
      filterConfig,
      chartConfig,
    });
    expect(saved.title).toBe(title);

    // Case-insensitive trimmed duplicate should be rejected
    await expect(
      saveNewAnalysis({
        organizationId: orgAId,
        actorUserId: adminAUserId,
        actorRole: 'org_admin',
        title: `  ${title.toLowerCase()}  `,
        scope: 'private',
        sourceType: 'stored_csv',
        sourceId: storedCsvId,
        pivotConfig,
        filterConfig,
        chartConfig,
      }),
    ).rejects.toBeInstanceOf(ConflictError);

    const copy1 = await duplicateSavedAnalysis({
      organizationId: orgAId,
      analysisId: Number(saved.id),
      actorUserId: adminAUserId,
      actorRole: 'org_admin',
    });
    const copy2 = await duplicateSavedAnalysis({
      organizationId: orgAId,
      analysisId: Number(saved.id),
      actorUserId: adminAUserId,
      actorRole: 'org_admin',
    });
    expect(copy1.title).toBe(`${title} (Copy)`);
    expect(copy2.title).toBe(`${title} (Copy 2)`);
  });
});
