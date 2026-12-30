-- AlterTable
ALTER TABLE "payment_claims"
  ADD COLUMN "payerName" TEXT,
  ADD COLUMN "screenshotObjectKey" TEXT,
  ADD COLUMN "screenshotMimeType" TEXT;
