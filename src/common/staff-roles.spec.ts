import { roleNamesOf, staffRolesByUser, staffRoleWhere } from './staff-roles';

describe('staff roles next to a name', () => {
  it('keeps the order roles were given and drops repeats', () => {
    expect(
      roleNamesOf([{ role: { name: 'WAITER' } }, { role: null }, { role: { name: 'CASHIER' } }, { role: { name: 'WAITER' } }]),
    ).toEqual(['WAITER', 'CASHIER']);
    expect(roleNamesOf(undefined)).toEqual([]);
  });

  it('reads this branch and company-wide roles only', () => {
    expect(staffRoleWhere('b1')).toEqual({
      isActive: true,
      OR: [{ branchId: 'b1' }, { branchId: null, tenantId: { not: null } }],
    });
  });

  it('asks once for everyone, and not at all for nobody', async () => {
    const findMany = jest.fn().mockResolvedValue([
      { userId: 'u1', role: { name: 'WAITER' } },
      { userId: 'u1', role: { name: 'CASHIER' } },
      { userId: 'u2', role: { name: 'COOK' } },
      { userId: 'u1', role: { name: 'WAITER' } },
    ]);
    const prisma = { userRole: { findMany } } as never;
    const by = await staffRolesByUser(prisma, 'b1', ['u1', 'u2', null, 'u1']);
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany.mock.calls[0][0].where.userId).toEqual({ in: ['u1', 'u2'] });
    expect(by.get('u1')).toEqual(['WAITER', 'CASHIER']);
    expect(by.get('u2')).toEqual(['COOK']);

    const none = await staffRolesByUser(prisma, 'b1', [null, undefined]);
    expect(none.size).toBe(0);
    expect(findMany).toHaveBeenCalledTimes(1);
  });
});
