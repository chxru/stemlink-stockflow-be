import type { NextFunction, Request, Response } from "express";

/**
 * Log one line per request, after the response has gone out:
 *
 *     GET /api/fdo/distribution-runs/active 200 84ms user=12
 *
 * It's registered first, but it logs last: res.on("finish") runs once the
 * response is sent. By then attachUser has set req.user, so the line can say
 * who made the request. (This is what morgan does under the hood.)
 */
export function requestLogger(req: Request, res: Response, next: NextFunction) {
	const startedAt = performance.now();

	res.on("finish", () => {
		const ms = Math.round(performance.now() - startedAt);
		const who = req.user ? `user=${req.user.id}` : "anonymous";
		console.log(
			`${req.method} ${req.originalUrl} ${res.statusCode} ${ms}ms ${who}`,
		);
	});

	next();
}
