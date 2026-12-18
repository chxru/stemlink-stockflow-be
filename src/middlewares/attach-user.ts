import { getAuth } from "@clerk/express";
import type { NextFunction, Request, Response } from "express";

import { isAccessProblem } from "../lib/claims.js";
import { resolveCurrentUser } from "../lib/current-user.js";
import { HttpError } from "../lib/http-error.js";
import type { User } from "../schema.js";

/**
 * Who is calling? clerkMiddleware() (in server.ts) has already checked the
 * token's signature and expiry. Here we turn the verified Clerk session into
 * a StockFlow user and put it on req.user for the route handlers.
 *
 * server.ts runs this for everything under /api, so every route needs a
 * signed-in user unless it's registered before it (like /health).
 * requireRole (require-role.ts) then answers "are they allowed?".
 */
export async function attachUser(
	req: Request,
	_res: Response,
	next: NextFunction,
) {
	const { isAuthenticated, userId, sessionClaims } = getAuth(req);
	if (!isAuthenticated) {
		// 401: we don't know who you are
		throw new HttpError(401, "Sign in to continue");
	}

	const user = await resolveCurrentUser(userId, sessionClaims);
	if (isAccessProblem(user)) {
		// 403: we know who you are, but StockFlow can't let you in yet
		throw new HttpError(403, user.message);
	}

	req.user = user;
	next();
}

/** The signed-in user, in a route that runs after attachUser. */
export function currentUser(req: Request): User {
	if (!req.user) {
		// A bug in our wiring, not the caller's fault: this becomes a 500.
		throw new Error("attachUser must run before this route");
	}
	return req.user;
}
