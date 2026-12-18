import type { NextFunction, Request, Response } from "express";

import { HttpError } from "../lib/http-error.js";
import type { User } from "../schema.js";
import { currentUser } from "./attach-user.js";

/**
 * Only let these roles through. A middleware *factory*: it returns the
 * middleware, which remembers `roles` (a closure).
 *
 *     router.use("/stock-requests", requireRole("stock_manager"));
 *
 * Runs after attachUser, so req.user is always set: 401 has already been
 * decided. This only answers "are you allowed?", so it's 403 or next().
 */
export function requireRole(...roles: User["role"][]) {
	return (req: Request, _res: Response, next: NextFunction) => {
		const user = currentUser(req); // throws if attachUser didn't run

		if (!roles.includes(user.role)) {
			// 403: we know who you are, and the answer is no
			throw new HttpError(403, "You don't have access to this");
		}

		next();
	};
}
