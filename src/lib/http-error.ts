/**
 * An error that knows which HTTP status it should become.
 *
 *     throw new HttpError(404, "Run not found");
 *
 * Throw it from a route handler, a middleware or a helper in lib/: the error
 * handler (middlewares/errors.ts) turns it into `{ error: message }` with this
 * status. Helpers don't need `res` to send an error.
 */
export class HttpError extends Error {
	readonly status: number;

	constructor(status: number, message: string) {
		super(message);
		this.name = "HttpError";
		this.status = status;
	}
}
