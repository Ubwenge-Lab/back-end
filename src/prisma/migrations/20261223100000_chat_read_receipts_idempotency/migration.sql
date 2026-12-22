-- Additive only: read receipts, client idempotency key and notification throttle marker for chat.
ALTER TABLE "chat_messages" ADD COLUMN "readAt" TIMESTAMP(3);
ALTER TABLE "chat_messages" ADD COLUMN "clientMessageId" TEXT;
ALTER TABLE "chat_messages" ADD COLUMN "notifiedAt" TIMESTAMP(3);
-- Backfill: already-read messages get a readAt so clients see a timestamp.
UPDATE "chat_messages" SET "readAt" = "createdAt" WHERE "isRead" = true AND "readAt" IS NULL;
CREATE INDEX "chat_messages_receiverId_isRead_idx" ON "chat_messages"("receiverId", "isRead");
-- NULL clientMessageId rows never collide (Postgres treats NULLs as distinct).
CREATE UNIQUE INDEX "chat_messages_senderId_clientMessageId_key" ON "chat_messages"("senderId", "clientMessageId");
