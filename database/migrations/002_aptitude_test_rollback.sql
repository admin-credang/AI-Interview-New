-- Deletes the aptitude tests, questions and results. Nothing else is touched.
BEGIN;
DROP TABLE IF EXISTS aptitude_attempts;
DROP TABLE IF EXISTS aptitude_tests;
COMMIT;
