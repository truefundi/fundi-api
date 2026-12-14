ALTER TABLE "users" ALTER COLUMN "phoneNumber" DROP NOT NULL;

ALTER TABLE "users" ADD COLUMN "googleSubject" TEXT;

CREATE UNIQUE INDEX "users_googleSubject_key" ON "users"("googleSubject");
