-- Extend CDC sync coverage to every syncable domain so that "everything in
-- local is in remote": operations (orders + all order-item children, payments,
-- promotions applied), shifts, and IAM (staff, roles, permissions, grants),
-- plus tenant/branch config.
--
-- Deliberately NOT synced (device-local / security artifacts):
--   otp_codes, refresh_tokens  — session + OTP state is per-device; the local
--   backend mints its own tokens (see LOCAL-BACKEND-ARCHITECTURE.md §7).
--   sync_* + _prisma_migrations — engine internals.

SELECT sync_attach(t) FROM unnest(ARRAY[
  -- config
  'tenants', 'branches',
  -- shifts
  'shifts',
  -- operations
  'orders', 'order_items', 'order_item_extras',
  'order_item_combo_slots', 'order_item_combo_slot_options',
  'order_item_combo_slot_option_extras',
  'order_payments', 'order_promotions',
  -- IAM
  'users', 'roles', 'permissions', 'role_permissions',
  'user_roles', 'user_permission_overrides'
]) AS t;
