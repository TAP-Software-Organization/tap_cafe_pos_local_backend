-- AlterTable
ALTER TABLE "extras" ADD COLUMN "image_id" UUID;

-- AddForeignKey
ALTER TABLE "extras" ADD CONSTRAINT "extras_image_id_fkey" FOREIGN KEY ("image_id") REFERENCES "images"("id") ON DELETE SET NULL ON UPDATE CASCADE;
