import { and, eq } from "drizzle-orm";

import { db } from "../db.js";
import { distributionRuns, stockRequests, type User } from "../schema.js";
import { HttpError } from "./http-error.js";

// "Is this one theirs?" A role check can't answer that: every FDO passes
// requireRole("fdo"). So the signed-in user goes into the WHERE clause, next
// to the id from the URL. One query, no separate comparison to forget.
//
// Someone else's run gets the same 404 as a run that doesn't exist. A 403
// would tell the caller "that id is real, just not yours".

/** The FDO's own distribution run, or a 404. */
export async function findOwnRun(user: User, runId: number) {
	const [run] = await db
		.select({ id: distributionRuns.id, status: distributionRuns.status })
		.from(distributionRuns)
		.where(
			and(eq(distributionRuns.id, runId), eq(distributionRuns.fdoId, user.id)),
		);

	if (!run) throw new HttpError(404, "Run not found");
	return run;
}

/** The FDO's own stock request, or a 404. */
export async function findOwnRequest(user: User, requestId: number) {
	const [request] = await db
		.select({ id: stockRequests.id, status: stockRequests.status })
		.from(stockRequests)
		.where(
			and(eq(stockRequests.id, requestId), eq(stockRequests.fdoId, user.id)),
		);

	if (!request) throw new HttpError(404, "Request not found");
	return request;
}
