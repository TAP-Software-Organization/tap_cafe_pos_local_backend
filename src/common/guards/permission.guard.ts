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
    const requiredPermission = this.reflector.get<string | undefined>(
      PERMISSION_KEY,
      context.getHandler(),
    );

    if (!requiredPermission) {
      return true;
    }

    const request = context.switchToHttp().getRequest();
    const ctx: RequestContext = request.context;

    const granted = await this.checkPermission(ctx, requiredPermission);
    if (!granted) {
      throw new ForbiddenException(`Missing permission: ${requiredPermission}`);
    }
    return true;
  }

  private async checkPermission(
    ctx: RequestContext,
    permissionName: string,
  ): Promise<boolean> {
    const permission = await this.prisma.permission.findUnique({
      where: { name: permissionName },
    });
    if (!permission) return false;

    const override = await this.prisma.userPermissionOverride.findUnique({
      where: {
        userId_branchId_permissionId: {
          userId: ctx.userId,
          branchId: ctx.branchId,
          permissionId: permission.id,
        },
      },
    });
    if (override) return override.isGranted;

    const roleGrant = await this.prisma.userRole.findFirst({
      where: {
        userId: ctx.userId,
        branchId: ctx.branchId,
        isActive: true,
        role: {
          isActive: true,
          rolePermissions: { some: { permissionId: permission.id } },
        },
      },
    });
    return !!roleGrant;
  }
}
