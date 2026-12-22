-- TalentFlow recruitment tables (additive: creates missing tables and indexes only).
-- The backend runs the same step by itself at startup; use this file when your
-- database user may not create tables, or to review the change first.
-- Safe to run more than once. Nothing existing is altered or deleted.
-- Generated from app/recruitment.py tables().

BEGIN;

CREATE TABLE IF NOT EXISTS companies (
	id UUID NOT NULL, 
	name VARCHAR(160) NOT NULL, 
	logo_url VARCHAR(500), 
	email VARCHAR(254), 
	website VARCHAR(300), 
	industry VARCHAR(120), 
	description TEXT, 
	location VARCHAR(200), 
	recruiter_name VARCHAR(120), 
	recruiter_email VARCHAR(254), 
	recruiter_phone VARCHAR(40), 
	created_by UUID NOT NULL, 
	archived_at TIMESTAMP WITH TIME ZONE, 
	created_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
	updated_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
	PRIMARY KEY (id), 
	FOREIGN KEY(created_by) REFERENCES users (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS ix_companies_created_by ON companies (created_by);

CREATE TABLE IF NOT EXISTS company_members (
	id UUID NOT NULL, 
	company_id UUID NOT NULL, 
	user_id UUID NOT NULL, 
	role VARCHAR(20) NOT NULL, 
	created_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT uq_company_member UNIQUE (company_id, user_id), 
	FOREIGN KEY(company_id) REFERENCES companies (id) ON DELETE CASCADE, 
	FOREIGN KEY(user_id) REFERENCES users (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS ix_company_members_company_id ON company_members (company_id);
CREATE INDEX IF NOT EXISTS ix_company_members_user_id ON company_members (user_id);

CREATE TABLE IF NOT EXISTS jobs (
	id UUID NOT NULL, 
	company_id UUID NOT NULL, 
	title VARCHAR(160) NOT NULL, 
	department VARCHAR(120), 
	description TEXT, 
	experience_required VARCHAR(60), 
	experience_min INTEGER, 
	experience_max INTEGER, 
	employment_type VARCHAR(40), 
	location VARCHAR(200), 
	required_skills JSON NOT NULL, 
	open_positions INTEGER NOT NULL, 
	salary_min INTEGER, 
	salary_max INTEGER, 
	salary_currency VARCHAR(8), 
	status VARCHAR(20) NOT NULL, 
	deadline DATE, 
	interview_id UUID, 
	created_by UUID NOT NULL, 
	created_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
	updated_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
	PRIMARY KEY (id), 
	FOREIGN KEY(company_id) REFERENCES companies (id) ON DELETE CASCADE, 
	FOREIGN KEY(interview_id) REFERENCES interviews (id) ON DELETE SET NULL, 
	FOREIGN KEY(created_by) REFERENCES users (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS ix_jobs_company_id ON jobs (company_id);
CREATE INDEX IF NOT EXISTS ix_jobs_status ON jobs (status);

CREATE TABLE IF NOT EXISTS candidates (
	id UUID NOT NULL, 
	company_id UUID NOT NULL, 
	user_id UUID, 
	name VARCHAR(160) NOT NULL, 
	email VARCHAR(254) NOT NULL, 
	phone VARCHAR(40), 
	location VARCHAR(200), 
	linkedin_url VARCHAR(300), 
	current_title VARCHAR(160), 
	experience_years FLOAT, 
	skills JSON NOT NULL, 
	education JSON NOT NULL, 
	summary TEXT, 
	source VARCHAR(60), 
	resume_filename VARCHAR(200), 
	resume_content_type VARCHAR(100), 
	resume_size INTEGER, 
	resume_data BYTEA, 
	resume_text TEXT, 
	resume_parsed_by VARCHAR(20), 
	resume_uploaded_at TIMESTAMP WITH TIME ZONE, 
	created_by UUID, 
	created_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
	updated_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT uq_candidate_company_email UNIQUE (company_id, email), 
	FOREIGN KEY(company_id) REFERENCES companies (id) ON DELETE CASCADE, 
	FOREIGN KEY(user_id) REFERENCES users (id) ON DELETE SET NULL, 
	FOREIGN KEY(created_by) REFERENCES users (id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS ix_candidates_company_id ON candidates (company_id);
CREATE INDEX IF NOT EXISTS ix_candidates_user_id ON candidates (user_id);

CREATE TABLE IF NOT EXISTS applications (
	id UUID NOT NULL, 
	candidate_id UUID NOT NULL, 
	job_id UUID NOT NULL, 
	company_id UUID NOT NULL, 
	status VARCHAR(20) NOT NULL, 
	current_stage VARCHAR(120) NOT NULL, 
	final_decision VARCHAR(20), 
	match_score INTEGER, 
	match_details JSON NOT NULL, 
	source VARCHAR(60), 
	applied_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
	updated_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT uq_application_candidate_job UNIQUE (candidate_id, job_id), 
	FOREIGN KEY(candidate_id) REFERENCES candidates (id) ON DELETE CASCADE, 
	FOREIGN KEY(job_id) REFERENCES jobs (id) ON DELETE CASCADE, 
	FOREIGN KEY(company_id) REFERENCES companies (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS ix_applications_candidate_id ON applications (candidate_id);
CREATE INDEX IF NOT EXISTS ix_applications_company_id ON applications (company_id);
CREATE INDEX IF NOT EXISTS ix_applications_job_id ON applications (job_id);
CREATE INDEX IF NOT EXISTS ix_applications_status ON applications (status);

CREATE TABLE IF NOT EXISTS candidate_activities (
	id UUID NOT NULL, 
	company_id UUID NOT NULL, 
	candidate_id UUID NOT NULL, 
	application_id UUID, 
	actor_id UUID, 
	actor_kind VARCHAR(20) NOT NULL, 
	action VARCHAR(60) NOT NULL, 
	message TEXT NOT NULL, 
	details JSON NOT NULL, 
	created_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
	PRIMARY KEY (id), 
	FOREIGN KEY(company_id) REFERENCES companies (id) ON DELETE CASCADE, 
	FOREIGN KEY(candidate_id) REFERENCES candidates (id) ON DELETE CASCADE, 
	FOREIGN KEY(application_id) REFERENCES applications (id) ON DELETE CASCADE, 
	FOREIGN KEY(actor_id) REFERENCES users (id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS ix_candidate_activities_application_id ON candidate_activities (application_id);
CREATE INDEX IF NOT EXISTS ix_candidate_activities_candidate_id ON candidate_activities (candidate_id);
CREATE INDEX IF NOT EXISTS ix_candidate_activities_company_id ON candidate_activities (company_id);
CREATE INDEX IF NOT EXISTS ix_candidate_activities_created_at ON candidate_activities (created_at);

CREATE TABLE IF NOT EXISTS pipeline_stages (
	id UUID NOT NULL, 
	company_id UUID NOT NULL, 
	job_id UUID, 
	key VARCHAR(60) NOT NULL, 
	name VARCHAR(120) NOT NULL, 
	kind VARCHAR(20) NOT NULL, 
	position INTEGER NOT NULL, 
	color VARCHAR(20), 
	automation JSON NOT NULL, 
	created_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT uq_pipeline_stage_key UNIQUE (company_id, job_id, key), 
	FOREIGN KEY(company_id) REFERENCES companies (id) ON DELETE CASCADE, 
	FOREIGN KEY(job_id) REFERENCES jobs (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS ix_pipeline_stages_company_id ON pipeline_stages (company_id);
CREATE INDEX IF NOT EXISTS ix_pipeline_stages_job_id ON pipeline_stages (job_id);

CREATE TABLE IF NOT EXISTS stage_moves (
	id UUID NOT NULL, 
	application_id UUID NOT NULL, 
	company_id UUID NOT NULL, 
	from_stage VARCHAR(60), 
	to_stage VARCHAR(60) NOT NULL, 
	actor_id UUID, 
	actor_kind VARCHAR(20) NOT NULL, 
	note TEXT, 
	created_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
	PRIMARY KEY (id), 
	FOREIGN KEY(application_id) REFERENCES applications (id) ON DELETE CASCADE, 
	FOREIGN KEY(company_id) REFERENCES companies (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS ix_stage_moves_application_id ON stage_moves (application_id);
CREATE INDEX IF NOT EXISTS ix_stage_moves_company_id ON stage_moves (company_id);
CREATE INDEX IF NOT EXISTS ix_stage_moves_created_at ON stage_moves (created_at);

CREATE TABLE IF NOT EXISTS ai_suggestions (
	id UUID NOT NULL, 
	company_id UUID NOT NULL, 
	application_id UUID NOT NULL, 
	kind VARCHAR(30) NOT NULL, 
	source VARCHAR(30) NOT NULL, 
	title VARCHAR(300) NOT NULL, 
	reason TEXT NOT NULL, 
	payload JSON NOT NULL, 
	status VARCHAR(20) NOT NULL, 
	decided_by UUID, 
	decided_at TIMESTAMP WITH TIME ZONE, 
	created_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
	PRIMARY KEY (id), 
	FOREIGN KEY(company_id) REFERENCES companies (id) ON DELETE CASCADE, 
	FOREIGN KEY(application_id) REFERENCES applications (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS ix_ai_suggestions_application_id ON ai_suggestions (application_id);
CREATE INDEX IF NOT EXISTS ix_ai_suggestions_company_id ON ai_suggestions (company_id);
CREATE INDEX IF NOT EXISTS ix_ai_suggestions_status ON ai_suggestions (status);

CREATE TABLE IF NOT EXISTS interview_schedules (
	id UUID NOT NULL, 
	company_id UUID NOT NULL, 
	application_id UUID NOT NULL, 
	stage_key VARCHAR(60), 
	kind VARCHAR(20) NOT NULL, 
	mode VARCHAR(20) NOT NULL, 
	title VARCHAR(300) NOT NULL, 
	start_at TIMESTAMP WITH TIME ZONE, 
	duration_min INTEGER NOT NULL, 
	meeting_link VARCHAR(500), 
	location VARCHAR(300), 
	calendar_event_id VARCHAR(200), 
	interviewers JSON NOT NULL, 
	notes TEXT, 
	status VARCHAR(20) NOT NULL, 
	interview_id UUID, 
	invite_code VARCHAR(120), 
	session_id UUID, 
	ai_score INTEGER, 
	rating INTEGER, 
	recommendation VARCHAR(20), 
	feedback TEXT, 
	feedback_by UUID, 
	reminder_sent_at TIMESTAMP WITH TIME ZONE, 
	created_by UUID, 
	created_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
	updated_at TIMESTAMP WITH TIME ZONE NOT NULL, 
	PRIMARY KEY (id), 
	FOREIGN KEY(company_id) REFERENCES companies (id) ON DELETE CASCADE, 
	FOREIGN KEY(application_id) REFERENCES applications (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS ix_interview_schedules_application_id ON interview_schedules (application_id);
CREATE INDEX IF NOT EXISTS ix_interview_schedules_company_id ON interview_schedules (company_id);
CREATE INDEX IF NOT EXISTS ix_interview_schedules_start_at ON interview_schedules (start_at);
CREATE INDEX IF NOT EXISTS ix_interview_schedules_status ON interview_schedules (status);

CREATE TABLE IF NOT EXISTS recruit_notifications (
	id UUID NOT NULL, 
	company_id UUID, 
	user_id UUID, 
	candidate_id UUID, 
	kind VARCHAR(40) NOT NULL, 
	title VARCHAR(300) NOT NULL, 
	body TEXT NOT NULL, 
	link VARCHAR(500), 
	email_status VARCHAR(200), 
	read_at TIMESTAMP WITH TIME ZONE, 
	created_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
	PRIMARY KEY (id), 
	FOREIGN KEY(company_id) REFERENCES companies (id) ON DELETE CASCADE, 
	FOREIGN KEY(candidate_id) REFERENCES candidates (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS ix_recruit_notifications_candidate_id ON recruit_notifications (candidate_id);
CREATE INDEX IF NOT EXISTS ix_recruit_notifications_company_id ON recruit_notifications (company_id);
CREATE INDEX IF NOT EXISTS ix_recruit_notifications_created_at ON recruit_notifications (created_at);
CREATE INDEX IF NOT EXISTS ix_recruit_notifications_user_id ON recruit_notifications (user_id);

CREATE TABLE IF NOT EXISTS offers (
	id UUID NOT NULL, 
	company_id UUID NOT NULL, 
	application_id UUID NOT NULL, 
	candidate_id UUID NOT NULL, 
	job_title VARCHAR(200) NOT NULL, 
	salary INTEGER, 
	currency VARCHAR(10) NOT NULL, 
	joining_date TIMESTAMP WITH TIME ZONE, 
	expires_at TIMESTAMP WITH TIME ZONE, 
	location VARCHAR(200), 
	letter TEXT NOT NULL, 
	status VARCHAR(20) NOT NULL, 
	created_by UUID, 
	approved_by UUID, 
	approved_at TIMESTAMP WITH TIME ZONE, 
	sent_at TIMESTAMP WITH TIME ZONE, 
	responded_at TIMESTAMP WITH TIME ZONE, 
	response_note TEXT, 
	created_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
	updated_at TIMESTAMP WITH TIME ZONE NOT NULL, 
	PRIMARY KEY (id), 
	FOREIGN KEY(company_id) REFERENCES companies (id) ON DELETE CASCADE, 
	FOREIGN KEY(application_id) REFERENCES applications (id) ON DELETE CASCADE, 
	FOREIGN KEY(candidate_id) REFERENCES candidates (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS ix_offers_application_id ON offers (application_id);
CREATE INDEX IF NOT EXISTS ix_offers_candidate_id ON offers (candidate_id);
CREATE INDEX IF NOT EXISTS ix_offers_company_id ON offers (company_id);
CREATE INDEX IF NOT EXISTS ix_offers_status ON offers (status);

CREATE TABLE IF NOT EXISTS onboarding_tasks (
	id UUID NOT NULL, 
	company_id UUID NOT NULL, 
	application_id UUID NOT NULL, 
	candidate_id UUID NOT NULL, 
	title VARCHAR(200) NOT NULL, 
	description TEXT, 
	kind VARCHAR(20) NOT NULL, 
	required BOOLEAN NOT NULL, 
	position INTEGER NOT NULL, 
	due_date TIMESTAMP WITH TIME ZONE, 
	status VARCHAR(20) NOT NULL, 
	response TEXT, 
	file_name VARCHAR(255), 
	file_type VARCHAR(120), 
	file_size INTEGER, 
	file_data BYTEA, 
	review_note TEXT, 
	reviewed_by UUID, 
	submitted_at TIMESTAMP WITH TIME ZONE, 
	created_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
	PRIMARY KEY (id), 
	FOREIGN KEY(company_id) REFERENCES companies (id) ON DELETE CASCADE, 
	FOREIGN KEY(application_id) REFERENCES applications (id) ON DELETE CASCADE, 
	FOREIGN KEY(candidate_id) REFERENCES candidates (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS ix_onboarding_tasks_application_id ON onboarding_tasks (application_id);
CREATE INDEX IF NOT EXISTS ix_onboarding_tasks_candidate_id ON onboarding_tasks (candidate_id);
CREATE INDEX IF NOT EXISTS ix_onboarding_tasks_company_id ON onboarding_tasks (company_id);

CREATE TABLE IF NOT EXISTS recruit_settings (
	company_id UUID NOT NULL, 
	data JSON NOT NULL, 
	updated_at TIMESTAMP WITH TIME ZONE NOT NULL, 
	PRIMARY KEY (company_id), 
	FOREIGN KEY(company_id) REFERENCES companies (id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS application_rounds (
	id UUID NOT NULL, 
	application_id UUID NOT NULL, 
	company_id UUID NOT NULL, 
	key VARCHAR(60) NOT NULL, 
	name VARCHAR(120) NOT NULL, 
	kind VARCHAR(20) NOT NULL, 
	after_key VARCHAR(60) NOT NULL, 
	automation JSON NOT NULL, 
	created_by UUID, 
	created_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT uq_application_round_key UNIQUE (application_id, key), 
	FOREIGN KEY(application_id) REFERENCES applications (id) ON DELETE CASCADE, 
	FOREIGN KEY(company_id) REFERENCES companies (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS ix_application_rounds_application_id ON application_rounds (application_id);
CREATE INDEX IF NOT EXISTS ix_application_rounds_company_id ON application_rounds (company_id);

CREATE TABLE IF NOT EXISTS assignment_tasks (
	id UUID NOT NULL, 
	company_id UUID NOT NULL, 
	application_id UUID NOT NULL, 
	stage_key VARCHAR(60), 
	title VARCHAR(200) NOT NULL, 
	brief TEXT NOT NULL, 
	due_at TIMESTAMP WITH TIME ZONE, 
	status VARCHAR(20) NOT NULL, 
	submission_text TEXT, 
	submission_link VARCHAR(500), 
	file_name VARCHAR(255), 
	file_type VARCHAR(120), 
	file_size INTEGER, 
	file_data BYTEA, 
	score INTEGER, 
	review_note TEXT, 
	reviewed_by UUID, 
	created_by UUID, 
	sent_at TIMESTAMP WITH TIME ZONE NOT NULL, 
	submitted_at TIMESTAMP WITH TIME ZONE, 
	reviewed_at TIMESTAMP WITH TIME ZONE, 
	PRIMARY KEY (id), 
	FOREIGN KEY(company_id) REFERENCES companies (id) ON DELETE CASCADE, 
	FOREIGN KEY(application_id) REFERENCES applications (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS ix_assignment_tasks_application_id ON assignment_tasks (application_id);
CREATE INDEX IF NOT EXISTS ix_assignment_tasks_company_id ON assignment_tasks (company_id);
CREATE INDEX IF NOT EXISTS ix_assignment_tasks_status ON assignment_tasks (status);

CREATE TABLE IF NOT EXISTS round_feedback (
	id UUID NOT NULL, 
	company_id UUID NOT NULL, 
	application_id UUID NOT NULL, 
	schedule_id UUID, 
	assignment_id UUID, 
	round_name VARCHAR(200) NOT NULL, 
	hints JSON NOT NULL, 
	feedback JSON NOT NULL, 
	shared_at TIMESTAMP WITH TIME ZONE, 
	created_by UUID, 
	created_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
	PRIMARY KEY (id), 
	FOREIGN KEY(company_id) REFERENCES companies (id) ON DELETE CASCADE, 
	FOREIGN KEY(application_id) REFERENCES applications (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS ix_round_feedback_application_id ON round_feedback (application_id);
CREATE INDEX IF NOT EXISTS ix_round_feedback_assignment_id ON round_feedback (assignment_id);
CREATE INDEX IF NOT EXISTS ix_round_feedback_company_id ON round_feedback (company_id);
CREATE INDEX IF NOT EXISTS ix_round_feedback_schedule_id ON round_feedback (schedule_id);

CREATE TABLE IF NOT EXISTS reminder_log (
	key VARCHAR(300) NOT NULL, 
	company_id UUID NOT NULL, 
	count INTEGER NOT NULL, 
	last_sent_at TIMESTAMP WITH TIME ZONE, 
	PRIMARY KEY (key), 
	FOREIGN KEY(company_id) REFERENCES companies (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS ix_reminder_log_company_id ON reminder_log (company_id);

CREATE TABLE IF NOT EXISTS recruit_email_verifications (
	user_id UUID NOT NULL, 
	email VARCHAR(255) NOT NULL, 
	requested_at TIMESTAMP WITH TIME ZONE, 
	verified_at TIMESTAMP WITH TIME ZONE, 
	PRIMARY KEY (user_id), 
	FOREIGN KEY(user_id) REFERENCES users (id) ON DELETE CASCADE
);

COMMIT;
