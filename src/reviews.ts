import type { Changes } from './changes.js';

/** Bounded model findings, with source identity supplied by the worker rather than the model. */
export interface ReviewFindings {
  verdict: 'changes_requested' | 'no_findings' | 'inconclusive';
  summary: string;
  findings: Array<{ severity: 'high' | 'medium' | 'low'; file: string; line: number | null; description: string }>;
  limitations: string[];
}
export interface Review extends ReviewFindings {
  sourceTaskId: string;
  sourceExecutionId: string;
  scope: 'saved_diff';
  incomplete: boolean;
}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
function object(value: unknown, keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some((key) => !keys.includes(key))) throw new Error('Invalid review fields');
  return value as Record<string, unknown>;
}
function text(value: unknown, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') || Buffer.byteLength(value) > max) throw new Error('Invalid review text');
  return value;
}
export function parseFindings(value: unknown): ReviewFindings {
  const item = object(value, ['verdict', 'summary', 'findings', 'limitations']);
  if (!['changes_requested', 'no_findings', 'inconclusive'].includes(item.verdict as string) ||
      !Array.isArray(item.findings) || item.findings.length > 8 || !Array.isArray(item.limitations) || item.limitations.length > 8) throw new Error('Invalid review');
  const findings = item.findings.map((value): ReviewFindings['findings'][number] => {
    const finding = object(value, ['severity', 'file', 'line', 'description']);
    if (!['high', 'medium', 'low'].includes(finding.severity as string) ||
        !(finding.line === null || (Number.isSafeInteger(finding.line) && (finding.line as number) > 0))) throw new Error('Invalid finding');
    return { severity: finding.severity as 'high' | 'medium' | 'low', file: text(finding.file, 512),
      line: finding.line as number | null, description: text(finding.description, 1024) };
  });
  if ((item.verdict === 'changes_requested' && !findings.length) || (item.verdict === 'no_findings' && findings.length)) throw new Error('Verdict contradicts findings');
  return { verdict: item.verdict as ReviewFindings['verdict'], summary: text(item.summary, 2048), findings,
    limitations: item.limitations.map((value) => text(value, 512)) };
}
export function parseReview(value: unknown): Review {
  if (Buffer.byteLength(JSON.stringify(value) ?? '') > 16384) throw new Error('Review exceeds 16384 bytes');
  const item = object(value, ['sourceTaskId', 'sourceExecutionId', 'scope', 'incomplete', 'verdict', 'summary', 'findings', 'limitations']);
  if (typeof item.sourceTaskId !== 'string' || !uuid.test(item.sourceTaskId) || typeof item.sourceExecutionId !== 'string' ||
      !uuid.test(item.sourceExecutionId) || item.scope !== 'saved_diff' || typeof item.incomplete !== 'boolean') throw new Error('Invalid review source');
  const findings = parseFindings({ verdict: item.verdict, summary: item.summary, findings: item.findings, limitations: item.limitations });
  if (item.incomplete && findings.verdict === 'no_findings') throw new Error('Incomplete evidence cannot receive a no-findings verdict');
  return { sourceTaskId: item.sourceTaskId, sourceExecutionId: item.sourceExecutionId, scope: 'saved_diff', incomplete: item.incomplete, ...findings };
}

/** Binary notices are not reviewable code, even if the preview fits the byte limit. */
export function reviewIncomplete(changes: Changes): boolean {
  return changes.truncated || !changes.patch.trim() || /^(Binary files .* differ|GIT binary patch)$/m.test(changes.patch);
}
