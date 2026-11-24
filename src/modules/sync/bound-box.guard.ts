import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { ModuleRef, Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { Request } from 'express';
import { AuthGuard } from '../../common/guards/auth.guard';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { PrismaService } from '../../common/prisma/prisma.service';
import { SyncClientService } from './sync-client.service';

/**
 * Who may bind this box: anyone holding the owner's cloud login while it has
 * nothing to protect, and a signed-in manager once it does.
 *
 * A box out of the carton has no staff, so there is nobody to sign in as, and
 * the owner's cloud password is the only credential in existence. That password
 * is what the route checks, so the door stays open and the worst a stranger on
 * the wifi can do is use up the five attempts for a quarter of an hour. Once a
 * box is bound, a successful bind wipes a working cafe, and it takes
 * `settings.manage` to get that far, unless the box is already stopped.
 *
 * Put the permission on the route with `@RequirePermission`, as anywhere else.
 */
/**
 * The cases where no token can be asked for.
 *
 * Never bound: no staff exist yet. Bound with nobody left on it: a re-bind
 * wiped the box and then failed to load the new branch, so no one can sign in
 * to get a token, and retrying is the only way back without shell access.
 *
 * Stopped: the server refused this box's token, so it is not syncing and
 * being bound again is the way out. That box still holds a cafe's data, so a
 * correct owner password wipes it here, exactly as it did on every box in
 * v1.0.0. A guest gains nothing else from this. A wrong password cannot change
 * anything on a box that is already stopped, the attempt limit still applies,
 * and a guest cannot put a healthy box in this state: only a refusal of the
 * box's own token does that, and on a bound box the request has to get past
 * the guard before anything asks about the token.
 *
 * Exported because `/setup/status` answers the same question for the app: the
 * till used to offer the handover from in front of the login, where it has no
 * token, and the box refused it every time. Asking here means the screen and
 * the door agree by construction rather than by two people remembering.
 */
export async function boxHasNothingToProtect(
  client: SyncClientService,
  prisma: PrismaService,
): Promise<boolean> {
  if (!client.isBound()) return true;
  if (client.suspendedReason() !== null) return true;
  return (await prisma.user.count({ where: { isActive: true } })) === 0;
}

@Injectable()
export class BoundBoxGuard implements CanActivate {
  constructor(
    private readonly client: SyncClientService,
    private readonly prisma: PrismaService,
    private readonly reflector: Reflector,
    private readonly moduleRef: ModuleRef,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (await this.nothingToProtect()) return true;

    // Released apps call this route from in front of the login and send no
    // token. They read a 401 as a wrong password, which would send an owner
    // retyping the right one, and they show the message of anything else. So
    // this is a 403 they can display, in Russian for the same reason.
    const request = context.switchToHttp().getRequest<Request>();
    if (!request.headers.authorization) {
      throw new ForbiddenException(
        'Эта касса уже привязана к филиалу. Перепривязать её может только вошедший ' +
          'сотрудник с правом управления настройками. Обратитесь к владельцу.',
      );
    }

    // Looked up here, not injected: the sync test harnesses boot this module
    // without JWT, and they never come through this route.
    const jwt = this.moduleRef.get(JwtService, { strict: false });
    await new AuthGuard(jwt, this.prisma).canActivate(context);
    return new PermissionGuard(this.reflector, this.prisma).canActivate(context);
  }

  private nothingToProtect(): Promise<boolean> {
    return boxHasNothingToProtect(this.client, this.prisma);
  }
}
