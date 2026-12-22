// v124 Phase 2: edit a job (same form as CreateJob)
import { useParams } from "react-router-dom";
import { JobForm } from "./CreateJob";

export default function EditJob() {
  const { jobId } = useParams();
  return <JobForm jobId={jobId} />;
}
