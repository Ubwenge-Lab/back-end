-- CreateTable
CREATE TABLE "prescription_scans" (
    "id" TEXT NOT NULL,
    "patientId" TEXT NOT NULL,
    "prescriptionId" TEXT,
    "uploadedByUserId" TEXT,
    "objectKey" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "sha256" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "prescription_scans_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "prescription_scans_objectKey_key" ON "prescription_scans"("objectKey");

-- CreateIndex
CREATE INDEX "prescription_scans_patientId_deletedAt_idx" ON "prescription_scans"("patientId", "deletedAt");

-- CreateIndex
CREATE INDEX "prescription_scans_prescriptionId_idx" ON "prescription_scans"("prescriptionId");

-- AddForeignKey
ALTER TABLE "prescription_scans" ADD CONSTRAINT "prescription_scans_patientId_fkey" FOREIGN KEY ("patientId") REFERENCES "patients"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "prescription_scans" ADD CONSTRAINT "prescription_scans_prescriptionId_fkey" FOREIGN KEY ("prescriptionId") REFERENCES "prescriptions"("id") ON DELETE SET NULL ON UPDATE CASCADE;
