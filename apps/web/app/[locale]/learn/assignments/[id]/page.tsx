import { AssignmentView } from "../../assignments-view";

export default async function Assignment({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <AssignmentView id={id} />;
}
