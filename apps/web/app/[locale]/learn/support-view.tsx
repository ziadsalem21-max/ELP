"use client";

import { Tickets } from "../learning";
import { useStudent } from "./student-shell";

/** The existing private-support UI. Open to any signed-in student, with or without active access. */
export function SupportView() {
  const { locale } = useStudent();
  return <Tickets locale={locale} />;
}
