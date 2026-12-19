import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { DrizzleQueryError } from "drizzle-orm";
import postgres from "postgres";

import { isUniqueViolation } from "./db-errors.js";

const INDEX = "distribution_runs_one_open_run_per_fdo_idx";

// What Postgres sends back for a duplicate, as the postgres driver builds it.
function postgresError(code: string, constraint: string) {
	return new postgres.PostgresError({
		message: "duplicate key value violates unique constraint",
		code,
		constraint_name: constraint,
	});
}

// What Drizzle actually throws: the driver's error wrapped, on `cause`.
function wrapped(cause: unknown) {
	return new DrizzleQueryError("insert into ...", [], cause as Error);
}

describe("isUniqueViolation", () => {
	it("finds a 23505 on the named index inside Drizzle's wrapper", () => {
		assert.equal(
			isUniqueViolation(wrapped(postgresError("23505", INDEX)), INDEX),
			true,
		);
	});

	it("also accepts the driver's error unwrapped", () => {
		assert.equal(isUniqueViolation(postgresError("23505", INDEX), INDEX), true);
	});

	it("ignores a duplicate on a different constraint", () => {
		const other = wrapped(postgresError("23505", "users_email_unique"));
		assert.equal(isUniqueViolation(other, INDEX), false);
	});

	it("ignores other database errors", () => {
		// 23503: foreign key violation
		assert.equal(
			isUniqueViolation(wrapped(postgresError("23503", INDEX)), INDEX),
			false,
		);
	});

	it("ignores errors that aren't from the database", () => {
		assert.equal(isUniqueViolation(new Error("boom"), INDEX), false);
		assert.equal(isUniqueViolation(undefined, INDEX), false);
	});
});
