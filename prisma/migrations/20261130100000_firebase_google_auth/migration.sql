ALTER TABLE "users"
ADD COLUMN "firebaseUid" TEXT;

CREATE UNIQUE INDEX "users_firebaseUid_key"
ON "users"("firebaseUid");

CREATE TABLE "firebase_account_deletions" (
    "id" TEXT NOT NULL,
    "firebaseUid" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "firebase_account_deletions_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "firebase_account_deletions_firebaseUid_key"
ON "firebase_account_deletions"("firebaseUid");

CREATE INDEX "firebase_account_deletions_nextAttemptAt_idx"
ON "firebase_account_deletions"("nextAttemptAt");
