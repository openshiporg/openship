-- The column was added nullable, but the schema reads it as a required string.
-- Existing connections have no secret yet, which the app stores as ''.
UPDATE "Shop" SET "webhookSecret" = '' WHERE "webhookSecret" IS NULL;
UPDATE "Channel" SET "webhookSecret" = '' WHERE "webhookSecret" IS NULL;

ALTER TABLE "Shop" ALTER COLUMN "webhookSecret" SET DEFAULT '';
ALTER TABLE "Shop" ALTER COLUMN "webhookSecret" SET NOT NULL;
ALTER TABLE "Channel" ALTER COLUMN "webhookSecret" SET DEFAULT '';
ALTER TABLE "Channel" ALTER COLUMN "webhookSecret" SET NOT NULL;
