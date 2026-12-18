-- CreateTable
CREATE TABLE "hospital_departments" (
    "id" TEXT NOT NULL,
    "hospitalId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "hospital_departments_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "hospital_departments_hospitalId_idx" ON "hospital_departments"("hospitalId");

-- CreateIndex
CREATE UNIQUE INDEX "hospital_departments_hospitalId_name_key" ON "hospital_departments"("hospitalId", "name");

-- AddForeignKey
ALTER TABLE "hospital_departments" ADD CONSTRAINT "hospital_departments_hospitalId_fkey" FOREIGN KEY ("hospitalId") REFERENCES "hospitals"("id") ON DELETE CASCADE ON UPDATE CASCADE;

