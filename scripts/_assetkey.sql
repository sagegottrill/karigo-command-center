\pset pager off
ALTER TABLE "Conversation" ADD COLUMN IF NOT EXISTS "assetKey" TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS "Conversation_assetKey_key" ON "Conversation" ("assetKey");
select column_name, data_type from information_schema.columns where table_name = 'Conversation' order by ordinal_position;
