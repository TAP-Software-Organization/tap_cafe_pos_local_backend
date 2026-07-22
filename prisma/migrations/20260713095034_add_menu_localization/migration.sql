/*
  Warnings:

  - You are about to drop the column `name` on the `categories` table. All the data in the column will be lost.
  - You are about to drop the column `name` on the `combo_slots` table. All the data in the column will be lost.
  - You are about to drop the column `description` on the `combos` table. All the data in the column will be lost.
  - You are about to drop the column `name` on the `combos` table. All the data in the column will be lost.
  - You are about to drop the column `description` on the `dishes` table. All the data in the column will be lost.
  - You are about to drop the column `name` on the `dishes` table. All the data in the column will be lost.
  - You are about to drop the column `name` on the `extras` table. All the data in the column will be lost.
  - Added the required column `name_en` to the `categories` table without a default value. This is not possible if the table is not empty.
  - Added the required column `name_en` to the `combo_slots` table without a default value. This is not possible if the table is not empty.
  - Added the required column `name_en` to the `combos` table without a default value. This is not possible if the table is not empty.
  - Added the required column `name_en` to the `dishes` table without a default value. This is not possible if the table is not empty.
  - Added the required column `name_en` to the `extras` table without a default value. This is not possible if the table is not empty.

*/
-- AlterTable
ALTER TABLE "categories" DROP COLUMN "name",
ADD COLUMN     "name_en" VARCHAR(50) NOT NULL,
ADD COLUMN     "name_ru" VARCHAR(50),
ADD COLUMN     "name_tm" VARCHAR(50);

-- AlterTable
ALTER TABLE "combo_slots" DROP COLUMN "name",
ADD COLUMN     "name_en" VARCHAR(50) NOT NULL,
ADD COLUMN     "name_ru" VARCHAR(50),
ADD COLUMN     "name_tm" VARCHAR(50);

-- AlterTable
ALTER TABLE "combos" DROP COLUMN "description",
DROP COLUMN "name",
ADD COLUMN     "description_en" VARCHAR(250),
ADD COLUMN     "description_ru" VARCHAR(250),
ADD COLUMN     "description_tm" VARCHAR(250),
ADD COLUMN     "name_en" VARCHAR(50) NOT NULL,
ADD COLUMN     "name_ru" VARCHAR(50),
ADD COLUMN     "name_tm" VARCHAR(50);

-- AlterTable
ALTER TABLE "dishes" DROP COLUMN "description",
DROP COLUMN "name",
ADD COLUMN     "description_en" VARCHAR(250),
ADD COLUMN     "description_ru" VARCHAR(250),
ADD COLUMN     "description_tm" VARCHAR(250),
ADD COLUMN     "name_en" VARCHAR(250) NOT NULL,
ADD COLUMN     "name_ru" VARCHAR(250),
ADD COLUMN     "name_tm" VARCHAR(250);

-- AlterTable
ALTER TABLE "extras" DROP COLUMN "name",
ADD COLUMN     "name_en" VARCHAR(50) NOT NULL,
ADD COLUMN     "name_ru" VARCHAR(50),
ADD COLUMN     "name_tm" VARCHAR(50);
