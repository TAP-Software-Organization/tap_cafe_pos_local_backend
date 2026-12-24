import { Prisma } from '@prisma/client';
import { httpFail } from '../../common/utils/http-fail';

/// Район курьерской службы, выбранный на кассе вместо точки на карте (#191).
///
/// Список с ценами кладёт в филиал облако (`branches.delivery_regions`), сюда
/// он приезжает синхронизацией, поэтому выбор работает и без интернета. Заказ
/// с районом облако само отдаёт службе; без района его везёт кафе.
export type DeliveryRegion = { id: number; name: string; fee: number };

/// Что пришло из облака, — только понятное: строка без номера, названия или
/// цены не предлагается. null — филиал к службе не подключён.
export function parseRegions(raw: unknown): DeliveryRegion[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (r): r is DeliveryRegion =>
      !!r && Number.isInteger(r.id) && typeof r.name === 'string' && r.name.trim() !== '' && typeof r.fee === 'number' && r.fee >= 0,
  );
}

export async function branchRegions(
  db: { branch: Pick<Prisma.TransactionClient['branch'], 'findUnique'> },
  branchId: string,
): Promise<DeliveryRegion[]> {
  const b = await db.branch.findUnique({ where: { id: branchId }, select: { deliveryRegions: true } });
  return parseRegions(b?.deliveryRegions);
}

/// Что район пишет в заказ. Цена — тариф службы, и живёт она там же, где
/// цена, поставленная руками: пересчёт её не трогает, порог бесплатной
/// доставки тоже. Плата за поездку — курьеру: иначе касса попросит с него
/// одну сумму, а служба назовёт другую.
export async function regionOnOrder(
  db: Parameters<typeof branchRegions>[0],
  branchId: string,
  regionId: number,
  customerPhone: string | null | undefined,
) {
  const region = (await branchRegions(db, branchId)).find((r) => r.id === regionId);
  if (!region) httpFail(400, 'The courier service no longer has this district — pick another one');
  assertPhoneForCourier(customerPhone);
  const fee = new Prisma.Decimal(region!.fee).toDecimalPlaces(2);
  return {
    deliveryRegionId: region!.id,
    deliveryRegion: region!.name.trim().slice(0, 80),
    deliveryFee: fee,
    deliveryFeeOverride: fee,
    deliveryFeeToCafe: false,
  };
}

/// Служба без телефона гостя заказ не берёт.
export function assertPhoneForCourier(phone: string | null | undefined): void {
  if (!phone?.trim()) httpFail(400, 'The courier service needs the guest’s phone number');
}

/// Район снят: везёт кафе, по цене филиала.
export const NO_REGION = { deliveryRegionId: null, deliveryRegion: null, deliveryFeeOverride: null } as const;

/// Адрес на бумаге курьеру: район первым, по нему он и едет.
export const addressWithRegion = (o: { deliveryAddress: string | null; deliveryRegion?: string | null }): string | null =>
  [o.deliveryRegion, o.deliveryAddress].filter((s) => s?.trim()).join(', ') || null;
