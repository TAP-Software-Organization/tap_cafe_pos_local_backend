import { Injectable, Logger, Optional } from '@nestjs/common';
import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  OnGatewayDisconnect,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { JwtService } from '@nestjs/jwt';
import { Server, Socket } from 'socket.io';
import { LocalBranchService } from '../../common/local-branch/local-branch.service';
import { RequestContext } from '../../common/types/request-context';
import { PresenceTracker } from '../staff-presence/presence-tracker.service';
import { KitchenScreensService } from './kitchen-screens.service';

/// Single-process equivalent of remote's realtime gateway (see
/// call-waiter.md in the remote repo) — no Redis adapter needed since
/// there's only ever one instance of this process on the branch's LAN.
@Injectable()
@WebSocketGateway({
  cors: { origin: '*' },
  transports: ['websocket', 'polling'],
})
export class RealtimeGateway implements OnGatewayConnection, OnGatewayDisconnect {
  private readonly logger = new Logger(RealtimeGateway.name);

  @WebSocketServer()
  server!: Server;

  constructor(
    private readonly jwtService: JwtService,
    private readonly localBranch: LocalBranchService,
    // Рабочее время (card #171): a socket signed in as a person keeps them
    // present for as long as it stays connected.
    @Optional() private readonly presence?: PresenceTracker,
    // Какая станция у какого экрана кухни — чтобы не печатать бумагу туда,
    // где заказ и так на экране (9 дек 2026).
    @Optional() private readonly screens?: KitchenScreensService,
  ) {}

  async handleConnection(client: Socket): Promise<void> {
    const token =
      (client.handshake.auth?.token as string | undefined) ||
      (typeof client.handshake.query?.token === 'string'
        ? client.handshake.query.token
        : undefined);
    // The table tablet has no user to authenticate — it is a fixture bolted to
    // the wall, same as the public menu routes it already calls. Without a
    // token it may subscribe to one room and one only: the floor's table
    // statuses, which are free/occupied/reserved and nothing else. No order,
    // no customer, no money passes through it.
    if (!token) {
      await client.join(PUBLIC_TABLES_ROOM);
      // A kitchen screen signs in to nothing either, and says so at the
      // handshake. It listens on the branch's kitchen room, which carries
      // order ids and nothing else — no customer and no money — and it is
      // on the same cafe network as the box, which is not reachable from
      // outside it. A screen that cannot name the branch simply does not
      // join: it will still poll, just without the nudge.
      if (client.handshake.auth?.role === 'kitchen') {
        // Экран кухни с 1.1.3 называет свою станцию прямо при подключении.
        // Старый экран её не называет — для него всё как было. До всякого
        // await: экран может сменить станцию событием сразу после connect,
        // и это более позднее слово не должно затереться рукопожатием.
        const stationId = stationIdOf(client.handshake.auth?.stationId);
        if (stationId) this.screens?.attach(client.id, stationId);
        try {
          const { branchId } = await this.localBranch.context();
          await client.join(kitchenRoom(branchId));
          this.logger.log(`Kitchen screen connected id=${client.id}`);
          return;
        } catch (err) {
          this.logger.warn(
            `Kitchen screen could not be placed on a branch: ${(err as Error).message}`,
          );
          return;
        }
      }
      this.logger.log(`Tablet connected to table statuses id=${client.id}`);
      return;
    }
    try {
      const payload = await this.jwtService.verifyAsync<RequestContext>(token);
      // Room name is historical (`waiter:`) — cashiers/admins join the same way.
      await client.join(`waiter:${payload.userId}`);
      // Every signed-in device joins the branch's kitchen room as well. Only a
      // kitchen screen listens for `kitchen-event`, and the events carry an
      // order id and nothing else — there is nothing here to keep from a
      // cashier, and a room per station would break the moment a screen is
      // switched from the grill to the bar mid-shift.
      await client.join(kitchenRoom(payload.branchId));
      void this.presence?.socketConnected(client.id, payload.userId, payload.branchId, payload.roleId);
      this.logger.log(`Socket connected user=${payload.userId} id=${client.id}`);
    } catch {
      this.logger.warn('WebSocket connection rejected — invalid token');
      client.disconnect();
    }
  }

  handleDisconnect(client: Socket): void {
    this.presence?.socketDisconnected(client.id);
    this.screens?.detach(client.id);
  }

  /// Повар выбрал на экране другую станцию (или «все станции» — null).
  /// Только для сокета, который при подключении назвался экраном кухни.
  @SubscribeMessage('kitchen-station')
  kitchenStation(
    @ConnectedSocket() client: Socket,
    @MessageBody() body: { stationId?: unknown } | null,
  ): { ok: boolean } {
    if (client.handshake.auth?.role !== 'kitchen') return { ok: false };
    this.screens?.attach(client.id, stationIdOf(body?.stationId));
    return { ok: true };
  }

  /// Push to connected staff rooms. Clients discriminate on payload.type
  /// (NEW_ORDER_PENDING, TABLE_CALL, …). Room/event names stay `waiter:*` /
  /// `waiter-event` for client compatibility.
  notifyUsers(userIds: string[], payload: { type: string; [key: string]: unknown }): void {
    const unique = [...new Set(userIds.filter(Boolean))];
    unique.forEach((id) => this.server.to(`waiter:${id}`).emit('waiter-event', payload));
  }

  notifyWaiters(waiterIds: string[], payload: { type: string; [key: string]: unknown }): void {
    this.notifyUsers(waiterIds, payload);
  }

  /// Tell the branch's kitchen screens that their queue moved. Separate event
  /// name from `waiter-event` so a console listening for orders never has to
  /// sift kitchen traffic, and vice versa.
  notifyKitchen(branchId: string, payload: { type: string; [key: string]: unknown }): void {
    this.server.to(kitchenRoom(branchId)).emit('kitchen-event', payload);
  }

  /// Tell every screen in the cafe that the menu moved under it.
  ///
  /// Goes to both rooms because both sell from it: the staff room has the
  /// till, the waiter and the kitchen in it, and the public room has the
  /// tablets on the tables. Its own event name rather than a type on
  /// `kitchen-event` — a console should not have to sift kitchen traffic to
  /// hear that a dish ran out.
  ///
  /// It carries nothing but the news. Every screen holds its own menu and
  /// re-reads it, and a payload listing what changed would be a second
  /// source of truth for anyone who trusted it.
  notifyMenuChanged(branchId: string): void {
    this.server.to(kitchenRoom(branchId)).emit('menu-changed', {});
    this.server.to(PUBLIC_TABLES_ROOM).emit('menu-changed', {});
  }

  /// Tell every unauthenticated tablet that a table changed hands.
  ///
  /// Deliberately just an id and a status: anyone on the cafe's wi-fi can open
  /// this room, so it carries nothing that is not already visible by looking
  /// at the room.
  notifyTableStatus(tableId: string, status: string): void {
    this.server
      .to(PUBLIC_TABLES_ROOM)
      .emit('table-status', { tableId, status });
  }
}

/// One room for the whole floor: a local install serves exactly one branch, so
/// there is nothing to partition by.
const PUBLIC_TABLES_ROOM = 'public:tables';

const kitchenRoom = (branchId: string) => `kitchen:${branchId}`;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/// Станция, которую назвал экран, — только если это похоже на id станции.
const stationIdOf = (value: unknown): string | null =>
  typeof value === 'string' && UUID_RE.test(value) ? value : null;
