CREATE TYPE "JobApprovalStatus" AS ENUM ('PENDING', 'APPROVED', 'DECLINED');

CREATE TYPE "JobSettlementMethod" AS ENUM ('FUNDI', 'CASH', 'MOBILE_MONEY', 'OTHER');

ALTER TABLE "jobs"
ADD COLUMN "diagnosis" TEXT,
ADD COLUMN "repairQuote" JSONB,
ADD COLUMN "repairQuoteStatus" "JobApprovalStatus",
ADD COLUMN "repairQuoteSubmittedAt" TIMESTAMP(3),
ADD COLUMN "repairQuoteRespondedAt" TIMESTAMP(3),
ADD COLUMN "additionalWork" JSONB,
ADD COLUMN "additionalWorkStatus" "JobApprovalStatus",
ADD COLUMN "additionalWorkSubmittedAt" TIMESTAMP(3),
ADD COLUMN "additionalWorkRespondedAt" TIMESTAMP(3),
ADD COLUMN "repairSettlementMethod" "JobSettlementMethod",
ADD COLUMN "repairSettlementAmount" INTEGER,
ADD COLUMN "repairSettlementRecordedAt" TIMESTAMP(3),
ADD COLUMN "repairSettlementRecordedById" TEXT;

ALTER TABLE "jobs"
ADD CONSTRAINT "jobs_repairSettlementRecordedById_fkey"
FOREIGN KEY ("repairSettlementRecordedById") REFERENCES "users"("id")
ON DELETE SET NULL ON UPDATE CASCADE;

CREATE INDEX "jobs_repairSettlementRecordedById_idx"
ON "jobs"("repairSettlementRecordedById");
