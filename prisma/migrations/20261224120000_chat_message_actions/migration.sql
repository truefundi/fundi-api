-- AlterEnum
ALTER TYPE "ChatMessageType" ADD VALUE IF NOT EXISTS 'LOCATION';
ALTER TYPE "ChatMessageType" ADD VALUE IF NOT EXISTS 'CONTACT';

-- AlterTable
ALTER TABLE "chat_messages"
  ADD COLUMN "waveform" INTEGER[] DEFAULT ARRAY[]::INTEGER[],
  ADD COLUMN "payload" JSONB,
  ADD COLUMN "replyToId" TEXT,
  ADD COLUMN "deliveredAt" TIMESTAMP(3);

-- A message that was read had been delivered.
UPDATE "chat_messages" AS message
SET "deliveredAt" = receipt."readAt"
FROM (
  SELECT "messageId", MIN("readAt") AS "readAt"
  FROM "chat_message_reads"
  GROUP BY "messageId"
) AS receipt
WHERE receipt."messageId" = message."id";

-- AlterTable
ALTER TABLE "conversations"
  ADD COLUMN "customerReadAt" TIMESTAMP(3),
  ADD COLUMN "technicianReadAt" TIMESTAMP(3);

-- Offers sent before this feature do not all become unread.
UPDATE "conversations"
SET "customerReadAt" = CURRENT_TIMESTAMP, "technicianReadAt" = CURRENT_TIMESTAMP;

-- CreateTable
CREATE TABLE "chat_message_reactions" (
  "id" TEXT NOT NULL,
  "messageId" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "emoji" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "chat_message_reactions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "chat_message_hidden" (
  "id" TEXT NOT NULL,
  "messageId" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "chat_message_hidden_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "chat_messages_replyToId_idx" ON "chat_messages"("replyToId");
CREATE UNIQUE INDEX "chat_message_reactions_messageId_userId_key" ON "chat_message_reactions"("messageId", "userId");
CREATE UNIQUE INDEX "chat_message_hidden_messageId_userId_key" ON "chat_message_hidden"("messageId", "userId");

-- AddForeignKey
ALTER TABLE "chat_messages" ADD CONSTRAINT "chat_messages_replyToId_fkey" FOREIGN KEY ("replyToId") REFERENCES "chat_messages"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "chat_message_reactions" ADD CONSTRAINT "chat_message_reactions_messageId_fkey" FOREIGN KEY ("messageId") REFERENCES "chat_messages"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "chat_message_reactions" ADD CONSTRAINT "chat_message_reactions_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "chat_message_hidden" ADD CONSTRAINT "chat_message_hidden_messageId_fkey" FOREIGN KEY ("messageId") REFERENCES "chat_messages"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "chat_message_hidden" ADD CONSTRAINT "chat_message_hidden_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
