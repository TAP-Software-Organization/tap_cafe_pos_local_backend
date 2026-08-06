-- AlterTable
ALTER TABLE "combos" ADD COLUMN "is_stoplisted" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "combos" ADD COLUMN "stoplisted_at" TIMESTAMPTZ(6);
