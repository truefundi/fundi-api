-- 20261125100000_job_progress_offers_and_document_services already adds this column.
ALTER TABLE "technician_profiles"
ADD COLUMN IF NOT EXISTS "capacityAutoOffline" BOOLEAN NOT NULL DEFAULT false;

WITH active_work AS (
    SELECT j."technicianId", tp."userId", COUNT(*) AS "activeJobCount"
    FROM "jobs" AS j
    JOIN "technician_profiles" AS tp ON tp."id" = j."technicianId"
    WHERE j."status" IN ('ASSIGNED', 'PAUSED')
    GROUP BY j."technicianId", tp."userId"
)
UPDATE "technician_profiles" AS tp
SET
    "availabilityStatus" = CASE
        WHEN active_work."activeJobCount" < 3 THEN 'ONLINE'::"TechnicianAvailability"
        ELSE 'OFFLINE'::"TechnicianAvailability"
    END,
    "capacityAutoOffline" = active_work."activeJobCount" >= 3
FROM active_work
JOIN "users" AS u ON u."id" = active_work."userId"
WHERE tp."id" = active_work."technicianId"
  AND tp."businessType" = 'INDIVIDUAL'
  AND tp."verificationStatus" = 'APPROVED'
  AND u."status" = 'ACTIVE'
  AND u."role" = 'TECHNICIAN'
  AND (
      active_work."activeJobCount" >= 3
      OR tp."availabilityStatus" = 'OFFLINE'
  );
