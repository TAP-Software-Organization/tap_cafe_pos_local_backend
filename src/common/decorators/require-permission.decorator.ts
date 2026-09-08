import { SetMetadata } from '@nestjs/common';

export const PERMISSION_KEY = 'permission';

/// Guards a route behind a permission. Several may be named, and any one of
/// them opens the route: the station list is read both by the admin managing
/// printers (`menu.manage`) and by a kitchen screen picking which station it
/// is (`kitchen.view`), and those are different jobs, not one permission.
export const RequirePermission = (...permissions: string[]) =>
  SetMetadata(PERMISSION_KEY, permissions);
