import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';

/** Цифры номера без кода страны, плюса и пробелов. */
export const digitsOf = (raw: string): string => raw.replace(/\D/g, '');

/** Меньше этого не ищем: по двум цифрам совпадёт половина города. */
export const MIN_DIGITS = 3;
const LIMIT = 5;

export type GuestHit = {
  phone: string;
  name: string | null;
  address: string | null;
  lat: number | null;
  lng: number | null;
  /** Район курьерской службы того же заказа, что и адрес. */
  deliveryRegionId: number | null;
  ordersHere: number;
  lastVisitAt: string | null;
};

/**
 * Гость, которого касса узнаёт по телефону.
 *
 * Кассир набирает номер, пока водитель или гость стоит перед ним, и всё, что
 * филиал уже знает про этот номер, должно подставиться само: имя, последний
 * адрес доставки, его координаты. Иначе один и тот же человек каждый раз
 * заводится заново, с новой опечаткой в имени и новым написанием улицы, и в
 * CRM вместо постоянного гостя получается пять разных.
 *
 * Ищем в трёх местах сразу, потому что одно и то же про гостя лежит у нас
 * по-разному:
 *   - прошлые заказы филиала — там живут имя и адрес, как их ввела касса;
 *   - справочник клиентов филиала — то, что кассир сохранил осознанно;
 *   - общий справочник гостей сайта (`app_customers`) — имя, последний адрес
 *     и его координаты, пришедшие с сервера.
 *
 * Пишем только в свой справочник филиала: `app_customers` принадлежит
 * серверу, боксу туда писать нельзя.
 */
/**
 * Варианты написания строки поиска.
 *
 * Искать без учёта регистра средствами базы нельзя: `ILIKE` и `lower()`
 * опираются на локаль кластера, а он у боксов бывает собран с `C` — тогда
 * кириллица не сворачивается вовсе, и «сельби» не находит «Сельби». Поэтому
 * регистр складываем на своей стороне: JavaScript делает это одинаково везде.
 */
function caseVariants(q: string): string[] {
  const lower = q.toLowerCase();
  const title = lower.replace(/(^|\s)(\S)/g, (_, gap: string, ch: string) => gap + ch.toUpperCase());
  return [...new Set([q, lower, q.toUpperCase(), title])];
}

@Injectable()
export class CustomersService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Кого филиал знает под этим номером. Совпадение по цифрам в любом месте
   * номера: кассир набирает местные цифры, а хранится номер с кодом страны.
   */
  async lookup(branchId: string, raw: string): Promise<GuestHit[]> {
    const digits = digitsOf(raw ?? '');
    if (digits.length < MIN_DIGITS) return [];
    const like = `%${digits}%`;

    // В SQL ниже чистим номер через `[^0-9]`, а не `\D`: шаблонная строка
    // TypeScript съедает обратный слэш, и в базу уходило бы «D» — regexp
    // вычищал букву, номер оставался с плюсом, и к нему добавлялся второй.
    const rows = await this.prisma.$queryRaw<
      {
        phone: string;
        name: string | null;
        place: { a: string; lat: number | null; lng: number | null; r: number | null } | null;
        ordersHere: number;
        lastVisitAt: Date | null;
      }[]
    >`
      WITH src AS (
        SELECT regexp_replace(o.customer_phone, '[^0-9]', '', 'g') AS phone,
               NULLIF(btrim(o.customer_name), '') AS name,
               NULLIF(btrim(o.delivery_address), '') AS address,
               NULL::double precision AS lat,
               NULL::double precision AS lng,
               o.delivery_region_id AS region,
               COALESCE(o.closed_at, o.created_at) AS at,
               1 AS here
        FROM orders o
        WHERE o.branch_id = ${branchId}::uuid
          AND o.order_status <> 'CANCELLED'
          AND COALESCE(btrim(o.customer_phone), '') <> ''
        UNION ALL
        SELECT regexp_replace(c.phone, '[^0-9]', '', 'g'),
               NULLIF(btrim(c.full_name), ''),
               -- Адрес из карточки гостя: его могли вписать руками тому, кто
               -- здесь ещё не заказывал, — тогда заказов нет, а везти есть куда.
               NULLIF(btrim(c.address), ''),
               NULL, NULL, NULL,
               c.created_at,
               0
        FROM customers c
        WHERE c.branch_id = ${branchId}::uuid
          AND COALESCE(btrim(c.phone), '') <> ''
        UNION ALL
        SELECT regexp_replace(a.phone, '[^0-9]', '', 'g'),
               NULLIF(btrim(a.name), ''),
               NULLIF(btrim(a.last_address), ''),
               a.last_lat, a.last_lng, NULL,
               a.updated_at,
               0
        FROM app_customers a
      )
      SELECT phone,
             (array_agg(name ORDER BY at DESC) FILTER (WHERE name IS NOT NULL))[1] AS name,
             (json_agg(json_build_object('a', address, 'lat', lat, 'lng', lng, 'r', region) ORDER BY at DESC)
                FILTER (WHERE address IS NOT NULL)) -> 0 AS place,
             COALESCE(SUM(here), 0)::int AS "ordersHere",
             MAX(at) FILTER (WHERE here = 1) AS "lastVisitAt"
      FROM src
      WHERE phone LIKE ${like}
      GROUP BY phone
      ORDER BY "ordersHere" DESC, MAX(at) DESC
      LIMIT ${LIMIT}`;

    return rows.map((r) => ({
      phone: r.phone.startsWith('993') || r.phone.length > 8 ? `+${r.phone}` : r.phone,
      name: r.name,
      address: r.place?.a ?? null,
      lat: r.place?.lat ?? null,
      lng: r.place?.lng ?? null,
      deliveryRegionId: r.place?.r ?? null,
      ordersHere: r.ordersHere,
      lastVisitAt: r.lastVisitAt ? r.lastVisitAt.toISOString() : null,
    }));
  }


  /**
   * Гости филиала списком — для раздела «Гости» на кассе.
   *
   * Сортировка по тратам: первым идёт тот, кого в кафе и так знают в лицо, а
   * имя в списке — повод вспомнить, что он берёт.
   */
  async list(
    branchId: string,
    params: { q?: string; page?: number; pageSize?: number } = {},
  ) {
    const pageSize = Math.min(Math.max(params.pageSize ?? 50, 1), 200);
    const page = Math.max(params.page ?? 1, 1);
    const q = (params.q ?? '').trim();
    const digits = digitsOf(q);

    const where: Prisma.CustomerWhereInput = {
      branchId,
      ...(q
        ? {
            OR: [
              ...caseVariants(q).map((v) => ({ fullName: { contains: v } })),
              ...(digits.length >= 3 ? [{ phone: { contains: digits } }] : []),
              // Номер хранится с плюсом и может быть записан как угодно;
              // по тому, что набрали, ищем и в сыром виде.
              { phone: { contains: q } },
            ],
          }
        : {}),
    };

    const [rows, total] = await Promise.all([
      this.prisma.customer.findMany({
        where,
        orderBy: [{ totalSpent: 'desc' }, { visitsCount: 'desc' }, { fullName: 'asc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      this.prisma.customer.count({ where }),
    ]);

    return {
      items: rows.map((c) => ({
        id: c.id,
        fullName: c.fullName,
        phone: c.phone,
        email: c.email,
        birthday: c.birthday ? c.birthday.toISOString().slice(0, 10) : null,
        address: c.address,
        notes: c.notes,
        visitsCount: c.visitsCount,
        totalSpent: Number(c.totalSpent),
        createdAt: c.createdAt.toISOString(),
      })),
      total,
      page,
      pageSize,
    };
  }

  /** Завести гостя руками. Номер — то, по чему его потом узнают. */
  async create(
    branchId: string,
    dto: {
      fullName: string;
      phone?: string;
      email?: string;
      birthday?: string;
      address?: string;
      notes?: string;
    },
  ) {
    const phone = dto.phone?.trim() || null;
    if (phone) await this.assertPhoneFree(branchId, phone);
    const created = await this.prisma.customer.create({
      data: {
        branchId,
        fullName: dto.fullName.trim().slice(0, 50),
        phone,
        email: dto.email?.trim() || null,
        birthday: dto.birthday ? new Date(dto.birthday) : null,
        address: dto.address?.trim() || null,
        notes: dto.notes?.trim() || null,
      },
    });
    return { id: created.id };
  }

  /** Поправить гостя: имя с голоса записывают с ошибкой чаще, чем номер. */
  async update(
    branchId: string,
    id: string,
    dto: {
      fullName?: string;
      phone?: string;
      email?: string;
      birthday?: string | null;
      address?: string;
      notes?: string;
    },
  ) {
    const existing = await this.prisma.customer.findFirst({ where: { id, branchId } });
    if (!existing) throw new NotFoundException('Guest not found');
    const phone = dto.phone === undefined ? undefined : dto.phone.trim() || null;
    if (phone && phone !== existing.phone) await this.assertPhoneFree(branchId, phone);
    await this.prisma.customer.update({
      where: { id },
      data: {
        ...(dto.fullName === undefined ? {} : { fullName: dto.fullName.trim().slice(0, 50) }),
        ...(phone === undefined ? {} : { phone }),
        ...(dto.email === undefined ? {} : { email: dto.email.trim() || null }),
        ...(dto.birthday === undefined
          ? {}
          : { birthday: dto.birthday ? new Date(dto.birthday) : null }),
        ...(dto.address === undefined ? {} : { address: dto.address.trim() || null }),
        ...(dto.notes === undefined ? {} : { notes: dto.notes.trim() || null }),
      },
    });
    return { id };
  }

  /**
   * Один номер — один гость на филиал.
   *
   * Это же правило стоит в базе уникальным индексом, но ловить его падением
   * нельзя: кассир должен увидеть, что такой гость уже есть, а не ошибку.
   */
  private async assertPhoneFree(branchId: string, phone: string) {
    const taken = await this.prisma.customer.findFirst({
      where: { branchId, phone },
      select: { id: true, fullName: true },
    });
    if (taken) {
      throw new ConflictException(`Этот номер уже записан за гостем «${taken.fullName}»`);
    }
  }

  /**
   * Запомнить гостя закрытого счёта.
   *
   * Карточка заводится сама, иначе справочник филиала остаётся пустым: вручную
   * его не ведёт никто. Имя не перетираем пустым и не трогаем то, что кассир
   * поправил руками, — дописываем только когда его не было. Визиты и сумму
   * считаем по закрытым счетам: это те же деньги, что в отчётах.
   *
   * Тихая: гость — побочная запись при закрытии счёта, и упасть из-за неё
   * закрытие счёта не должно.
   */
  async rememberFromOrder(
    tx: Prisma.TransactionClient,
    branchId: string,
    order: {
      customerPhone: string | null;
      customerName: string | null;
      total: Prisma.Decimal | number;
      orderType?: string | null;
      deliveryAddress?: string | null;
    },
  ): Promise<void> {
    const phone = (order.customerPhone ?? '').trim();
    if (digitsOf(phone).length < 7) return;
    const name = (order.customerName ?? '').trim().slice(0, 50);
    const spent = new Prisma.Decimal(order.total ?? 0);
    // Адрес берём только у доставки и только непустой: «с собой» и зал
    // адреса не несут, а пустая строка стёрла бы то, куда возили в прошлый
    // раз. Последняя доставка выигрывает — туда гость и ждёт заказ.
    const address =
      order.orderType === 'DELIVERY' ? (order.deliveryAddress ?? '').trim().slice(0, 500) : '';

    const existing = await tx.customer.findFirst({
      where: { branchId, phone },
      select: { id: true, fullName: true },
    });
    if (existing) {
      await tx.customer.update({
        where: { id: existing.id },
        data: {
          visitsCount: { increment: 1 },
          totalSpent: { increment: spent },
          ...(existing.fullName.trim() === '' && name ? { fullName: name } : {}),
          ...(address ? { address } : {}),
        },
      });
      return;
    }
    await tx.customer.create({
      data: {
        branchId,
        phone,
        // Безымянный гость — всё ещё гость: номер и есть то, по чему его
        // узнают в следующий раз.
        fullName: name || phone,
        ...(address ? { address } : {}),
        visitsCount: 1,
        totalSpent: spent,
      },
    });
  }
}
