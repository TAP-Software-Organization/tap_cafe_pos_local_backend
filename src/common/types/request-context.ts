/// What AuthGuard attaches to the request after verifying a JWT. A local
/// install only ever serves one tenant/branch, but tenantId/branchId are
/// kept explicit (rather than reading a global singleton) so this type stays
/// wire-compatible with remote's TenantContext for whenever sync starts.
export interface RequestContext {
  userId: string;
  tenantId: string;
  branchId: string;
  roleId: string;
  /// Which binding of this box the session belongs to. Absent on a box that
  /// has never been bound through the app, and on tokens minted before this
  /// existed — both are let through, because there is nothing to disagree
  /// with. The first bind after that settles it for good.
  bnd?: string;
  /// Откуда пришёл запрос — для журнала действий: заголовок `X-Device`, если
  /// приложение его шлёт, иначе адрес устройства в сети кафе. Не из токена:
  /// AuthGuard ставит его на каждый запрос.
  device?: string;
}
