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
@WebSocketGateway({ cors: { origin: '*' } })
export class RealtimeGateway implements OnGatewayConnection {
  private readonly logger = new Logger(RealtimeGateway.name);

  @WebSocketServer()
  server!: Server;

  constructor(private readonly jwtService: JwtService) {}

  async handleConnection(client: Socket): Promise<void> {
    const token = client.handshake.auth?.token as string | undefined;
    if (!token) {
      client.disconnect();
      return;
    }
    try {
      const payload = await this.jwtService.verifyAsync<RequestContext>(token);
      await client.join(`waiter:${payload.userId}`);
    } catch {
      this.logger.warn('WebSocket connection rejected — invalid token');
      client.disconnect();
    }
  }

  /// One channel for every waiter push (table calls, new pending orders,
  /// ...) — clients discriminate on payload.type, same pattern the remote
  /// repo's call-waiter flow uses for its single 'table-call' event, just
  /// generalized now that this channel carries more than one event kind.
  notifyWaiters(waiterIds: string[], payload: { type: string; [key: string]: unknown }): void {
    waiterIds.forEach((id) => this.server.to(`waiter:${id}`).emit('waiter-event', payload));
  }
}
