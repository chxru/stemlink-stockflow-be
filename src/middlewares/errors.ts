import type { NextFunction, Request, Response } from "express";
import { z } from "zod";

import { HttpError } from "../lib/http-error.js";

/** No route matched. Registered after every router, so it runs last. */
export function notFound(_req: Request, _res: Response, _next: NextFunction) {
	throw new HttpError(404, "Not found");
}

// express.json() throws this for a body like `{"quantity": `
const isBadJsonBody = (error: unknown) =>
	error instanceof SyntaxError &&
	"type" in error &&
	error.type === "entity.parse.failed";

/**
 * The one place that turns an error into a response. Express knows this is
 * the error handler because it takes four arguments.
 *
 * Every error the API sends has the same shape: `{ error: message }`, or
 * `{ error: [zod issues] }` for invalid input. stkflw-web reads that shape in
 * src/api/client.js.
 */
export function errorHandler(
	error: unknown,
	_req: Request,
	res: Response,
	next: NextFunction,
) {
	// Too late to send our own response: let Express close the connection.
	if (res.headersSent) return next(error);

	if (error instanceof HttpError) {
		return res.status(error.status).json({ error: error.message });
	}

	// schema.parse() failed: the client sent bad input
	if (error instanceof z.ZodError) {
		return res.status(400).json({ error: error.issues });
	}

	if (isBadJsonBody(error)) {
		return res.status(400).json({ error: "The request body isn't valid JSON" });
	}

	// Anything else is our bug. Log the details for us, and send the client
	// nothing it could learn from: no stack trace, no SQL, no table names.
	console.error(error);
	res.status(500).json({ error: "Something went wrong" });
}
