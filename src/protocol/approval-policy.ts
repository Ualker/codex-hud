import { asRecord } from './rollout-record.js';

export type ApprovalPolicy = 'untrusted' | 'on-failure' | 'on-request' | 'never' | 'unknown' | {
  granular: {
    sandbox_approval: boolean;
    rules: boolean;
    mcp_elicitations: boolean;
    request_permissions: boolean;
    skill_approval: boolean;
  };
};

/** An explicitly unknown variant supersedes older permission evidence. */
export function readApprovalPolicy(value: unknown): ApprovalPolicy | undefined {
  if (value === undefined || value === null) return undefined;
  if (value === 'untrusted' || value === 'on-failure' || value === 'on-request' || value === 'never') return value;
  const granular = asRecord(asRecord(value)?.granular);
  if (!granular ||
      typeof granular.sandbox_approval !== 'boolean' || typeof granular.rules !== 'boolean' ||
      typeof granular.mcp_elicitations !== 'boolean' ||
      (granular.request_permissions !== undefined && typeof granular.request_permissions !== 'boolean') ||
      (granular.skill_approval !== undefined && typeof granular.skill_approval !== 'boolean')) return 'unknown';
  return { granular: {
    sandbox_approval: granular.sandbox_approval,
    rules: granular.rules,
    mcp_elicitations: granular.mcp_elicitations,
    request_permissions: granular.request_permissions ?? false,
    skill_approval: granular.skill_approval ?? false,
  } };
}
