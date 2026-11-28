import type { ActionFunctionArgs } from "react-router";
import { applyEarnEvent } from "../rewards.server";
import { noStore, proxyContext } from "../proxy.server";

/** POST /apps/rewardhub/checkin — a logged-in customer claims their visit points. Once per window by key. */
export const action = async ({ request }: ActionFunctionArgs) => {
  if (request.method !== "POST") return Response.json({ error: "method_not_allowed" }, { status: 405 });
  const { shop, customerGid } = await proxyContext(request);
  if (!customerGid) return Response.json({ ok: false, reason: "not_logged_in" }, { status: 401, headers: noStore });

  const result = await applyEarnEvent(shop, {
    type: "visit",
    occurredAt: new Date().toISOString(),
    channel: "online",
    // Customer tags aren't known here, so visit rules that require tags won't match.
    customer: { id: customerGid, tags: [] },
  });
  return Response.json(
    { ok: true, awardedPoints: result.awardedPoints, alreadyCheckedIn: result.grants.length > 0 && result.awardedPoints === 0 },
    { headers: noStore }
  );
};
