ALTER TABLE "payment_provider_settings"
ADD COLUMN "isEnabled" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "paymentCode" TEXT,
ADD COLUMN "instructions" TEXT;
