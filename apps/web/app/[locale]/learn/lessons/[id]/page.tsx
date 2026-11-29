import { LessonView } from "../../lessons-view";

export default async function Lesson({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <LessonView id={id} />;
}
