-- CreateTable
CREATE TABLE "order_idempotency_keys" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "requestHash" TEXT NOT NULL,
    "orderId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "order_idempotency_keys_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "order_idempotency_keys_createdAt_idx" ON "order_idempotency_keys"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "order_idempotency_keys_userId_key_key" ON "order_idempotency_keys"("userId", "key");

-- AddForeignKey
ALTER TABLE "order_idempotency_keys" ADD CONSTRAINT "order_idempotency_keys_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_idempotency_keys" ADD CONSTRAINT "order_idempotency_keys_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

