import { BadRequestException, ForbiddenException } from '@nestjs/common';
import type { RequestContext } from '../../common/types/request-context';

export type ScopeBranch = { id: string; name: string; timezone: string; dayStartMinutes?: number | null };

/**
 * What one request of «Бухгалтерия» on the box looks at: always this box's
 * branch. The cloud's copy (apps/gateway/src/modules/accounting/
 * accounting-scope.ts) also knows a company owner looking at the whole
 * company; the box serves one branch, and company-wide rows are the owner's,
 * kept in the cabinet (sync contract R11) — so `isCompany` is always false
 * here and the shared code takes the branch-staff path.
 */
export type AccountingScope = {
  tenantId: string;
  isCompany: boolean;
  branchId: string | null;
  branches: ScopeBranch[];
  branchIds: string[];
  tz: string;
  dayStart?: number;
};

export const DEFAULT_TZ = 'Asia/Ashgabat';

export function scopeOf(ctx: RequestContext, branch: ScopeBranch | null): AccountingScope {
  if (!ctx.tenantId || !branch || branch.id !== ctx.branchId) throw new ForbiddenException('Accounting belongs to this branch');
  const d = branch.dayStartMinutes ?? 0;
  return {
    tenantId: ctx.tenantId,
    isCompany: false,
    branchId: branch.id,
    branches: [branch],
    branchIds: [branch.id],
    tz: branch.timezone || DEFAULT_TZ,
    dayStart: Number.isInteger(d) && d > 0 && d <= 720 ? d : 0,
  };
}

/** Same as the cloud's: the branch a new row goes to. On the box — this branch only. */
export function branchForWrite(scope: AccountingScope, asked: string | null | undefined): string | null {
  const target = asked === undefined ? scope.branchId : asked;
  if (target === null) {
    if (!scope.isCompany) throw new ForbiddenException('Only the company owner records company-wide expenses');
    return null;
  }
  if (!scope.branches.some((b) => b.id === target)) throw new BadRequestException('Unknown branch');
  return target;
}

/** May this person see or change a row of that branch (null — company-wide)? */
export function canTouch(scope: AccountingScope, rowBranchId: string | null): boolean {
  if (scope.isCompany) return rowBranchId === null || scope.branches.some((b) => b.id === rowBranchId);
  return rowBranchId !== null && rowBranchId === scope.branchId;
}
