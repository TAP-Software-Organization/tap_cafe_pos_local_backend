-- CreateTable
CREATE TABLE "order_item_combo_slot_option_extras" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "order_item_combo_slot_option_id" UUID NOT NULL,
    "extra_id" UUID,
    "name_snapshot" VARCHAR(50) NOT NULL,
    "price_delta" DECIMAL(10,2) NOT NULL DEFAULT 0,

    CONSTRAINT "order_item_combo_slot_option_extras_pkey" PRIMARY KEY ("id")
);

-- AddForeignKey
ALTER TABLE "order_item_combo_slot_option_extras" ADD CONSTRAINT "order_item_combo_slot_option_extras_order_item_combo_slot__fkey" FOREIGN KEY ("order_item_combo_slot_option_id") REFERENCES "order_item_combo_slot_options"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_item_combo_slot_option_extras" ADD CONSTRAINT "order_item_combo_slot_option_extras_extra_id_fkey" FOREIGN KEY ("extra_id") REFERENCES "extras"("id") ON DELETE SET NULL ON UPDATE CASCADE;
