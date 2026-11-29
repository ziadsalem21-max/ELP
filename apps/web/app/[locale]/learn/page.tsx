import { HomeView } from "./home-view";

export default async function Learn({ searchParams }: { searchParams: Promise<{ year?: string }> }) {
  const { year } = await searchParams;
  // /learn?year=N comes from the public course page's enroll link.
  const requestedYear = year === "1" ? 1 : year === "2" ? 2 : year === "3" ? 3 : null;
  return <HomeView requestedYear={requestedYear} />;
}
