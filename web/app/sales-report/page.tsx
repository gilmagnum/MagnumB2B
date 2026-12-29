import { redirect } from "next/navigation";
import { getProfile } from "../../lib/auth";
import { managerOrAbove } from "../../lib/roles";
import SalesReport from "./SalesReport";

export const dynamic = "force-dynamic";

// Manager-only sales report. The role is checked HERE server-side (not only in the
// nav or the proxy): a non-manager is redirected before any data is fetched. The
// bridge proxy independently allows /reports/sales for admin/superadmin only.
export default async function SalesReportPage() {
  const me = await getProfile();
  if (!me) redirect("/login?next=/sales-report");
  if (!managerOrAbove(me.role)) redirect("/");
  return <SalesReport />;
}
