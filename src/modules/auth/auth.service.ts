import { Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcrypt';
import { randomBytes, createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import dayjs from 'dayjs';
import { PrismaService } from '../../common/prisma/prisma.service';
import { RequestContext } from '../../common/types/request-context';
import { readBoxBinding } from '../../common/box-binding';

export interface TokenPair {
  accessToken: string;
  refreshToken: string;
}

@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jwtService: JwtService,
    private readonly config: ConfigService,
  ) {}

  async login(phone: string, password: string): Promise<TokenPair & { mustChangePin: boolean }> {
    const user = await this.prisma.user.findUnique({ where: { phone } });
    if (!user || !user.isActive || !user.passwordHash) {
      throw new UnauthorizedException('Invalid phone or password');
    }
    const valid = await bcrypt.compare(password, user.passwordHash);
    if (!valid) {
      throw new UnauthorizedException('Invalid phone or password');
    }
    return this.issueTokensForUser(user.id);
  }

  async pinLogin(phone: string, pin: string): Promise<TokenPair & { mustChangePin: boolean }> {
    const user = await this.prisma.user.findUnique({ where: { phone } });
    if (!user || !user.isActive || !user.pinHash) {
      throw new UnauthorizedException('Invalid phone or PIN');
    }
    const valid = await bcrypt.compare(pin, user.pinHash);
    if (!valid) {
      throw new UnauthorizedException('Invalid phone or PIN');
    }
    return this.issueTokensForUser(user.id);
  }

  /// Обменять refresh-токен на новую пару.
  ///
  /// Старая строка не удаляется, а помечается `replacedAt`, и до своего
  /// исходного срока её можно предъявить ещё раз.
  ///
  /// Так было не всегда: токен был строго одноразовым и удалялся в тот же
  /// миг, как находился. Ответ при этом мог не доехать — а он не доезжает
  /// ровно тогда, когда официант выходит из зоны Wi-Fi посреди запроса. На
  /// телефоне оставался токен, которого на сервере уже нет; вернувшись, он
  /// предъявлял его, получал 401, и приложение чистило сессию. Официант
  /// входил PIN-ом заново, хотя его никто не разлогинивал.
  ///
  /// Чем платим: в течение остатка срока по старому токену всё ещё можно
  /// получить сессию. Это коробка в кафе, за своим роутером, вход по PIN —
  /// и цена выбора «переподписать того, кто не дослышал ответ» против
  /// «выкидывать официанта в середине смены» здесь очевидна. Срок не
  /// растягивается: строка живёт не дольше своего `expiresAt`.
  async refresh(refreshToken: string): Promise<TokenPair> {
    const tokenHash = this.hashToken(refreshToken);
    const stored = await this.prisma.refreshToken.findUnique({
      where: { tokenHash },
    });
    if (!stored || stored.expiresAt < new Date()) {
      throw new UnauthorizedException('Refresh token invalid or expired');
    }

    // Пометка, а не удаление. Второе предъявление той же строки читается
    // как «клиент не получил прошлый ответ», и он получает следующую пару.
    //
    // Срок заменённой строки ужимается до запаса: иначе каждая выдача
    // оставляла бы за собой строку на тридцать дней, а телефон обновляется
    // раз в пятнадцать минут. Ужимаем, а не продлеваем — если до конца
    // исходного срока осталось меньше запаса, берём меньшее.
    if (!stored.replacedAt) {
      const now = new Date();
      const graceEnds = dayjs(now).add(this.graceHours(), 'hour').toDate();
      await this.prisma.refreshToken.update({
        where: { id: stored.id },
        data: {
          replacedAt: now,
          expiresAt: graceEnds < stored.expiresAt ? graceEnds : stored.expiresAt,
        },
      });
    }

    const { mustChangePin: _unused, ...tokens } = await this.issueTokensForUser(stored.userId);
    return tokens;
  }

  /// Lets a PIN user rotate their own PIN — the only way mustChangePin (set
  /// on invite) ever gets cleared, so a first-login prompt has something to
  /// call. Requires the current PIN so a stolen access token alone can't
  /// lock the real user out.
  async changePin(ctx: RequestContext, currentPin: string, newPin: string): Promise<void> {
    const user = await this.prisma.user.findUnique({ where: { id: ctx.userId } });
    if (!user || !user.isActive || !user.pinHash) {
      throw new UnauthorizedException('PIN login is not enabled for this account');
    }
    const valid = await bcrypt.compare(currentPin, user.pinHash);
    if (!valid) {
      throw new UnauthorizedException('Current PIN is incorrect');
    }
    if (currentPin === newPin) {
      throw new UnauthorizedException('New PIN must be different from the current one');
    }
    const pinHash = await bcrypt.hash(newPin, 10);
    await this.prisma.user.update({
      where: { id: user.id },
      data: { pinHash, mustChangePin: false },
    });
  }

  async me(ctx: RequestContext) {
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: ctx.userId },
    });
    const permissions = await this.effectivePermissions(ctx);
    const role = await this.prisma.role.findUniqueOrThrow({
      where: { id: ctx.roleId },
      select: { id: true, name: true },
    });
    return {
      id: user.id,
      phone: user.phone,
      username: user.username,
      mustChangePin: user.mustChangePin,
      roleId: ctx.roleId,
      roleName: role.name,
      branchId: ctx.branchId,
      permissions,
    };
  }

  private async effectivePermissions(ctx: RequestContext): Promise<string[]> {
    const rolePermissions = await this.prisma.rolePermission.findMany({
      where: { roleId: ctx.roleId },
      include: { permission: true },
    });
    const granted = new Set(rolePermissions.map((rp) => rp.permission.name));

    const overrides = await this.prisma.userPermissionOverride.findMany({
      where: { userId: ctx.userId, branchId: ctx.branchId },
      include: { permission: true },
    });
    for (const override of overrides) {
      if (override.isGranted) {
        granted.add(override.permission.name);
      } else {
        granted.delete(override.permission.name);
      }
    }
    return [...granted];
  }

  /// A local install only ever serves one branch — the one it is provisioned
  /// for. Two kinds of login are accepted for it:
  ///   - a BRANCH-scope role assigned to this very branch (cashier, waiter,
  ///     branch admin), used directly; and
  ///   - a COMPANY-scope role (the tenant owner/admin) for the tenant that
  ///     owns this branch — scoped down to this branch on the way in, so an
  ///     owner can run any of their branches' tills without a per-branch user.
  private async issueTokensForUser(
    userId: string,
  ): Promise<TokenPair & { mustChangePin: boolean }> {
    const roles = await this.prisma.userRole.findMany({
      where: { userId, isActive: true, role: { isActive: true } },
      orderBy: { createdAt: 'asc' },
    });

    const localBranchId = this.localBranchId();
    const branch = localBranchId
      ? await this.prisma.branch.findUnique({
          where: { id: localBranchId },
          select: { tenantId: true },
        })
      : null;

    // Prefer a role assigned to this exact branch; otherwise accept a
    // company-scope role for this branch's tenant and scope it to the branch.
    const branchRole = roles.find((r) => r.branchId && r.branchId === localBranchId);
    const companyRole = roles.find(
      (r) => !r.branchId && r.tenantId && branch && r.tenantId === branch.tenantId,
    );
    const chosen = branchRole ?? companyRole;

    if (!chosen || !chosen.tenantId) {
      throw new UnauthorizedException('User has no active role for this branch');
    }
    const effectiveBranchId = chosen.branchId ?? localBranchId;
    if (!effectiveBranchId) {
      throw new UnauthorizedException('User has no active role for this branch');
    }

    const payload: RequestContext = {
      userId,
      tenantId: chosen.tenantId,
      branchId: effectiveBranchId,
      roleId: chosen.roleId,
      // Stamped with the binding this session belongs to, so that binding
      // the box to a cafe ends it.
      ...(readBoxBinding().bindingId ? { bnd: readBoxBinding().bindingId! } : {}),
    };

    const accessToken = await this.jwtService.signAsync(payload);
    const refreshToken = await this.issueRefreshToken(userId);
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId } });

    return { accessToken, refreshToken, mustChangePin: user.mustChangePin };
  }

  /// The branch this box is provisioned for. A box provisioned through the app
  /// keeps it in sync-config.json (which overrides env); otherwise it comes
  /// from SYNC_BRANCH_ID. Same resolution the sync client uses.
  private localBranchId(): string | null {
    return readBoxBinding().branchId ?? process.env.SYNC_BRANCH_ID ?? null;
  }

  /// Сколько заменённый токен ещё принимается. Запас на потерянный ответ,
  /// не второй срок жизни: двух суток хватает на смену и ночь между ними.
  private graceHours(): number {
    return Number(this.config.get('REFRESH_GRACE_HOURS', '48'));
  }

  private async issueRefreshToken(userId: string): Promise<string> {
    const raw = randomBytes(48).toString('hex');
    const tokenHash = this.hashToken(raw);
    const days = Number(this.config.get('JWT_REFRESH_EXPIRE_DAYS', '30'));
    await this.prisma.refreshToken.create({
      data: {
        userId,
        tokenHash,
        expiresAt: dayjs().add(days, 'day').toDate(),
      },
    });
    return raw;
  }

  /// Refresh tokens are opaque, high-entropy random strings, not JWTs — this
  /// is a plain SHA-256 fingerprint so the raw value is never stored, same
  /// as remote's refresh_tokens.token_hash.
  private hashToken(raw: string): string {
    return createHash('sha256').update(raw).digest('hex');
  }
}
