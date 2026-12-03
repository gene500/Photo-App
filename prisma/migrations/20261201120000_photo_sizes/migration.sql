-- CreateTable
CREATE TABLE "PhotoFile" (
    "photoUrl" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "bytes" INTEGER NOT NULL,
    "pendingUntil" BIGINT,
    CONSTRAINT "PhotoFile_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE INDEX "PhotoFile_userId_idx" ON "PhotoFile"("userId");
