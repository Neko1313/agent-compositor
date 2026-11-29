import type { ToolApprovalReview } from '@agent-compositor/tools';

const MAX_DOCUMENT_BYTES = 64 * 1024;
const MAX_SUMMARY_LENGTH = 160;
const invalidSummary = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;
const invalidDocument = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069\p{Cs}]/u;

export function readToolApprovalReview(value: unknown): ToolApprovalReview | undefined {
  if (!value || typeof value !== 'object') return;
  const { summary, document } = value as Partial<ToolApprovalReview>;
  if (typeof summary !== 'string' || summary.length > MAX_SUMMARY_LENGTH || !summary.trim() || invalidSummary.test(summary)) return;
  if (typeof document !== 'string' || document.length > MAX_DOCUMENT_BYTES || !document.trim() ||
      invalidDocument.test(document) || Buffer.byteLength(document) > MAX_DOCUMENT_BYTES) return;
  return { summary, document };
}
