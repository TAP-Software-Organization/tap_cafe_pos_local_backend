import { ConflictException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { PrismaService } from '../../common/prisma/prisma.service';
import { httpFail } from '../../common/utils/http-fail';
import { RequestContext } from '../../common/types/request-context';
import { SyncClientService } from '../sync/sync-client.service';

/** The staff-manager permission: a role carrying it can hand out roles. */
export const STAFF_MANAGER_PERMISSION = 'iam.manage_users';

/**
 * What of `rolePermissions` the caller does not hold, when the role manages
 * staff; [] for any other role (8 Dec 2026, the same rule as the cloud's).
 *
 * A role that manages staff is handed out only by someone who holds every
 * permission it carries — otherwise a cashier given iam.manage_users mints a
 * branch admin. Any other role, by anyone who manages staff: a branch admin
 * hires cooks and cashiers without having to take orders themselves. Until
 * then every role was held to the full rule, and a branch admin, who takes no
 * payments, could not hire a cashier.
 */
export function permissionsBeyondCaller(rolePermissions: string[], callerPermissions: Set<string>): string[] {
  if (!rolePermissions.includes(STAFF_MANAGER_PERMISSION)) return [];
  return rolePermissions.filter((p) => !callerPermissions.has(p));
}

@Injectable()
export class IamService {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly syncClient?: SyncClientService,
  ) {}

  /// Phones are unique across every cafe. The box checks its own people, and
  /// asks the cloud about everyone else when it can reach it (see
  /// SyncClientService.phoneFreeInCloud).
  private async assertPhoneFree(phone: string, userId?: string): Promise<void> {
    const taken = await this.prisma.user.findUnique({ where: { phone }, select: { id: true } });
    if (taken && taken.id !== userId) {
      throw new ConflictException('Phone already belongs to an existing account');
    }
    if ((await this.syncClient?.phoneFreeInCloud(phone, userId)) === false) {
      throw new ConflictException('Phone already belongs to an existing account');
    }
  }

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
    await this.assertPhoneFree(params.phone);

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
            pinHash: true,
            passwordHash: true,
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
      // Whether each way in is set; the hashes themselves never leave the box.
      hasPin: !!assignment.user.pinHash,
      hasPassword: !!assignment.user.passwordHash,
      roleId: assignment.role.id,
      roleName: assignment.role.name,
      assignedAt: assignment.createdAt,
    }));
  }

  /// Everything a manager can change about someone already on the staff:
  /// the name on the floor, the phone they sign in with, the role they work
  /// under, a forgotten PIN, and whether the account is live at all.
  ///
  /// It used to take `isActive` and nothing else, so a misspelt name or a new
  /// number meant deactivating the person and inviting them again under a
  /// second account — and the orders, shifts and takings stayed behind on the
  /// first one. One account per person is worth keeping, so the account is
  /// edited rather than replaced.
  async updateStaff(
    ctx: RequestContext,
    userId: string,
    params: {
      isActive?: boolean;
      username?: string;
      phone?: string;
      roleId?: string;
      newPin?: string;
      newPassword?: string;
    },
  ) {
    const assignment = await this.prisma.userRole.findFirst({
      where: { userId, branchId: ctx.branchId },
      include: { user: true, role: true },
    });
    if (!assignment) {
      throw new NotFoundException('Staff member not found at this branch');
    }

    const isSelf = userId === ctx.userId;
    if (params.isActive === false && isSelf) {
      httpFail(400, 'Cannot deactivate your own account');
    }
    // The same lock-out by another door: moving yourself to a role without
    // iam.manage_users leaves the branch with nobody who can move you back.
    if (params.roleId !== undefined && params.roleId !== assignment.roleId && isSelf) {
      httpFail(400, 'Cannot change your own role');
    }

    // Whoever manages staff is managed only by someone who holds all they
    // hold: a cashier given iam.manage_users must not reset the admin's PIN.
    const touchesAccess =
      params.isActive !== undefined ||
      (params.roleId !== undefined && params.roleId !== assignment.roleId) ||
      (params.phone !== undefined && params.phone !== assignment.user.phone) ||
      params.newPin !== undefined ||
      params.newPassword !== undefined;
    if (touchesAccess && !isSelf) {
      await this.assertNotEscalatingToRole(ctx, assignment.roleId);
    }

    const userData: Prisma.UserUpdateInput = {};

    if (params.username !== undefined) {
      const name = params.username.trim();
      userData.username = name.length > 0 ? name : null;
    }

    if (params.phone !== undefined && params.phone !== assignment.user.phone) {
      await this.assertPhoneFree(params.phone, userId);
      userData.phone = params.phone;
    }

    if (params.newPassword !== undefined) {
      // For the admin sign-in on the till and in the cabinet. The user row
      // syncs, so the cloud takes the same password at the next push.
      userData.passwordHash = await bcrypt.hash(params.newPassword, 10);
    }

    if (params.newPin !== undefined) {
      // A PIN set by somebody else is a way in, not a password: the person is
      // asked for their own at the next sign-in, the same as a new hire.
      userData.pinHash = await bcrypt.hash(params.newPin, 10);
      userData.mustChangePin = true;
    }

    if (params.roleId !== undefined && params.roleId !== assignment.roleId) {
      const role = await this.prisma.role.findUnique({ where: { id: params.roleId } });
      if (!role || !role.isActive) {
        httpFail(404, 'Role not found');
      }
      if (role!.scope !== 'BRANCH') {
        httpFail(400, 'Only BRANCH-scoped roles can be assigned on a local install');
      }
      // Same guard as the invite: nobody hands out more than they hold.
      await this.assertNotEscalatingToRole(ctx, params.roleId);
    }

    if (params.isActive !== undefined) {
      userData.isActive = params.isActive;
    }

    const roleChanged = params.roleId !== undefined && params.roleId !== assignment.roleId;

    if (Object.keys(userData).length > 0 || params.isActive !== undefined || roleChanged) {
      await this.prisma.$transaction([
        this.prisma.userRole.update({
          where: { id: assignment.id },
          data: {
            ...(params.isActive !== undefined ? { isActive: params.isActive } : {}),
            ...(roleChanged ? { roleId: params.roleId! } : {}),
          },
        }),
        ...(Object.keys(userData).length > 0
          ? [this.prisma.user.update({ where: { id: userId }, data: userData })]
          : []),
        // Deactivating revokes existing sessions: drop all refresh tokens so a
        // fired employee can't keep rotating a still-valid one back into access.
        // A new PIN, a new phone or a new role do the same, for the same
        // reason: whoever is signed in got there under the old ones.
        ...(params.isActive === false ||
        params.newPin !== undefined ||
        params.newPassword !== undefined ||
        userData.phone !== undefined ||
        roleChanged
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
            pinHash: true,
            passwordHash: true,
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
      // Whether each way in is set; the hashes themselves never leave the box.
      hasPin: !!updated.user.pinHash,
      hasPassword: !!updated.user.passwordHash,
      roleId: updated.role.id,
      roleName: updated.role.name,
      assignedAt: updated.createdAt,
    };
  }

  /// Take someone off the staff for good.
  ///
  /// Only ever for an account that has done nothing: the moment a person has
  /// closed a bill, worked a shift or taken a payment, their id is the author
  /// of those rows and the history is read through it. Deleting them then
  /// would either break the chain or quietly blank out who served the table,
  /// so it is refused and the account is deactivated instead — the account
  /// stops working either way, and the books still say who did what.
  ///
  /// It is the mistyped invite this is for: the wrong phone, the person who
  /// never turned up.
  async removeStaff(ctx: RequestContext, userId: string) {
    const assignment = await this.prisma.userRole.findFirst({
      where: { userId, branchId: ctx.branchId },
      select: { id: true },
    });
    if (!assignment) {
      throw new NotFoundException('Staff member not found at this branch');
    }
    if (userId === ctx.userId) {
      httpFail(400, 'Cannot delete your own account');
    }

    const [orders, shiftsOpened, shiftsClosed, payments] = await Promise.all([
      this.prisma.order.count({
        where: {
          OR: [{ createdBy: userId }, { servedBy: userId }, { cancelledBy: userId }],
        },
      }),
      this.prisma.shift.count({ where: { openedBy: userId } }),
      this.prisma.shift.count({ where: { closedBy: userId } }),
      this.prisma.orderPayment.count({ where: { createdBy: userId } }),
    ]);

    if (orders + shiftsOpened + shiftsClosed + payments > 0) {
      throw new ConflictException(
        'This person already has orders, shifts or payments behind them. Deactivate the account instead of deleting it.',
      );
    }

    try {
      await this.prisma.user.delete({ where: { id: userId } });
    } catch (error) {
      // Something else in the database still points at them — a reservation,
      // a stock document, an audit line. Same answer as above: the history
      // wins, and the account is deactivated rather than removed.
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        (error.code === 'P2003' || error.code === 'P2014')
      ) {
        throw new ConflictException(
          'This account is referenced elsewhere. Deactivate it instead of deleting it.',
        );
      }
      throw error;
    }

    return { id: userId, deleted: true };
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

  /// Refuse to assign (or touch someone holding) a staff-managing role whose
  /// permissions the caller doesn't fully hold — see permissionsBeyondCaller.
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
    const escalating = permissionsBeyondCaller(
      targetRolePerms.map((rp) => rp.permission.name),
      callerPerms,
    );
    if (escalating.length > 0) {
      httpFail(
        403,
        `Cannot assign a role granting permissions you don't hold yourself: ${escalating.join(', ')}`,
      );
    }
  }
}
