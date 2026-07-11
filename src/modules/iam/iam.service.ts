import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { PrismaService } from '../../common/prisma/prisma.service';
import { httpFail } from '../../common/utils/http-fail';
import { RequestContext } from '../../common/types/request-context';

@Injectable()
export class IamService {
  constructor(private readonly prisma: PrismaService) {}

  listPermissions() {
    return this.prisma.permission.findMany({
      select: { id: true, name: true, groupName: true },
      orderBy: [{ groupName: 'asc' }, { name: 'asc' }],
    });
  }

  async listRoles() {
    const roles = await this.prisma.role.findMany({
      where: { isActive: true },
      include: { rolePermissions: { include: { permission: true } } },
      orderBy: { name: 'asc' },
    });
    return roles.map((role) => ({
      id: role.id,
      name: role.name,
      scope: role.scope,
      permissions: role.rolePermissions.map((rp) => rp.permission.name),
    }));
  }

  /// A local install serves exactly one branch, so unlike remote's
  /// staff/invite there's no branchId in the request body — the new user's
  /// UserRole is always scoped to the caller's own branch.
  async inviteStaff(
    ctx: RequestContext,
    params: { phone: string; roleId: string; initialPin: string },
  ) {
    const existing = await this.prisma.user.findUnique({ where: { phone: params.phone } });
    if (existing) {
      throw new ConflictException('Phone already belongs to an existing account');
    }

    const role = await this.prisma.role.findUnique({ where: { id: params.roleId } });
    if (!role || !role.isActive) {
      httpFail(404, 'Role not found');
    }
    if (role!.scope !== 'BRANCH') {
      httpFail(400, 'Only BRANCH-scoped roles can be assigned on a local install');
    }

    const pinHash = await bcrypt.hash(params.initialPin, 10);

    const user = await this.prisma.user.create({
      data: {
        tenantId: ctx.tenantId,
        phone: params.phone,
        pinHash,
        mustChangePin: true,
      },
    });

    await this.prisma.userRole.create({
      data: {
        userId: user.id,
        roleId: params.roleId,
        tenantId: ctx.tenantId,
        branchId: ctx.branchId,
        assignedBy: ctx.userId,
      },
    });

    return { id: user.id, phone: user.phone, roleId: params.roleId, mustChangePin: true };
  }

  async listPermissionOverrides(ctx: RequestContext, userId: string) {
    const overrides = await this.prisma.userPermissionOverride.findMany({
      where: { userId, branchId: ctx.branchId },
      include: { permission: true },
    });
    return overrides.map((o) => ({
      id: o.id,
      userId: o.userId,
      branchId: o.branchId,
      permissionId: o.permissionId,
      permissionName: o.permission.name,
      isGranted: o.isGranted,
      grantedBy: o.grantedBy,
      createdAt: o.createdAt,
    }));
  }

  async upsertPermissionOverride(
    ctx: RequestContext,
    userId: string,
    params: { permissionId: string; isGranted: boolean },
  ) {
    const targetRole = await this.prisma.userRole.findFirst({
      where: { userId, branchId: ctx.branchId, isActive: true },
    });
    if (!targetRole) {
      httpFail(400, 'Target user has no active role at this branch');
    }

    const permission = await this.prisma.permission.findUnique({
      where: { id: params.permissionId },
    });
    if (!permission) {
      throw new NotFoundException('Permission not found');
    }

    return this.prisma.userPermissionOverride.upsert({
      where: {
        userId_branchId_permissionId: {
          userId,
          branchId: ctx.branchId,
          permissionId: params.permissionId,
        },
      },
      update: { isGranted: params.isGranted, grantedBy: ctx.userId },
      create: {
        userId,
        branchId: ctx.branchId,
        permissionId: params.permissionId,
        isGranted: params.isGranted,
        grantedBy: ctx.userId,
      },
    });
  }

  async clearPermissionOverride(ctx: RequestContext, userId: string, permissionId: string) {
    const key = {
      userId_branchId_permissionId: {
        userId,
        branchId: ctx.branchId,
        permissionId,
      },
    };
    const existing = await this.prisma.userPermissionOverride.findUnique({ where: key });
    if (!existing) {
      throw new NotFoundException('Override not found');
    }
    await this.prisma.userPermissionOverride.delete({ where: key });
    return { cleared: true };
  }
}
