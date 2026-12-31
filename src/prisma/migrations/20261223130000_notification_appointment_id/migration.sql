-- Additive only: nullable deep-link id on notifications (used by NEW_CHAT_MESSAGE). No FK so deleting an appointment never touches notifications.
ALTER TABLE "notifications" ADD COLUMN "appointmentId" TEXT;
-- Last-message-per-thread lookup for GET /chat/threads (DISTINCT ON appointmentId ordered by createdAt desc).
CREATE INDEX "chat_messages_appointmentId_createdAt_idx" ON "chat_messages"("appointmentId", "createdAt" DESC);
