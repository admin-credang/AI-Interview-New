-- Aptitude test. Run after 001. Safe to run twice.
-- The backend also creates these tables by itself when it starts.
BEGIN;
CREATE TABLE IF NOT EXISTS aptitude_tests (
	id UUID NOT NULL, 
	company_id UUID NOT NULL, 
	job_id UUID NOT NULL, 
	enabled BOOLEAN NOT NULL, 
	duration_min INTEGER NOT NULL, 
	pass_mark INTEGER NOT NULL, 
	link_days INTEGER NOT NULL, 
	questions JSON NOT NULL, 
	updated_by UUID, 
	created_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
	updated_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
	PRIMARY KEY (id), 
	FOREIGN KEY(company_id) REFERENCES companies (id) ON DELETE CASCADE, 
	FOREIGN KEY(job_id) REFERENCES jobs (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS ix_aptitude_tests_company_id ON aptitude_tests (company_id);
CREATE UNIQUE INDEX IF NOT EXISTS ix_aptitude_tests_job_id ON aptitude_tests (job_id);
-- keeps the table private from Supabase's public API; the backend is not affected
ALTER TABLE aptitude_tests ENABLE ROW LEVEL SECURITY;
CREATE TABLE IF NOT EXISTS aptitude_attempts (
	id UUID NOT NULL, 
	company_id UUID NOT NULL, 
	application_id UUID NOT NULL, 
	status VARCHAR(20) NOT NULL, 
	questions JSON NOT NULL, 
	duration_min INTEGER NOT NULL, 
	pass_mark INTEGER NOT NULL, 
	answers JSON NOT NULL, 
	score INTEGER, 
	correct INTEGER, 
	timed_out BOOLEAN NOT NULL, 
	sent_by UUID, 
	sent_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
	expires_at TIMESTAMP WITH TIME ZONE NOT NULL, 
	started_at TIMESTAMP WITH TIME ZONE, 
	deadline_at TIMESTAMP WITH TIME ZONE, 
	submitted_at TIMESTAMP WITH TIME ZONE, 
	PRIMARY KEY (id), 
	FOREIGN KEY(company_id) REFERENCES companies (id) ON DELETE CASCADE, 
	FOREIGN KEY(application_id) REFERENCES applications (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS ix_aptitude_attempts_application_id ON aptitude_attempts (application_id);
CREATE INDEX IF NOT EXISTS ix_aptitude_attempts_company_id ON aptitude_attempts (company_id);
CREATE INDEX IF NOT EXISTS ix_aptitude_attempts_status ON aptitude_attempts (status);
-- keeps the table private from Supabase's public API; the backend is not affected
ALTER TABLE aptitude_attempts ENABLE ROW LEVEL SECURITY;
COMMIT;
