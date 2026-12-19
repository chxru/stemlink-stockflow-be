import { and, eq, inArray } from "drizzle-orm";

import type { Db } from "../db.js";
import {
	type DistributionRun,
	distributionRuns,
	type StockRequest,
	stockRequests,
} from "../schema.js";
import type { RequestStatus, RunStatus } from "../types/responses.types.js";
import { HttpError } from "./http-error.js";

// The two state machines, written down as data. Each entry is one arrow in
// the diagram: an action, the statuses it may start from, and where it ends.
// Every status change in the API goes through moveRequest or moveRun below,
// so this file is the one place that says which moves are legal.

type Transitions<S extends string> = Record<
	string,
	{ readonly from: readonly S[]; readonly to: S }
>;

export const requestTransitions = {
	allocate: { from: ["pending"], to: "allocation_ready" },
	reject: { from: ["pending"], to: "rejected" },
	accept: { from: ["allocation_ready"], to: "approved" },
} as const satisfies Transitions<RequestStatus>;

export const runTransitions = {
	collect: { from: ["awaiting_collection"], to: "in_progress" },
	submitReturn: {
		from: ["in_progress", "revision_requested"],
		to: "return_submitted",
	},
	requestRevision: { from: ["return_submitted"], to: "revision_requested" },
	close: { from: ["return_submitted"], to: "closed" }, // Session 7
} as const satisfies Transitions<RunStatus>;

export type RequestAction = keyof typeof requestTransitions;
export type RunAction = keyof typeof runTransitions;

// Other columns a move may set in the same UPDATE (who decided, when, ...).
// The status itself always comes from the table.
type RequestChanges = Omit<
	Partial<typeof stockRequests.$inferInsert>,
	"status"
>;
type RunChanges = Omit<Partial<typeof distributionRuns.$inferInsert>, "status">;

/**
 * Move a stock request along one arrow. The check ("is it in a `from`
 * status?") and the write happen in one UPDATE, so two requests at the same
 * moment can't both pass the check. No row back: 404 if the request doesn't
 * exist, 409 if it has already moved on.
 */
export async function moveRequest(
	tx: Db,
	id: number,
	action: RequestAction,
	changes: RequestChanges = {},
): Promise<StockRequest> {
	const { from, to } = requestTransitions[action];
	const [request] = await tx
		.update(stockRequests)
		.set({ ...changes, status: to })
		.where(
			and(eq(stockRequests.id, id), inArray(stockRequests.status, [...from])),
		)
		.returning();
	if (request) return request;

	// Only for the error message: the UPDATE above already made the decision.
	const [current] = await tx
		.select({ status: stockRequests.status })
		.from(stockRequests)
		.where(eq(stockRequests.id, id));
	if (!current) throw new HttpError(404, "Request not found");
	throw new HttpError(
		409,
		`This request is ${current.status}; ${action} needs ${from.join(" or ")}`,
	);
}

/** Move a distribution run along one arrow. Same rules as moveRequest. */
export async function moveRun(
	tx: Db,
	id: number,
	action: RunAction,
	changes: RunChanges = {},
): Promise<DistributionRun> {
	const { from, to } = runTransitions[action];
	const [run] = await tx
		.update(distributionRuns)
		.set({ ...changes, status: to })
		.where(
			and(
				eq(distributionRuns.id, id),
				inArray(distributionRuns.status, [...from]),
			),
		)
		.returning();
	if (run) return run;

	const [current] = await tx
		.select({ status: distributionRuns.status })
		.from(distributionRuns)
		.where(eq(distributionRuns.id, id));
	if (!current) throw new HttpError(404, "Run not found");
	throw new HttpError(
		409,
		`This run is ${current.status}; ${action} needs ${from.join(" or ")}`,
	);
}
