import { Prisma } from '@prisma/client';

/// Splits a name into digit and non-digit runs so "Table 2" sorts before
/// "Table 10". A plain string sort puts 10 first, which is exactly the
/// numbering complaint. Non-numeric runs compare case- and accent-insensitively
/// so mixed names ("Bar 2", "Терраса 3") still land somewhere sensible.
const NAME_CHUNKS = /(\d+|\D+)/g;

export function compareNatural(a: string, b: string): number {
  const left = a.match(NAME_CHUNKS) ?? [];
  const right = b.match(NAME_CHUNKS) ?? [];
  const shared = Math.min(left.length, right.length);

  for (let i = 0; i < shared; i++) {
    const l = left[i];
    const r = right[i];
    const bothNumeric = /^\d/.test(l) && /^\d/.test(r);
    const cmp = bothNumeric
      ? Number(l) - Number(r)
      : l.localeCompare(r, undefined, { sensitivity: 'base' });
    if (cmp !== 0) return cmp;
  }
  return left.length - right.length;
}

export interface Placed {
  id: string;
  name: string;
  sortOrder: number;
}

/// Порядок залов и столов — один на все списки (Расул, 24 дек 2026).
///
/// По месту, которое дали перетаскиванием, а при равных местах — по имени:
/// «Стол 2» раньше «Стола 10». У кафе, где ничего не двигали, место у всех 0,
/// и порядок ровно тот, что был.
///
/// Ноль — обычное место, а не «не расставлен»: меню, залитые с прежней
/// платформы, считают столы с нуля (Байхан: «1» — 0, «2» — 1), и правило
/// «нули в конец» увело бы там первый стол за последний.
///
/// Последней разницей служит id: Postgres без ORDER BY отдаёт строки как
/// лежат, а UPDATE двигает строку физически, и план зала перетасовывался от
/// каждой смены статуса стола.
export function comparePlaces(a: Placed, b: Placed): number {
  return a.sortOrder - b.sortOrder || compareNatural(a.name, b.name) || a.id.localeCompare(b.id);
}

export function inPlaceOrder<T extends Placed>(rows: readonly T[]): T[] {
  return [...rows].sort(comparePlaces);
}

/// Место для нового зала или стола: последнее, если остальные расставлены.
/// Где ничего не двигали, остаётся 0 — новый встаёт по имени, как и раньше.
export function nextPlace(rows: readonly { sortOrder: number }[]): number {
  const last = Math.max(0, ...rows.map((r) => r.sortOrder));
  return last > 0 ? last + 1 : 0;
}

/// Какие места записать, чтобы [ids] встали в названном порядке.
///
/// Приложение присылает список, который видело, а он мог устареть: чужой или
/// уже удалённый id пропускается, а то, чего в списке нет (соседняя касса
/// только что добавила стол), остаётся после названных в прежнем порядке.
/// Возвращаются только строки, чьё место меняется: каждая запись — это строка
/// в очереди синхронизации, и повтор того же запроса не должен слать ничего.
export function placesFor(rows: readonly Placed[], ids: readonly string[]): { id: string; sortOrder: number }[] {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const named = [...new Set(ids)].filter((id) => byId.has(id));
  const taken = new Set(named);
  const rest = inPlaceOrder(rows).filter((r) => !taken.has(r.id));
  return [...named, ...rest.map((r) => r.id)]
    .map((id, i) => ({ id, sortOrder: i + 1 }))
    .filter((p) => byId.get(p.id)!.sortOrder !== p.sortOrder);
}

const LIVE_ORDER: Prisma.OrderWhereInput = {
  orderStatus: { notIn: ['CLOSED', 'CANCELLED'] },
};

/// Стол, который показывают.
///
/// Удалённого стола нет нигде — кроме случая, когда на нём ещё есть живой
/// счёт или игра. Сам бокс такой стол удалить не даст, но удалить его могли
/// из кабинета, пока бокс был без связи: спрятать стол вместе с чужими
/// деньгами нельзя, он уйдёт из списков, когда счёт закроют.
export function shownTables(playing: readonly string[] = []): Prisma.DiningTableWhereInput {
  return {
    OR: [
      { deletedAt: null, hall: { deletedAt: null } },
      { orders: { some: LIVE_ORDER } },
      ...(playing.length ? [{ id: { in: [...playing] } }] : []),
    ],
  };
}

/// Зал, который показывают: не удалён — или на его столе ещё есть живое.
export function shownHalls(playing: readonly string[] = []): Prisma.HallWhereInput {
  return {
    OR: [
      { deletedAt: null },
      { tables: { some: { orders: { some: LIVE_ORDER } } } },
      ...(playing.length ? [{ tables: { some: { id: { in: [...playing] } } } }] : []),
    ],
  };
}

/// Что происходит в зале прямо сейчас, знает бокс, а не облако.
///
/// `tables` синхронизируется строкой целиком, и побеждает поздняя запись.
/// Перестановка столов в кабинете переписывает сразу все столы зала — вместе
/// со статусом и объединением, какими их последний раз видело облако. Если
/// бокс был без связи, занятый стол стал бы свободным, свободный — занятым, а
/// сдвинутые столы разъехались бы.
///
/// Поэтому статус и объединение остаются бокса. Облако само пишет только одно
/// — «стол освободился», когда закрыло или отменило его последний заказ
/// (releaseTableIfIdle); это принимается, если за столом и у бокса никого нет.
export async function keepBoxFloor(
  tx: Prisma.TransactionClient,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const id = payload['id'];
  if (typeof id !== 'string') return payload;
  const local = await tx.diningTable.findUnique({
    where: { id },
    select: { status: true, parentTableId: true },
  });
  if (!local) return payload;

  if (payload['status'] === 'FREE' && !payload['parent_table_id']) {
    const party = local.parentTableId ? [id, local.parentTableId] : [id];
    const [orders, games] = await Promise.all([
      tx.order.count({ where: { tableId: { in: party }, ...LIVE_ORDER } }),
      tx.tableSession.count({ where: { tableId: { in: party }, status: { not: 'CLOSED' } } }),
    ]);
    if (orders === 0 && games === 0) return payload;
  }
  return { ...payload, status: local.status, parent_table_id: local.parentTableId };
}
