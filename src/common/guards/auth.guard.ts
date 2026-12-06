import {
  CanActivate,
  ExecutionContext,
  Injectable,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Request } from 'express';
import { PrismaService } from '../prisma/prisma.service';
import { RequestContext } from '../types/request-context';
import { readBoxBinding } from '../box-binding';
import { PresenceTracker } from '../../modules/staff-presence/presence-tracker.service';

/**
 * Who is making this request — checked against the database, not taken on
 * the token's word.
 *
 * A signed token used to be enough. It says who the holder is, which branch
 * and which role, and all of it was believed: the database was never asked
 * whether that person still exists, is still employed, or ever belonged here.
 * For the fifteen minutes an access token lives, that made a sacked cashier's
 * tablet a working till, and a box re-bound to another restaurant kept
 * serving the previous cafe's staff — found on 8 October, when a tablet
 * walked into a different restaurant's console without being asked to log in.
 *
 * So the token still has to be signed and unexpired, and then the row has to
 * agree with it. One indexed lookup per request, deliberately uncached:
 * correctness first, and a revocation that takes effect "soon" is not a
 * revocation.
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly jwtService: JwtService,
    private readonly prisma: PrismaService,
    // Рабочее время (card #171): a request with a staff token is a sign of
    // life. Optional so the guard can still be built by hand (bound-box).
    @Optional() private readonly presence?: PresenceTracker,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<Request>();
    const token = this.extractToken(request);

    if (!token) {
      throw new UnauthorizedException('Missing bearer token');
    }

    let payload: RequestContext;
    try {
      payload = await this.jwtService.verifyAsync<RequestContext>(token);
    } catch {
      throw new UnauthorizedException('Invalid or expired token');
    }

    this.sameBinding(payload);
    await this.stillHolds(payload);
    payload.device = deviceOf(request);
    (request as unknown as { context: RequestContext }).context = payload;
    // Never awaited, never throws: presence must not slow or fail a request.
    // The tracker counts only the waiter app's role (the till stays signed in all day).
    this.presence?.touch(payload.userId, payload.branchId, payload.roleId);
    return true;
  }

  /**
   * Is this session from the binding this box is on now?
   *
   * Binding a box to a cafe replaces everything in it. A tablet left signed
   * in from before must not carry on as whoever it used to be — on 8 October
   * one did, straight into a different restaurant's console.
   *
   * The database check below catches most of that on its own, because the
   * wipe takes the users with it. This catches what it cannot: a re-bind to
   * the *same* cafe, where the snapshot brings the same people back under
   * the same ids and a stale token would look perfectly valid.
   *
   * Lenient where there is nothing to compare: a box never bound through the
   * app has no binding id, and neither do tokens minted before this existed.
   * Those are let through rather than logging a whole cafe out at upgrade —
   * the first bind after it settles the matter for good.
   */
  private sameBinding(ctx: RequestContext): void {
    const current = readBoxBinding().bindingId;
    if (!current || !ctx.bnd) return;
    if (ctx.bnd !== current) {
      throw new UnauthorizedException('This till has been bound to a branch again — sign in');
    }
  }

  /**
   * Does the database still agree with what the token claims?
   *
   * Three different answers, and the apps need to tell them apart: an expired
   * session sends you to the login screen, a session whose account is gone
   * should say so rather than leave someone typing the same PIN again, and a
   * token for a branch this box does not serve is a box that has been
   * re-bound under a tablet that never noticed.
   */
  private async stillHolds(ctx: RequestContext): Promise<void> {
    const [row] = await this.prisma.$queryRawUnsafe<
      { user_active: boolean; tenant_id: string; role_here: boolean }[]
    >(
      `SELECT u.is_active AS user_active,
              u.tenant_id,
              EXISTS (
                SELECT 1 FROM user_roles ur
                 WHERE ur.user_id = u.id
                   AND ur.role_id = $2::uuid
                   AND ur.is_active
                   -- The same rule PermissionGuard applies, deliberately
                   -- word for word: a role assigned to this branch, or a
                   -- company-scope role (no branch) belonging to this
                   -- branch's tenant — the owner running one of their cafes.
                   -- Two guards disagreeing about who is allowed here is how
                   -- a 401 and a 403 start meaning different things about the
                   -- same person.
                   AND (
                     ur.branch_id = $3::uuid
                     OR (ur.branch_id IS NULL AND ur.tenant_id = $4::uuid)
                   )
              ) AS role_here
         FROM users u
        WHERE u.id = $1::uuid`,
      ctx.userId,
      ctx.roleId,
      ctx.branchId,
      ctx.tenantId,
    );

    // No row at all. The commonest way to get here is a box re-bound to
    // another restaurant: the wipe took this person with it.
    if (!row) throw new UnauthorizedException('This account no longer exists on this till');
    if (!row.user_active) throw new UnauthorizedException('This account has been switched off');
    // The person is here, but not with that role in that branch, or belongs
    // to another company altogether — a changed role, or a token minted for
    // a cafe this box no longer serves.
    if (row.tenant_id !== ctx.tenantId || !row.role_here) {
      throw new UnauthorizedException('This account is no longer allowed here');
    }
  }

  private extractToken(request: Request): string | undefined {
    const header = request.headers.authorization;
    if (!header?.startsWith('Bearer ')) {
      return undefined;
    }
    return header.slice('Bearer '.length);
  }
}

/// Какое устройство сделало запрос — для журнала действий. Приложение может
/// назвать себя заголовком `X-Device` («Касса 2»); иначе пишем адрес в сети
/// кафе, по нему видно, с какой кассы это было.
export function deviceOf(request: Request): string | undefined {
  const named = request.headers['x-device'];
  const name = Array.isArray(named) ? named[0] : named;
  // Заголовок HTTP — только ASCII: имя вроде «Касса 2» приложение шлёт
  // через encodeURIComponent, здесь оно раскодируется.
  if (name && name.trim()) {
    let text = name.trim();
    try {
      text = decodeURIComponent(text);
    } catch {
      /* не URI-код — берём как есть */
    }
    return text.slice(0, 120);
  }
  const ip = (request.ip ?? request.socket?.remoteAddress ?? '').replace(/^::ffff:/, '');
  return ip ? ip.slice(0, 120) : undefined;
}
