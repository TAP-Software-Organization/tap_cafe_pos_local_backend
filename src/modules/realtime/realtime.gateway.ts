import { Injectable, Logger } from '@nestjs/common';
import {
  OnGatewayConnection,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { JwtService } from '@nestjs/jwt';
import { Server, Socket } from 'socket.io';
import { RequestContext } from '../../common/types/request-context';

/// Single-process equivalent of remote's realtime gateway (see
/// call-waiter.md in the remote repo) — no Redis adapter needed since
/// there's only ever one instance of this process on the branch's LAN.
@Injectable()
@WebSocketGateway({
  cors: { origin: '*' },
  transports: ['websocket', 'polling'],
})
export class RealtimeGateway implements OnGatewayConnection {
  private readonly logger = new Logger(RealtimeGateway.name);

  @WebSocketServer()
  server!: Server;

  constructor(private readonly jwtService: JwtService) {}

  async handleConnection(client: Socket): Promise<void> {
    const token =
      (client.handshake.auth?.token as string | undefined) ||
      (typeof client.handshake.query?.token === 'string'
        ? client.handshake.query.token
        : undefined);
    if (!token) {
      this.logger.warn('WebSocket connection rejected — missing token');
      client.disconnect();
      return;
    }
    try {
      const payload = await this.jwtService.verifyAsync<RequestContext>(token);
      // Room name is historical (`waiter:`) — cashiers/admins join the same way.
      await client.join(`waiter:${payload.userId}`);
      this.logger.log(`Socket connected user=${payload.userId} id=${client.id}`);
    } catch {
      this.logger.warn('WebSocket connection rejected — invalid token');
      client.disconnect();
    }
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
}
