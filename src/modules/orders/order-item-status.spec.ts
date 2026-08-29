import { isBillable, orderItemStatus, OrderItemStatusSource } from './order-item-status';

const base: OrderItemStatusSource = {
  lockedAt: null,
  printedAt: null,
  kitchenStatus: 'PENDING',
  served: false,
  cancelRequestedAt: null,
  cancelledAt: null,
};

const at = (h: number) => new Date(`2026-08-26T${String(h).padStart(2, '0')}:00:00Z`);

describe('orderItemStatus', () => {
  it('a line nobody has accepted yet is pending', () => {
    expect(orderItemStatus(base)).toBe('PENDING');
  });

  it('accepted but not yet on a ticket', () => {
    expect(orderItemStatus({ ...base, lockedAt: at(9) })).toBe('ACCEPTED');
  });

  it('printed means the kitchen has it', () => {
    expect(orderItemStatus({ ...base, lockedAt: at(9), printedAt: at(9) })).toBe('SENT');
  });

  it('follows the kitchen once it starts', () => {
    const sent = { ...base, lockedAt: at(9), printedAt: at(9) };
    expect(orderItemStatus({ ...sent, kitchenStatus: 'COOKING' })).toBe('COOKING');
    expect(orderItemStatus({ ...sent, kitchenStatus: 'READY' })).toBe('READY');
  });

  it('served outranks ready', () => {
    expect(
      orderItemStatus({ ...base, printedAt: at(9), kitchenStatus: 'READY', served: true }),
    ).toBe('SERVED');
  });

  it('a pending refusal outranks served', () => {
    // The guest sent it back after it landed on the table.
    expect(
      orderItemStatus({ ...base, served: true, cancelRequestedAt: at(10) }),
    ).toBe('CANCEL_REQUESTED');
  });

  it('a settled refusal outranks a pending one', () => {
    expect(
      orderItemStatus({
        ...base,
        served: true,
        cancelRequestedAt: at(10),
        cancelledAt: at(10),
      }),
    ).toBe('CANCELLED');
  });

  it('a refusal on a dish that never reached the kitchen still reads as cancelled', () => {
    expect(orderItemStatus({ ...base, cancelledAt: at(10) })).toBe('CANCELLED');
  });
});

describe('isBillable', () => {
  it('a live line is billed', () => {
    expect(isBillable({ cancelledAt: null, chargeGuest: false })).toBe(true);
  });

  it('a written-off refusal is not', () => {
    expect(isBillable({ cancelledAt: at(10), chargeGuest: false })).toBe(false);
  });

  it('a refusal the cashier decided to charge for still is', () => {
    expect(isBillable({ cancelledAt: at(10), chargeGuest: true })).toBe(true);
  });

  it('chargeGuest on a live line changes nothing', () => {
    // The flag only means anything once there is a cancellation to settle.
    expect(isBillable({ cancelledAt: null, chargeGuest: true })).toBe(true);
  });
});
