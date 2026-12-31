
-- CreateTable
CREATE TABLE "appointment_idempotency_keys" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "requestHash" TEXT NOT NULL,
    "appointmentId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "appointment_idempotency_keys_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "appointment_idempotency_keys_createdAt_idx" ON "appointment_idempotency_keys"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "appointment_idempotency_keys_userId_key_key" ON "appointment_idempotency_keys"("userId", "key");

-- AddForeignKey
ALTER TABLE "appointment_idempotency_keys" ADD CONSTRAINT "appointment_idempotency_keys_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "appointment_idempotency_keys" ADD CONSTRAINT "appointment_idempotency_keys_appointmentId_fkey" FOREIGN KEY ("appointmentId") REFERENCES "appointments"("id") ON DELETE CASCADE ON UPDATE CASCADE;

