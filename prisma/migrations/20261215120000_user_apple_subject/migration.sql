-- AlterTable
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "appleSubject" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "users_appleSubject_key" ON "users"("appleSubject");
