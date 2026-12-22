// v123: TalentFlow AI inside the dashboard (Dashboard -> TalentFlow AI)
import CandidateLifecycleAI from "./CandidateLifecycleAI";
import { useAuth } from "../../context/AuthContext";

export default function TalentFlowPage() {
  const { user } = useAuth();
  return <CandidateLifecycleAI embedded userName={user?.name || user?.full_name || user?.email || ""} />;
}
