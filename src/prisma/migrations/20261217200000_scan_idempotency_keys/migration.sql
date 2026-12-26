
-- CreateTable
CREATE TABLE "scan_idempotency_keys" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "requestHash" TEXT NOT NULL,
    "scanId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "scan_idempotency_keys_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "scan_idempotency_keys_createdAt_idx" ON "scan_idempotency_keys"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "scan_idempotency_keys_userId_key_key" ON "scan_idempotency_keys"("userId", "key");

-- AddForeignKey
ALTER TABLE "scan_idempotency_keys" ADD CONSTRAINT "scan_idempotency_keys_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "scan_idempotency_keys" ADD CONSTRAINT "scan_idempotency_keys_scanId_fkey" FOREIGN KEY ("scanId") REFERENCES "prescription_scans"("id") ON DELETE CASCADE ON UPDATE CASCADE;

