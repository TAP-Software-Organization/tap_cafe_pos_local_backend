import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';

/// Какие станции сейчас работают с живого экрана кухни.
///
/// Экран называет свою станцию при подключении сокета (`auth.stationId`) и
/// ещё раз — событием `kitchen-station`, когда повар выбирает другую. Больше
/// ничего настраивать не надо: ни IP планшета в кабинете, ни режима станции.
///
/// Зачем боксу это знать (9 дек 2026, как в iiko): станция, у которой открыт
/// экран, не получает бумажный тикет на новый заказ — повар видит его на
/// экране, а бумага выходит только после «готово», чеком подачи. Если экран
/// пропал, бокс снова печатает обычный тикет, и заказ не теряется.
///
/// «Живой» — это открытое сокет-соединение. Короткий обрыв (Wi-Fi моргнул,
/// планшет переподключается) не должен сразу переводить кухню на бумагу,
/// поэтому после отключения станция ещё [graceMs] считается живой. Когда
/// это время вышло и никто не вернулся, слушатели [onLost] узнают об этом —
/// так печатается то, что экран так и не взял в работу.
///
/// В памяти процесса намеренно: после перезапуска бокса экраны
/// переподключаются за секунды, а до того — бумага, то есть безопасная
/// сторона.
@Injectable()
export class KitchenScreensService implements OnModuleDestroy {
  private readonly logger = new Logger(KitchenScreensService.name);

  /// Какой сокет на какой станции стоит.
  private readonly stationOf = new Map<string, string>();
  /// Станции, у которых экран отключился, но grace ещё не вышел.
  private readonly fading = new Map<string, NodeJS.Timeout>();
  private readonly lostListeners: ((stationId: string) => void)[] = [];

  /// Сколько станция считается живой после того, как её экран отключился.
  graceMs = Number(process.env.KITCHEN_SCREEN_GRACE_MS ?? 20_000);

  /// Экран [socketId] стоит на станции [stationId]. null — экран показывает
  /// все станции сразу или станцию ещё не выбрали: такой экран бумагу ни
  /// одной станции не заменяет.
  attach(socketId: string, stationId: string | null): void {
    const before = this.stationOf.get(socketId);
    if (before === stationId) return;
    if (stationId) {
      this.stationOf.set(socketId, stationId);
      const timer = this.fading.get(stationId);
      if (timer) {
        clearTimeout(timer);
        this.fading.delete(stationId);
      }
      this.logger.log(`Kitchen screen ${socketId} is on station ${stationId}`);
    } else {
      this.stationOf.delete(socketId);
    }
    if (before) this.leave(before);
  }

  detach(socketId: string): void {
    const before = this.stationOf.get(socketId);
    if (!before) return;
    this.stationOf.delete(socketId);
    this.leave(before);
  }

  /// Есть ли у станции экран — открытый или только что отключившийся.
  isLive(stationId: string): boolean {
    return this.hasSocket(stationId) || this.fading.has(stationId);
  }

  /// Подписка на «экран станции пропал окончательно».
  onLost(listener: (stationId: string) => void): void {
    this.lostListeners.push(listener);
  }

  onModuleDestroy(): void {
    for (const timer of this.fading.values()) clearTimeout(timer);
    this.fading.clear();
  }

  private hasSocket(stationId: string): boolean {
    for (const id of this.stationOf.values()) if (id === stationId) return true;
    return false;
  }

  /// Сокет ушёл со станции. Если на ней остался другой экран, ничего не
  /// меняется; иначе станция ещё [graceMs] считается живой.
  private leave(stationId: string): void {
    if (this.hasSocket(stationId) || this.fading.has(stationId)) return;
    const timer = setTimeout(() => {
      this.fading.delete(stationId);
      if (this.hasSocket(stationId)) return;
      this.logger.warn(`Kitchen screen of station ${stationId} is gone — back to paper`);
      for (const listener of this.lostListeners) {
        try {
          listener(stationId);
        } catch (err) {
          this.logger.error(`Screen-lost listener failed: ${(err as Error).message}`);
        }
      }
    }, this.graceMs);
    timer.unref();
    this.fading.set(stationId, timer);
  }
}
