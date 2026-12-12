import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";

import type { Request, Response } from "express";
import { z } from "zod";

import { HttpError } from "../lib/http-error.js";
import { errorHandler, notFound } from "./errors.js";

// A stand-in for Express's res that remembers what the handler sent.
function fakeResponse() {
	const sent: { status?: number; body?: unknown } = {};
	const res = {
		headersSent: false,
		status(code: number) {
			sent.status = code;
			return res;
		},
		json(body: unknown) {
			sent.body = body;
			return res;
		},
	};
	return { res: res as unknown as Response, sent };
}

function handle(error: unknown) {
	const { res, sent } = fakeResponse();
	errorHandler(error, {} as Request, res, () => {});
	return sent;
}

describe("errorHandler", () => {
	it("sends an HttpError's status and message", () => {
		assert.deepEqual(handle(new HttpError(404, "Run not found")), {
			status: 404,
			body: { error: "Run not found" },
		});
	});

	it("turns a ZodError into a 400 with the issues", () => {
		const result = z.object({ quantity: z.int() }).safeParse({});
		assert.ok(!result.success);
		const sent = handle(result.error);
		assert.equal(sent.status, 400);
		assert.deepEqual(sent.body, { error: result.error.issues });
	});

	it("answers 400 for a body that isn't valid JSON", () => {
		// what express.json() throws for `{"quantity": `
		const error = Object.assign(new SyntaxError("Unexpected end of JSON"), {
			type: "entity.parse.failed",
			status: 400,
		});
		assert.equal(handle(error).status, 400);
	});

	it("hides everything else behind a 500", () => {
		const log = mock.method(console, "error", () => {});
		const sent = handle(new Error('relation "users" does not exist'));
		log.mock.restore();

		assert.deepEqual(sent, {
			status: 500,
			body: { error: "Something went wrong" },
		});
		assert.equal(log.mock.callCount(), 1); // logged for us, not sent to them
	});
});

describe("notFound", () => {
	it("throws a 404 for the error handler to send", () => {
		assert.throws(
			() => notFound({} as Request, {} as Response, () => {}),
			(error) => error instanceof HttpError && error.status === 404,
		);
	});
});
