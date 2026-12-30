-- Run once on each existing DEVELOPMENT database, only if "prisma migrate dev" says
-- the two migrations below were "modified after they were applied" and asks to reset:
--   npx prisma db execute --schema prisma/schema.prisma --file prisma/sync-edited-migration-checksums.sql
-- They were edited to skip what earlier migrations already create. This records the
-- new file checksums; it changes no tables or data. "migrate deploy" does not need it.
UPDATE "_prisma_migrations"
SET "checksum" = 'ca4d3411bbbd623b3eee80cf7d8d0c4fdecf144601c66b07b5595ae785ede8aa'
WHERE "migration_name" = '20261209090000_push_tokens'
  AND "checksum" = '82a228d1e05c951608d7e3b31474d4839bb035a29ff60b08818ff996351ca2e0';

UPDATE "_prisma_migrations"
SET "checksum" = 'c056ac0bc6fba53ccd961b83b78f07c579aa2f0e5c075f8d832706ba4615ecd3'
WHERE "migration_name" = '20261212090000_technician_job_capacity'
  AND "checksum" = 'c3e636948651af08209800776efcea46e82da058705d60dc10cfb04498b325eb';
