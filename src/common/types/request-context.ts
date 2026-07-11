/// What AuthGuard attaches to the request after verifying a JWT. A local
/// install only ever serves one tenant/branch, but tenantId/branchId are
/// kept explicit (rather than reading a global singleton) so this type stays
/// wire-compatible with remote's TenantContext for whenever sync starts.
export interface RequestContext {
  userId: string;
  tenantId: string;
  branchId: string;
  roleId: string;
}
