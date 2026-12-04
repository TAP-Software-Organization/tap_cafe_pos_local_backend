import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PrismaService } from '../prisma/prisma.service';
import { PERMISSION_KEY } from '../decorators/require-permission.decorator';
import { RequestContext } from '../types/request-context';

/// Whether this person holds this permission in this branch — override
/// first, then any active role.
///
/// The guard's own question, taken out so a service can ask it too: some
/// rules depend on who is asking only past a point (a cashier cancels an
/// order the kitchen got a minute ago; an hour later, only a branch admin).
export async function hasPermission(
  prisma: PrismaService,
  ctx: RequestContext,
  permissionName: string,
): Promise<boolean> {
  const permission = await prisma.permission.findUnique({
    where: { name: permissionName },
  });
  if (!permission) return false;

  const override = await prisma.userPermissionOverride.findUnique({
    where: {
      userId_branchId_permissionId: {
        userId: ctx.userId,
        branchId: ctx.branchId,
        permissionId: permission.id,
      },
    },
  });
  if (override) return override.isGranted;

  const roleGrant = await prisma.userRole.findFirst({
    where: {
      userId: ctx.userId,
      isActive: true,
      role: {
        isActive: true,
        rolePermissions: { some: { permissionId: permission.id } },
      },
      // A role assigned to this branch, or a company-scope role (no branch)
      // for this branch's tenant — the tenant owner running one of their
      // branches. Matches the login scoping in AuthService.
      OR: [
        { branchId: ctx.branchId },
        { branchId: null, tenantId: ctx.tenantId },
      ],
    },
  });
  return !!roleGrant;
}

/// In-process equivalent of remote's PermissionGuard — same role-defaults ->
/// user_permission_overrides resolution, but a direct Prisma query instead
/// of an RPC round trip to an iam microservice (there's only one process
/// here). Runs after AuthGuard.
@Injectable()
export class PermissionGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly prisma: PrismaService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const required = this.reflector.get<string[] | string | undefined>(
      PERMISSION_KEY,
      context.getHandler(),
    );
    const permissions = typeof required === 'string' ? [required] : (required ?? []);

    if (permissions.length === 0) {
      return true;
    }

    const request = context.switchToHttp().getRequest();
    const ctx: RequestContext = request.context;

    for (const permission of permissions) {
      if (await hasPermission(this.prisma, ctx, permission)) return true;
    }
    throw new ForbiddenException(`Missing permission: ${permissions.join(' or ')}`);
  }
}
