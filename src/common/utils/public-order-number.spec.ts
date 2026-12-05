import { publicOrderNumber } from './public-order-number';

describe('publicOrderNumber', () => {
  it('counts 1…100 and starts again at 1', () => {
    expect(publicOrderNumber(1)).toBe(1);
    expect(publicOrderNumber(99)).toBe(99);
    expect(publicOrderNumber(100)).toBe(100);
    expect(publicOrderNumber(101)).toBe(1);
    expect(publicOrderNumber(102)).toBe(2);
    expect(publicOrderNumber(200)).toBe(100);
    expect(publicOrderNumber(2318)).toBe(18);
  });

  it('leaves a number it cannot place as it is', () => {
    expect(publicOrderNumber(0)).toBe(0);
  });
});
