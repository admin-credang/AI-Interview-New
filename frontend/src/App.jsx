import { lazy, Suspense } from "react";
import {
  BrowserRouter,
  Navigate,
  Route,
  Routes,
  useLocation,
  useParams,
} from "react-router-dom";

import {
  AuthProvider,
  useAuth,
} from "./context/AuthContext";

import Login from "./pages/Login";
import Register from "./pages/Register";
import { DashboardProvider } from "./context/DashboardContext";

// Every other page is loaded only when it is opened (code splitting).
// Before, the whole app - including the heavy face / eye detection
// library - was downloaded on the login page.
const Welcome = lazy(() => import("./pages/Welcome"));
const Contact = lazy(() => import("./pages/contact/Contact")); // Contact Us page
const Pricing = lazy(() => import("./pages/pricing/Pricing")); // Pricing page
const ContactChatbot = lazy(() => import("./components/chat/ContactChatbot")); // AI chat assistant (public pages)
const DashboardLayout = lazy(() => import("./components/dashboard/DashboardLayout"));
const Overview = lazy(() => import("./pages/dashboard/Overview"));
const Assessments = lazy(() => import("./pages/dashboard/Assessments"));
const Analytics = lazy(() => import("./pages/dashboard/Analytics"));
const Configuration = lazy(() => import("./pages/dashboard/Configuration"));
const Profile = lazy(() => import("./pages/dashboard/Profile"));
const Help = lazy(() => import("./pages/dashboard/Help"));
const CandidateDetail = lazy(() => import("./pages/dashboard/CandidateDetail"));
const InterviewControls = lazy(() => import("./pages/dashboard/InterviewControls"));
const Scheduling = lazy(() => import("./pages/dashboard/Scheduling"));
const Transcripts = lazy(() => import("./pages/dashboard/Transcripts"));
const Reports = lazy(() => import("./pages/dashboard/Reports"));
const LiveGuard = lazy(() => import("./features/live-guard")); // Live Interview Guard (separate feature)
const CreateInterview = lazy(() => import("./pages/CreateInterview"));
const InterviewConfiguration = lazy(() => import("./pages/InterviewConfiguration"));
const InterviewLobby = lazy(() => import("./pages/InterviewLobby"));
const InviteAccept = lazy(() => import("./pages/InviteAccept"));
const InterviewSession = lazy(() => import("./pages/InterviewSession"));
const CodingRoundPage = lazy(() => import("./pages/coding/CodingRoundPage"));
const MonitoringSetup = lazy(() => import("./pages/MonitoringSetup"));
// Recruitment (TalentFlow): companies -> jobs -> candidates -> pipeline -> offer -> onboarding
const CompanyList = lazy(() => import("./pages/companies/CompanyList"));
const CreateCompany = lazy(() => import("./pages/companies/CreateCompany"));
const CompanyDetails = lazy(() => import("./pages/companies/CompanyDetails"));
const JobList = lazy(() => import("./pages/jobs/JobList"));
const CreateJob = lazy(() => import("./pages/jobs/CreateJob"));
const EditJob = lazy(() => import("./pages/jobs/EditJob"));
const JobDetails = lazy(() => import("./pages/jobs/JobDetails"));
const CandidateList = lazy(() => import("./pages/candidates/CandidateList"));
const AddCandidate = lazy(() => import("./pages/candidates/CandidateList").then((m) => ({ default: m.AddCandidate })));
const CandidateProfile = lazy(() => import("./pages/candidates/CandidateProfile"));
const PipelineBoard = lazy(() => import("./pages/pipeline/PipelineBoard"));
const PipelineSettings = lazy(() => import("./pages/pipeline/PipelineSettings"));
const AIInbox = lazy(() => import("./pages/recruit/AIInbox"));
const RecruitSchedule = lazy(() => import("./pages/recruit/Schedule"));
const RecruitReminders = lazy(() => import("./pages/recruit/Reminders"));
const RecruitNotifications = lazy(() => import("./pages/recruit/Notifications"));
const Offers = lazy(() => import("./pages/recruit/Offers"));
const Onboarding = lazy(() => import("./pages/recruit/Onboarding"));
const RecruitReports = lazy(() => import("./pages/recruit/RecruitReports"));
const CandidatePortal = lazy(() => import("./pages/portal/CandidatePortal"));
// The previous pipeline: only for records that were not imported yet
const PreviousPipeline = lazy(() => import("./pages/lifecycle/CandidateLifecycleAI"));
const PreviousApplications = lazy(() => import("./pages/lifecycle/MyApplications"));

const RECRUITMENT_ROUTES = [
  ["companies", CompanyList],
  ["companies/new", CreateCompany],
  ["companies/:companyId", CompanyDetails],
  ["companies/:companyId/edit", CreateCompany],
  ["jobs", JobList],
  ["jobs/new", CreateJob],
  ["jobs/:jobId", JobDetails],
  ["jobs/:jobId/edit", EditJob],
  ["ats/candidates", CandidateList],
  ["ats/candidates/new", AddCandidate],
  ["ats/candidates/:candidateId", CandidateProfile],
  ["pipeline", PipelineBoard],
  ["pipeline/settings", PipelineSettings],
  ["ai-inbox", AIInbox],
  ["schedule", RecruitSchedule],
  ["reminders", RecruitReminders],
  ["recruit-notifications", RecruitNotifications],
  ["offers", Offers],
  ["onboarding", Onboarding],
  ["recruit-reports", RecruitReports],
];

function PageLoader() {
  return (
    <div className="min-h-screen bg-[#f5f7fa] flex items-center justify-center">
      <div className="w-10 h-10 rounded-full border-2 border-slate-200 border-t-brand-500 animate-spin" />
    </div>
  );
}

// ============================================================
// PROTECTED ROUTE
// ============================================================

// Not signed in: every app page (dashboard, interviews, reports ...)
// asks to log in first. After login the user is taken back to the page
// they wanted. The app itself always opens on the Welcome page ("/").
function LoginFirst() {
  const location = useLocation();
  return (
    <Navigate
      to="/login"
      replace
      state={{ from: location.pathname + location.search }}
    />
  );
}

function ProtectedRoute({ children }) {
  const { user } = useAuth();

  // User is not logged in
  if (!user) {
    return <LoginFirst />;
  }

  // User is logged in
  return children;
}

// ============================================================
// RECRUITER ROUTE (candidates are sent back to their dashboard)
// ============================================================

function RecruiterRoute({ children }) {
  const { user } = useAuth();

  if (!user) {
    return <LoginFirst />;
  }

  if (user.role === "candidate") {
    return (
      <Navigate
        to="/dashboard"
        replace
      />
    );
  }

  return children;
}

// Candidate portal pages (the hiring team is sent to its own dashboard)
function CandidateRoute({ children }) {
  const { user } = useAuth();
  if (!user) return <LoginFirst />;
  return user.role === "candidate" ? children : <Navigate to="/dashboard" replace />;
}

// ============================================================
// OLD REPORT URL -> interviewer candidate page
// (reports are for the interviewer only)
// ============================================================

function ReportRedirect() {
  const { sessionId } = useParams();

  return (
    <Navigate
      to={`/dashboard/candidates/${sessionId}`}
      replace
    />
  );
}

// ============================================================
// INTERVIEW ENDED PAGE
// ============================================================

function InterviewEnded() {
  return (
    <div className="min-h-screen bg-[#f5f7fa] text-navy-900 flex items-center justify-center px-6">
      <div className="ui-card w-full max-w-md p-8 text-center">
        <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-full bg-amber-50 text-2xl">⏹</div>
        <h1 className="text-2xl font-bold mb-3">
          Interview Ended
        </h1>

        <p className="text-slate-500">
          The interview was ended because you left the interview page. Please contact the interviewer if this was a mistake.
        </p>
      </div>
    </div>
  );
}

// ============================================================
// APP ROUTES
// ============================================================

// AI chat assistant "Ava" - only on the public pages (home, contact, pricing)
const CHAT_PAGES = new Set(["/", "/welcome", "/contact", "/pricing"]);
function PublicChat() {
  const { pathname } = useLocation();
  if (!CHAT_PAGES.has(pathname)) return null;
  return (
    <Suspense fallback={null}>
      <ContactChatbot />
    </Suspense>
  );
}

function AppRoutes() {
  return (
    <Suspense fallback={<PageLoader />}>
    <Routes>

      {/* ======================================================
          DEFAULT ROUTE
      ====================================================== */}

      {/* The app opens here: Welcome page with Log in / Register.
          Dashboard & interview pages need a login first. */}
      <Route path="/" element={<Welcome />} />
      <Route path="/welcome" element={<Welcome />} />
      <Route path="/contact" element={<Contact />} />
      <Route path="/pricing" element={<Pricing />} />

      {/* ======================================================
          AUTHENTICATION
      ====================================================== */}

      <Route
        path="/login"
        element={<Login />}
      />

      <Route
        path="/register"
        element={<Register />}
      />

      {/* ======================================================
          INVITATION LINK  (button in the invitation e-mail)
          /invite/INV-XXXX-XXXX -> checks the ID -> opens ONLY
          that interview. Handles its own login redirect.
      ====================================================== */}

      <Route
        path="/invite/:code"
        element={<InviteAccept />}
      />

      {/* ======================================================
          DASHBOARD
      ====================================================== */}

      <Route
        path="/dashboard"
        element={
          <ProtectedRoute>
            <DashboardProvider>
              <DashboardLayout />
            </DashboardProvider>
          </ProtectedRoute>
        }
      >
        <Route index element={<Overview />} />
        <Route path="assessments" element={<Assessments />} />
        <Route path="analytics" element={<Analytics />} />
        <Route path="configuration" element={<Configuration />} />
        <Route path="my-applications" element={<CandidateRoute><CandidatePortal /></CandidateRoute>} />
        <Route path="applications" element={<CandidateRoute><PreviousApplications /></CandidateRoute>} />
        <Route path="profile" element={<Profile />} />
        <Route path="help" element={<Help />} />
        {/* Removed pages (Candidates, Interview Sessions, Live Monitoring) -> old links open Reports */}
        <Route path="candidates" element={<Navigate to="/dashboard/reports" replace />} />
        <Route
          path="candidates/:sessionId"
          element={
            <RecruiterRoute>
              <CandidateDetail />
            </RecruiterRoute>
          }
        />
        <Route
          path="controls"
          element={
            <RecruiterRoute>
              <InterviewControls />
            </RecruiterRoute>
          }
        />
        {/* New pages (redesign) – built on the existing /hiring APIs */}
        <Route
          path="scheduling"
          element={
            <RecruiterRoute>
              <Scheduling />
            </RecruiterRoute>
          }
        />
        <Route path="sessions" element={<Navigate to="/dashboard/reports" replace />} />
        {/* Live Monitoring was replaced by Live Interview Guard */}
        <Route path="monitoring" element={<Navigate to="/dashboard/live-guard" replace />} />
        <Route
          path="live-guard"
          element={
            <RecruiterRoute>
              <LiveGuard />
            </RecruiterRoute>
          }
        />
        <Route
          path="transcripts"
          element={
            <RecruiterRoute>
              <Transcripts />
            </RecruiterRoute>
          }
        />
        <Route
          path="reports"
          element={
            <RecruiterRoute>
              <Reports />
            </RecruiterRoute>
          }
        />
        {RECRUITMENT_ROUTES.map(([path, Page]) => (
          <Route key={path} path={path} element={<RecruiterRoute><Page /></RecruiterRoute>} />
        ))}
        <Route path="hiring/:view?" element={<RecruiterRoute><PreviousPipeline /></RecruiterRoute>} />
        {/* Client Settings was merged into Interview Controls */}
        <Route path="client-settings" element={<Navigate to="/dashboard/controls" replace />} />
        <Route path="*" element={<Navigate to="/dashboard" replace />} />
      </Route>

      {/* ======================================================
          INTERVIEWER
      ====================================================== */}

      <Route
        path="/hiring-pipeline"
        element={<Navigate to="/dashboard/pipeline" replace />}
      />

      <Route
        path="/create-interview"
        element={
          <RecruiterRoute>
            <CreateInterview />
          </RecruiterRoute>
        }
      />

      <Route
        path="/interviews/:interviewId/configuration"
        element={
          <RecruiterRoute>
            <InterviewConfiguration />
          </RecruiterRoute>
        }
      />

      <Route
        path="/interviews/:interviewId/monitoring"
        element={
          <RecruiterRoute>
            <MonitoringSetup />
          </RecruiterRoute>
        }
      />

      {/* ======================================================
          CANDIDATE - INTERVIEW LOBBY
      ====================================================== */}

      <Route
        path="/interviews/:interviewId"
        element={
          <ProtectedRoute>
            <InterviewLobby />
          </ProtectedRoute>
        }
      />

      {/* ======================================================
          CANDIDATE - INTERVIEW SESSION
      ====================================================== */}

      <Route
        path="/interviews/:interviewId/sessions/:sessionId"
        element={
          <ProtectedRoute>
            <InterviewSession />
          </ProtectedRoute>
        }
      />

      {/* v115: CODING ROUND opened again after the AI interview */}
      <Route
        path="/interviews/:interviewId/sessions/:sessionId/coding"
        element={
          <ProtectedRoute>
            <CodingRoundPage />
          </ProtectedRoute>
        }
      />

      {/* ======================================================
          INTERVIEW ENDED
      ====================================================== */}

      <Route
        path="/interview-ended"
        element={
          <ProtectedRoute>
            <InterviewEnded />
          </ProtectedRoute>
        }
      />

      {/* ======================================================
          CANDIDATE - INTERVIEW REPORT
      ====================================================== */}

      <Route
        path="/interviews/:interviewId/sessions/:sessionId/report"
        element={
          <RecruiterRoute>
            <ReportRedirect />
          </RecruiterRoute>
        }
      />

      {/* ======================================================
          UNKNOWN ROUTE
      ====================================================== */}

      <Route
        path="*"
        element={
          <Navigate
            to="/"
            replace
          />
        }
      />

    </Routes>
    </Suspense>
  );
}

// ============================================================
// APP
// ============================================================

function App() {
  return (
    <BrowserRouter>
      <AuthProvider>
        <AppRoutes />
        <PublicChat />
      </AuthProvider>
    </BrowserRouter>
  );
}

export default App;