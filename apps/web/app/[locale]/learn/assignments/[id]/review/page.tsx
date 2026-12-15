import { AssignmentReview } from "../../../review-view";

export default async function Review({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <AssignmentReview id={id} />;
}
