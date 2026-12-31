import {
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Download,
  FileText,
  MapPinOff,
  ShieldCheck,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import type {
  TermsAcceptanceRecord,
  TermsVersionRecord,
} from '../../shared/types/tenant.ts';
import { usePlatform } from '../context/PlatformContext.tsx';
import { ErrorState, LoadingState } from './StateViews.tsx';

interface CurrentTermsPayload {
  required: boolean;
  acceptedCurrent: boolean;
  activeVersion: TermsVersionRecord | null;
  latestAcceptance: TermsAcceptanceRecord | null;
  gpsConsentSeparate: boolean;
}

export function TermsConditionsProfileCard() {
  const { apiClient, activeOrganizationId } = usePlatform();

  const [payload, setPayload] = useState<CurrentTermsPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);

  const loadTerms = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await apiClient.get<CurrentTermsPayload>('/terms/current');
      setPayload(res.data);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'Unable to load Terms & Conditions.',
      );
    } finally {
      setLoading(false);
    }
  }, [apiClient, activeOrganizationId]);

  useEffect(() => {
    void loadTerms();
  }, [loadTerms]);

  const handleDownloadPdf = async () => {
    if (downloading) return;
    setDownloading(true);
    setDownloadError(null);
    try {
      const { blob, fileName } = await apiClient.downloadBlob(
        '/terms/current/pdf',
      );
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download =
        fileName ||
        `M2-Terms-Conditions-${payload?.activeVersion?.versionCode ?? 'current'}.pdf`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) {
      setDownloadError(
        err instanceof Error
          ? err.message
          : 'Unable to download Terms & Conditions PDF.',
      );
    } finally {
      setDownloading(false);
    }
  };

  if (loading) {
    return (
      <section className="m2-blue-card bg-[var(--m2-bg-surface)] border-[1.5px] border-[var(--m2-border-subtle)] rounded-xl p-5">
        <LoadingState label="Loading Terms & Conditions..." rows={2} />
      </section>
    );
  }

  if (error || !payload?.activeVersion) {
    return (
      <section className="m2-blue-card bg-[var(--m2-bg-surface)] border-[1.5px] border-[var(--m2-border-subtle)] rounded-xl p-5">
        <ErrorState
          title="Terms & Conditions unavailable"
          message={error ?? 'No active Terms & Conditions version is published.'}
          onRetry={() => void loadTerms()}
        />
      </section>
    );
  }

  const terms = payload.activeVersion;
  const acceptance = payload.latestAcceptance;

  return (
    <section
      aria-label="Terms and Conditions"
      className="m2-blue-card bg-[var(--m2-bg-surface)] border-[1.5px] border-[var(--m2-border-subtle)] rounded-xl overflow-hidden text-[var(--m2-text-primary)]"
    >
      <div className="m2-gradient-section-header px-5 py-3.5 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 min-w-0">
          <FileText className="w-4 h-4 shrink-0" aria-hidden="true" />
          <div className="min-w-0">
            <h2 className="text-sm sm:text-base font-bold truncate">
              Terms &amp; Conditions
            </h2>
            <p className="text-[11px] opacity-90 truncate">
              Version {terms.versionCode} · Privacy {terms.privacyPolicyVersion} · Location {terms.locationPolicyVersion}
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={() => void handleDownloadPdf()}
          disabled={downloading}
          className="m2-tactile-btn h-8 px-3 text-[11px] font-bold rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-60"
        >
          <Download className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          <span>{downloading ? 'Preparing PDF...' : 'Download PDF'}</span>
        </button>
      </div>

      <div className="p-5 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1 min-w-0 flex-1">
            <h3 className="text-sm font-bold text-[var(--m2-text-primary)]">
              {terms.title}
            </h3>
            {terms.summary ? (
              <p className="text-xs text-[var(--m2-text-secondary)] leading-relaxed">
                {terms.summary}
              </p>
            ) : null}
          </div>

          {payload.acceptedCurrent && acceptance ? (
            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-[var(--m2-surface-success-bg)] border border-[var(--m2-surface-success-border)] text-[var(--m2-status-success)] text-[11px] font-bold shrink-0">
              <CheckCircle2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span>
                Accepted · {new Date(acceptance.acceptedAt).toLocaleDateString()}
              </span>
            </span>
          ) : (
            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-[var(--m2-surface-warning-bg)] border border-[var(--m2-surface-warning-border)] text-[var(--m2-status-warning)] text-[11px] font-bold shrink-0">
              Pending Acceptance
            </span>
          )}
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 text-[11px]">
          <div className="rounded-lg border border-[var(--m2-border-subtle)] bg-[var(--m2-bg-elevated)] px-3 py-2">
            <p className="text-[var(--m2-text-muted)] font-medium">Document Ref</p>
            <p className="font-mono font-semibold text-[var(--m2-text-primary)] mt-0.5 truncate">
              {terms.versionCode}
            </p>
          </div>
          <div className="rounded-lg border border-[var(--m2-border-subtle)] bg-[var(--m2-bg-elevated)] px-3 py-2">
            <p className="text-[var(--m2-text-muted)] font-medium">Accepted Timestamp</p>
            <p className="font-mono font-semibold text-[var(--m2-text-primary)] mt-0.5 truncate">
              {acceptance
                ? new Date(acceptance.acceptedAt).toLocaleString()
                : 'Not yet accepted'}
            </p>
          </div>
          <div className="rounded-lg border border-[var(--m2-border-subtle)] bg-[var(--m2-bg-elevated)] px-3 py-2">
            <p className="text-[var(--m2-text-muted)] font-medium">SHA-256 Integrity</p>
            <p className="font-mono font-semibold text-[var(--m2-text-primary)] mt-0.5 truncate" title={terms.documentHash}>
              {terms.documentHash.slice(0, 18)}...
            </p>
          </div>
        </div>

        <div className="rounded-lg border border-[var(--m2-surface-info-border)] bg-[var(--m2-surface-info-bg)] px-3.5 py-2.5 flex items-start gap-2.5">
          <MapPinOff
            className="w-4 h-4 text-[var(--m2-text-accent)] shrink-0 mt-0.5"
            aria-hidden="true"
          />
          <p className="text-xs text-[var(--m2-text-primary)] leading-relaxed">
            <strong>Separate Location Consent:</strong> Accepting Terms &amp; Conditions does not grant device GPS permission. GPS access is requested separately only inside Attendance &amp; GPS.
          </p>
        </div>

        {downloadError ? (
          <div
            role="alert"
            className="rounded-lg border border-[var(--m2-surface-danger-border)] bg-[var(--m2-surface-danger-bg)] text-[var(--m2-status-danger)] px-3.5 py-2 text-xs font-medium"
          >
            {downloadError}
          </div>
        ) : null}

        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <span className="inline-flex items-center gap-1.5 text-[11px] font-mono text-[var(--m2-text-muted)]">
            <ShieldCheck className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
            <span>Keep a signed PDF copy for your organization records.</span>
          </span>
          <button
            type="button"
            onClick={() => setExpanded((prev) => !prev)}
            data-role-plain="true"
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[var(--m2-border-subtle)] bg-[var(--m2-bg-elevated)] hover:bg-[var(--m2-bg-hover)] text-xs font-semibold text-[var(--m2-text-primary)] cursor-pointer"
          >
            {expanded ? (
              <>
                <ChevronUp className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Hide Full Terms</span>
              </>
            ) : (
              <>
                <ChevronDown className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Read Full Terms ({terms.sections.length} sections)</span>
              </>
            )}
          </button>
        </div>

        {expanded ? (
          <article className="border border-[var(--m2-border-subtle)] bg-[var(--m2-bg-elevated)] rounded-xl divide-y divide-[var(--m2-border-subtle)] max-h-[420px] overflow-y-auto">
            {terms.sections.map((section) => (
              <section key={section.id} className="p-4 space-y-1.5">
                <h4 className="text-sm font-bold text-[var(--m2-text-primary)]">
                  {section.heading}
                </h4>
                <p className="text-xs sm:text-sm text-[var(--m2-text-secondary)] leading-relaxed whitespace-pre-line">
                  {section.body}
                </p>
              </section>
            ))}
          </article>
        ) : null}
      </div>
    </section>
  );
}
