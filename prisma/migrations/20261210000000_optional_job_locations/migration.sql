ALTER TABLE "jobs"
  ALTER COLUMN "latitude" DROP NOT NULL,
  ALTER COLUMN "longitude" DROP NOT NULL;

ALTER TABLE "job_offers"
  ALTER COLUMN "distanceMeters" DROP NOT NULL;
