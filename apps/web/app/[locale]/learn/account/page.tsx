import { AccountView } from "../account-view";

export default async function Account({ searchParams }: { searchParams: Promise<{ year?: string }> }) {
  const { year } = await searchParams;
  return <AccountView selectedYear={year === "2" ? 2 : year === "3" ? 3 : 1} />;
}
