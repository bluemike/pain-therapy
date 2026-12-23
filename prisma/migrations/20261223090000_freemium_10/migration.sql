-- Freemium limit from 20 to 10 patients (Mike, 2026-12-23). Only if nobody changed it in the platform area meanwhile.
-- As in updatePlan(), practices on the plan may be notified again once they reach the new limit.
UPDATE "Practice" SET "limitNotifiedAt" = NULL
  WHERE "planId" = 'freemium' AND EXISTS (SELECT 1 FROM "Plan" WHERE "id" = 'freemium' AND "patientLimit" = 20);
UPDATE "Plan" SET "patientLimit" = 10 WHERE "id" = 'freemium' AND "patientLimit" = 20;
