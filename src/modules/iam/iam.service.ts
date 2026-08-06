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
    params: { phone: string; roleId: string; initialPin: string; username?: string },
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

    // Privilege-escalation guard: the caller can't mint an account that ends
    // up with permissions the caller doesn't hold themselves (e.g. a cashier
    // who was granted iam.manage_users creating a full BRANCH_ADMIN).
    await this.assertNotEscalatingToRole(ctx, params.roleId);

    const pinHash = await bcrypt.hash(params.initialPin, 10);

    const user = await this.prisma.user.create({
      data: {
        tenantId: ctx.tenantId,
        phone: params.phone,
        username: params.username,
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

    return {
      id: user.id,
      phone: user.phone,
      username: user.username,
      roleId: params.roleId,
      mustChangePin: true,
    };
  }

  async listStaff(ctx: RequestContext) {
    const assignments = await this.prisma.userRole.findMany({
      where: { branchId: ctx.branchId },
      include: {
        user: {
          select: {
            id: true,
            phone: true,
            username: true,
            isActive: true,
            mustChangePin: true,
            createdAt: true,
          },
        },
        role: { select: { id: true, name: true } },
      },
      orderBy: [{ user: { phone: 'asc' } }],
    });

    return assignments.map((assignment) => ({
      id: assignment.user.id,
      phone: assignment.user.phone,
      username: assignment.user.username,
      isActive: assignment.user.isActive && assignment.isActive,
      mustChangePin: assignment.user.mustChangePin,
      roleId: assignment.role.id,
      roleName: assignment.role.name,
      assignedAt: assignment.createdAt,
    }));
  }

  async updateStaff(ctx: RequestContext, userId: string, params: { isActive?: boolean }) {
    const assignment = await this.prisma.userRole.findFirst({
      where: { userId, branchId: ctx.branchId },
      include: { user: true, role: true },
    });
    if (!assignment) {
      throw new NotFoundException('Staff member not found at this branch');
    }

    if (params.isActive === false && userId === ctx.userId) {
      httpFail(400, 'Cannot deactivate your own account');
    }

    if (params.isActive !== undefined) {
      await this.prisma.$transaction([
        this.prisma.userRole.update({
          where: { id: assignment.id },
          data: { isActive: params.isActive },
        }),
        this.prisma.user.update({
          where: { id: userId },
          data: { isActive: params.isActive },
        }),
        // Deactivating revokes existing sessions: drop all refresh tokens so a
        // fired employee can't keep rotating a still-valid one back into access.
        ...(params.isActive === false
          ? [this.prisma.refreshToken.deleteMany({ where: { userId } })]
          : []),
      ]);
    }

    const updated = await this.prisma.userRole.findFirstOrThrow({
      where: { id: assignment.id },
      include: {
        user: {
          select: {
            id: true,
            phone: true,
            username: true,
            isActive: true,
            mustChangePin: true,
            createdAt: true,
          },
        },
        role: { select: { id: true, name: true } },
      },
    });

    return {
      id: updated.user.id,
      phone: updated.user.phone,
      username: updated.user.username,
      isActive: updated.user.isActive && updated.isActive,
      mustChangePin: updated.user.mustChangePin,
      roleId: updated.role.id,
      roleName: updated.role.name,
      assignedAt: updated.createdAt,
    };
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
    // Nobody edits their own overrides — otherwise anyone with
    // iam.manage_users could grant themselves every permission in the system.
    if (userId === ctx.userId) {
      httpFail(403, 'You cannot change your own permissions');
    }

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

    // Can't grant a permission the caller doesn't hold themselves. Denials
    // (isGranted=false) never escalate, so they're unrestricted.
    if (params.isGranted) {
      const callerPerms = await this.effectivePermissionNames(
        ctx.userId,
        ctx.branchId,
        ctx.roleId,
      );
      if (!callerPerms.has(permission!.name)) {
        httpFail(403, `Cannot grant a permission you don't hold yourself: ${permission!.name}`);
      }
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

  // ---------------------------------------------------------------------
  // Privilege-escalation helpers
  // ---------------------------------------------------------------------

  /// A user's effective permissions at a branch: their role's defaults, then
  /// their per-branch overrides applied on top. Mirrors AuthService.me so the
  /// escalation checks reason about exactly what the caller can actually do.
  private async effectivePermissionNames(
    userId: string,
    branchId: string,
    roleId: string,
  ): Promise<Set<string>> {
    const rolePermissions = await this.prisma.rolePermission.findMany({
      where: { roleId },
      include: { permission: true },
    });
    const granted = new Set(rolePermissions.map((rp) => rp.permission.name));

    const overrides = await this.prisma.userPermissionOverride.findMany({
      where: { userId, branchId },
      include: { permission: true },
    });
    for (const override of overrides) {
      if (override.isGranted) granted.add(override.permission.name);
      else granted.delete(override.permission.name);
    }
    return granted;
  }

  /// Refuse to assign a role whose default permission set isn't fully covered
  /// by the caller's own effective permissions.
  private async assertNotEscalatingToRole(ctx: RequestContext, roleId: string): Promise<void> {
    const callerPerms = await this.effectivePermissionNames(
      ctx.userId,
      ctx.branchId,
      ctx.roleId,
    );
    const targetRolePerms = await this.prisma.rolePermission.findMany({
      where: { roleId },
      include: { permission: true },
    });
    const escalating = targetRolePerms
      .map((rp) => rp.permission.name)
      .filter((name) => !callerPerms.has(name));
    if (escalating.length > 0) {
      httpFail(
        403,
        `Cannot assign a role granting permissions you don't hold yourself: ${escalating.join(', ')}`,
      );
    }
  }
}
