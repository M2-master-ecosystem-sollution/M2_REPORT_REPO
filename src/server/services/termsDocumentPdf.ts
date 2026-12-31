import PDFDocument from 'pdfkit';
import type {
  TermsAcceptanceRecord,
  TermsVersionRecord,
} from '../../shared/types/tenant.ts';

function formatUtcDateTime(iso: string | null | undefined): string {
  if (!iso) return 'Not available';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'Not available';
  return `${d.toISOString().replace('T', ' ').slice(0, 19)} UTC`;
}

export interface TermsPdfInput {
  terms: TermsVersionRecord;
  acceptance: TermsAcceptanceRecord | null;
  userDisplayName: string | null;
  userEmail: string;
  assignedUid: string | null;
  actorRole: string;
  organizationName?: string | null;
  organizationCode?: string | null;
}

/**
 * Generates a printable A4 PDF copy of the active M2 Report Terms & Conditions
 * together with the authenticated user's acceptance record (when accepted).
 * Security guarantee: NEVER includes passwords, tokens, or credentials.
 */
export async function generateTermsDocumentPdfBuffer(
  input: TermsPdfInput,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4',
      margin: 44,
      bufferPages: true,
      info: {
        Title: `M2 Report Terms & Conditions (${input.terms.versionCode})`,
        Author: 'M2 Report Platform',
        Subject: `Terms & Conditions — Version ${input.terms.versionCode}`,
      },
    });

    const chunks: Buffer[] = [];
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const margin = 44;
    const width = doc.page.width - margin * 2;
    const pageBottom = doc.page.height - 54;

    const ensureSpace = (needed: number) => {
      if (y + needed > pageBottom) {
        doc.addPage();
        y = margin;
      }
    };

    // Header Banner
    doc.rect(margin, margin, width, 68).fill('#B54848');
    doc
      .fillColor('#FFFFFF')
      .font('Helvetica-Bold')
      .fontSize(14)
      .text('M2 REPORT — TERMS & CONDITIONS', margin + 16, margin + 16, {
        width: width - 32,
      });
    doc
      .fillColor('#FDECEC')
      .font('Helvetica')
      .fontSize(9.5)
      .text(
        `Version ${input.terms.versionCode}   |   Published: ${formatUtcDateTime(input.terms.publishedAt)}   |   Privacy: ${input.terms.privacyPolicyVersion}   |   Location: ${input.terms.locationPolicyVersion}`,
        margin + 16,
        margin + 40,
        { width: width - 32 },
      );

    let y = margin + 86;

    const drawSectionHeader = (title: string) => {
      ensureSpace(34);
      doc.rect(margin, y, width, 22).fill('#F8FAFC');
      doc.rect(margin, y, 3, 22).fill('#B54848');
      doc
        .fillColor('#0F172A')
        .font('Helvetica-Bold')
        .fontSize(9.5)
        .text(title.toUpperCase(), margin + 11, y + 6, { width: width - 18 });
      y += 28;
    };

    const drawRow = (label: string, value: string) => {
      const valText = value || '—';
      const rowHeight = Math.max(
        18,
        doc.heightOfString(valText, { width: width - 196 }) + 8,
      );
      ensureSpace(rowHeight + 4);
      doc
        .fillColor('#475569')
        .font('Helvetica-Bold')
        .fontSize(8.8)
        .text(label, margin + 8, y, { width: 170 });
      doc
        .fillColor('#0F172A')
        .font('Helvetica')
        .fontSize(9)
        .text(valText, margin + 186, y, { width: width - 196 });
      y += rowHeight;
      doc
        .strokeColor('#E2E8F0')
        .lineWidth(0.5)
        .moveTo(margin + 6, y - 3)
        .lineTo(margin + width - 6, y - 3)
        .stroke();
    };

    // Document Details
    drawSectionHeader('Document Details');
    drawRow('Document Title', input.terms.title);
    drawRow('Terms Version Code', input.terms.versionCode);
    drawRow('Privacy Policy Version', input.terms.privacyPolicyVersion);
    drawRow('Location Policy Version', input.terms.locationPolicyVersion);
    drawRow('SHA-256 Document Hash', input.terms.documentHash);
    if (input.terms.summary) {
      drawRow('Summary', input.terms.summary);
    }

    y += 10;

    // Acceptance Record
    drawSectionHeader('Acceptance & Account Record');
    drawRow(
      'Account Holder',
      input.userDisplayName
        ? `${input.userDisplayName} (${input.userEmail})`
        : input.userEmail,
    );
    if (input.assignedUid) {
      drawRow('Assigned User ID', input.assignedUid);
    }
    drawRow(
      'Role',
      input.actorRole === 'org_admin'
        ? 'Team Admin'
        : input.actorRole === 'super_admin'
          ? 'Super Admin'
          : 'Organization User',
    );
    if (input.organizationName) {
      drawRow(
        'Organization',
        input.organizationCode
          ? `${input.organizationName} (${input.organizationCode})`
          : input.organizationName,
      );
    }
    if (input.acceptance) {
      drawRow('Acceptance Status', 'ACCEPTED');
      drawRow('Accepted Version', input.acceptance.versionCode);
      drawRow('Accepted At', formatUtcDateTime(input.acceptance.acceptedAt));
      drawRow('Acceptance Reference Hash', input.acceptance.documentHash);
    } else {
      drawRow('Acceptance Status', 'PENDING ACCEPTANCE');
    }
    drawRow(
      'Device GPS Consent',
      'Separate — Accepting these Terms does NOT grant device GPS permission.',
    );

    y += 12;

    // Full Terms Sections
    drawSectionHeader('Terms & Conditions Content');
    for (const section of input.terms.sections) {
      const headingHeight = doc.heightOfString(section.heading, {
        width: width - 16,
      });
      ensureSpace(headingHeight + 28);

      doc
        .fillColor('#0F172A')
        .font('Helvetica-Bold')
        .fontSize(10)
        .text(section.heading, margin + 8, y, { width: width - 16 });
      y += headingHeight + 5;

      const bodyLines = section.body.split(/\r?\n/);
      doc.font('Helvetica').fontSize(9.2).fillColor('#1E293B');
      for (const paragraph of bodyLines) {
        const trimmed = paragraph.trim();
        if (!trimmed) {
          y += 5;
          continue;
        }
        const pHeight = doc.heightOfString(trimmed, {
          width: width - 16,
          lineGap: 2,
        });
        ensureSpace(Math.min(pHeight + 6, 44));
        doc.text(trimmed, margin + 8, y, {
          width: width - 16,
          lineGap: 2,
        });
        y = doc.y + 5;
      }

      y += 6;
      if (y < pageBottom - 20) {
        doc
          .strokeColor('#E2E8F0')
          .lineWidth(0.5)
          .moveTo(margin + 8, y)
          .lineTo(margin + width - 8, y)
          .stroke();
      }
      y += 10;
    }

    // Separate Location Consent Box
    ensureSpace(58);
    doc
      .roundedRect(margin, y, width, 48, 4)
      .fillAndStroke('#EFF6FF', '#BFDBFE');
    doc
      .fillColor('#1E3A8A')
      .font('Helvetica-Bold')
      .fontSize(8.8)
      .text('Separate Location Consent Notice', margin + 12, y + 9, {
        width: width - 24,
      });
    doc
      .fillColor('#1E40AF')
      .font('Helvetica')
      .fontSize(8.3)
      .text(
        'Accepting these Terms & Conditions does NOT grant device GPS permission. M2 Report requests GPS permission separately only when you actively use Attendance & GPS.',
        margin + 12,
        y + 22,
        { width: width - 24 },
      );

    // Page footers
    const range = doc.bufferedPageRange();
    const generatedAt = formatUtcDateTime(new Date().toISOString());
    for (let i = 0; i < range.count; i += 1) {
      doc.switchToPage(range.start + i);
      doc
        .strokeColor('#CBD5E1')
        .lineWidth(0.5)
        .moveTo(margin, doc.page.height - 40)
        .lineTo(margin + width, doc.page.height - 40)
        .stroke();
      doc
        .fillColor('#64748B')
        .font('Helvetica')
        .fontSize(7.8)
        .text(
          `M2 Report Terms & Conditions (${input.terms.versionCode}) · Exported ${generatedAt}`,
          margin,
          doc.page.height - 32,
          { width: width - 80 },
        );
      doc.text(
        `Page ${i + 1} of ${range.count}`,
        margin + width - 75,
        doc.page.height - 32,
        { width: 75, align: 'right' },
      );
    }

    doc.end();
  });
}
