import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { NextFunction, Request, Response } from "express";

import { HttpError } from "../lib/http-error.js";
import type { User } from "../schema.js";
import { requireRole } from "./require-role.js";

// requireRole only reads req.user, so a plain object is enough. No server,
// no database, no Clerk.
function requestAs(role: User["role"] | null) {
	const user = role ? ({ id: 7, role } as User) : undefined;
	return { user } as Request;
}

function run(middleware: ReturnType<typeof requireRole>, req: Request) {
	let nextCalled = false;
	const next: NextFunction = () => {
		nextCalled = true;
	};
	middleware(req, {} as Response, next);
	return nextCalled;
}

describe("requireRole", () => {
	it("lets a matching role through", () => {
		assert.equal(run(requireRole("fdo"), requestAs("fdo")), true);
	});

	it("accepts any of several roles", () => {
		const either = requireRole("stock_manager", "fdo");
		assert.equal(run(either, requestAs("stock_manager")), true);
		assert.equal(run(either, requestAs("fdo")), true);
	});

	it("answers 403 for any other role", () => {
		assert.throws(
			() => run(requireRole("stock_manager"), requestAs("fdo")),
			(error) => error instanceof HttpError && error.status === 403,
		);
	});

	it("is a wiring bug (not a 401) when attachUser didn't run first", () => {
		assert.throws(
			() => run(requireRole("fdo"), requestAs(null)),
			(error) => error instanceof Error && !(error instanceof HttpError),
		);
	});
});
