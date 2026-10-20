import { Reflector } from '@nestjs/core';
import { PERMISSION_KEY } from '../../common/decorators/require-permission.decorator';
import { PaymentsController } from './payments.controller';

const required = (handler: keyof PaymentsController) =>
  new Reflector().get<string[]>(PERMISSION_KEY, PaymentsController.prototype[handler]);

describe('who may use the payment routes', () => {
  it('lets a cashier give a courier their money back', () => {
    // The right a cashier takes payments with opens it, as do the general
    // void/refund rights — any one of them (the guard reads them as "or").
    expect(required('courierReturned')).toEqual([
      'payments.capture',
      'payments.void',
      'payments.refund',
    ]);
  });

  it('does not widen voiding or refunding for anyone', () => {
    expect(required('voidPayment')).toEqual(['payments.void']);
    expect(required('refundPayment')).toEqual(['payments.refund']);
  });
});
