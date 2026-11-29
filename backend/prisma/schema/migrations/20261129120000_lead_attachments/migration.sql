-- A website concept made for one company, sent with that lead's first email.
-- Small images (a few hundred kilobytes), written once, read once at send time.
CREATE TABLE "LeadAttachment" (
    "id" TEXT NOT NULL,
    "leadId" TEXT NOT NULL,
    "filename" VARCHAR(120) NOT NULL,
    "mimeType" VARCHAR(60) NOT NULL,
    "data" BYTEA NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LeadAttachment_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "LeadAttachment_leadId_idx" ON "LeadAttachment"("leadId");

ALTER TABLE "LeadAttachment" ADD CONSTRAINT "LeadAttachment_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "Lead"("id") ON DELETE CASCADE ON UPDATE CASCADE;
