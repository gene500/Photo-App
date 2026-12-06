-- AlterTable
ALTER TABLE "Stop" ADD COLUMN "updatedById" TEXT REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- CreateTable
CREATE TABLE "TripActivity" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "tripId" TEXT NOT NULL,
    "userId" TEXT,
    "userName" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "stopName" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "TripActivity_tripId_fkey" FOREIGN KEY ("tripId") REFERENCES "Trip" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "TripActivity_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateIndex
CREATE INDEX "TripActivity_tripId_createdAt_idx" ON "TripActivity"("tripId", "createdAt");

-- CreateIndex
CREATE INDEX "TripActivity_userId_idx" ON "TripActivity"("userId");

-- CreateIndex
CREATE INDEX "Stop_updatedById_idx" ON "Stop"("updatedById");
