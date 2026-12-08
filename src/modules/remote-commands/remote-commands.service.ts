import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { SyncClientService } from '../sync/sync-client.service';
import { appVersion } from '../../common/app-version';
import { RemoteCommandExecutor, type CommandOutcome, type RemoteCommand } from './remote-command.executor';

/** Без толчка из облака бокс сам спрашивает раз в столько. */
const POLL_EVERY_MS = 30_000;

/**
 * Забирает команды кабинета и отвечает облаку (docs/ONLINE-ORDER-COMMANDS.md
 * в облачном репозитории).
 *
 * Спрашивает по HTTP токеном синка — как лицензию, при любом транспорте: при
 * старте, после переподключения, когда облако толкнуло по сокету, и раз в 30 с.
 * Команды исполняются по одной, по порядку. Ответ, который не дошёл, уйдёт
 * при следующей выдаче: исполненная команда не исполняется второй раз, бокс
 * помнит ответ (RemoteCommandExecutor).
 */
@Injectable()
export class RemoteCommandsService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(RemoteCommandsService.name);
  private timer?: ReturnType<typeof setInterval>;
  private polling = false;
  private again = false;

  constructor(
    private readonly sync: SyncClientService,
    private readonly executor: RemoteCommandExecutor,
  ) {}

  onModuleInit(): void {
    this.sync.onCommandNudge(() => this.kick());
    this.timer = setInterval(() => this.kick(), POLL_EVERY_MS);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    clearInterval(this.timer);
  }

  /** Сходить за командами; если уже идём — сходить ещё раз после. */
  kick(): void {
    if (this.polling) {
      this.again = true;
      return;
    }
    this.polling = true;
    void this.pollOnce()
      .catch((e) => this.log.debug?.(`commands: ${(e as Error)?.message ?? e}`))
      .finally(() => {
        this.polling = false;
        if (this.again) {
          this.again = false;
          this.kick();
        }
      });
  }

  /** Один круг: забрать, исполнить по порядку, ответить. Возвращает, сколько исполнено. */
  async pollOnce(): Promise<number> {
    const ep = this.sync.commandEndpoint();
    if (!ep) return 0;
    const headers = {
      authorization: `Bearer ${ep.branchToken}`,
      'x-sync-node': ep.selfNode,
      'x-box-version': appVersion() ?? '',
      ...(ep.schema ? { 'x-sync-schema': ep.schema } : {}),
    };
    const resp = await fetch(`${ep.remoteUrl}/sync/commands`, { headers, redirect: 'manual', signal: AbortSignal.timeout(15_000) });
    // 404 — облако, которое команд ещё не знает: молча ждём следующего раза.
    if (!resp.ok) return 0;
    const body = (await resp.json().catch(() => null)) as { commands?: RemoteCommand[] } | null;
    const list = Array.isArray(body?.commands) ? body!.commands : [];
    let n = 0;
    for (const cmd of list) {
      if (!cmd?.id || typeof cmd.actorUserId !== 'string') continue;
      const outcome = await this.executor.run(cmd);
      n++;
      await this.answer(ep.remoteUrl, headers, cmd.id, outcome);
    }
    return n;
  }

  private async answer(remoteUrl: string, headers: Record<string, string>, id: string, outcome: CommandOutcome): Promise<void> {
    try {
      await fetch(`${remoteUrl}/sync/commands/${encodeURIComponent(id)}/result`, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify(outcome),
        redirect: 'manual',
        signal: AbortSignal.timeout(15_000),
      });
    } catch (e) {
      // Облако выдаст команду снова через минуту, и бокс ответит записанным.
      this.log.warn(`command ${id}: answer not delivered: ${(e as Error).message}`);
    }
  }
}
