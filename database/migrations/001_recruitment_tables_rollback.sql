-- Removes ONLY the TalentFlow recruitment tables, WITH all data in them.
-- Take a backup first (pg_dump). The old lc_* tables are not touched.

BEGIN;
DROP TABLE IF EXISTS recruit_email_verifications;
DROP TABLE IF EXISTS reminder_log;
DROP TABLE IF EXISTS round_feedback;
DROP TABLE IF EXISTS assignment_tasks;
DROP TABLE IF EXISTS application_rounds;
DROP TABLE IF EXISTS recruit_settings;
DROP TABLE IF EXISTS onboarding_tasks;
DROP TABLE IF EXISTS offers;
DROP TABLE IF EXISTS recruit_notifications;
DROP TABLE IF EXISTS interview_schedules;
DROP TABLE IF EXISTS ai_suggestions;
DROP TABLE IF EXISTS stage_moves;
DROP TABLE IF EXISTS pipeline_stages;
DROP TABLE IF EXISTS candidate_activities;
DROP TABLE IF EXISTS applications;
DROP TABLE IF EXISTS candidates;
DROP TABLE IF EXISTS jobs;
DROP TABLE IF EXISTS company_members;
DROP TABLE IF EXISTS companies;
COMMIT;
