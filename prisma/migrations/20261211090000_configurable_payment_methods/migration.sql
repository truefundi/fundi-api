CREATE TABLE "checkout_payment_methods" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "paymentCode" TEXT,
    "instructions" TEXT,
    "isEnabled" BOOLEAN NOT NULL DEFAULT true,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "checkout_payment_methods_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "checkout_payment_methods_code_key"
ON "checkout_payment_methods"("code");
CREATE INDEX "checkout_payment_methods_isEnabled_sortOrder_idx"
ON "checkout_payment_methods"("isEnabled", "sortOrder");

INSERT INTO "checkout_payment_methods"
    ("id", "code", "name", "paymentCode", "instructions", "isEnabled", "sortOrder", "updatedAt")
VALUES
    (
        '00000000-0000-4000-8000-000000000001',
        'MTN',
        'MTN Mobile Money',
        NULL,
        'Dial *182*8*1*, enter the merchant code, then confirm the amount with your PIN.',
        true,
        10,
        CURRENT_TIMESTAMP
    ),
    (
        '00000000-0000-4000-8000-000000000002',
        'AIRTEL',
        'Airtel Money',
        NULL,
        'Open Airtel Money, choose Pay merchant, enter the code and amount, then confirm with your PIN.',
        true,
        20,
        CURRENT_TIMESTAMP
    );

ALTER TABLE "payment_claims"
ALTER COLUMN "paymentMethod" TYPE TEXT USING "paymentMethod"::TEXT;

DROP TYPE "PaymentClaimMethod";
