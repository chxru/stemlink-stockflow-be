import { DrizzleQueryError } from "drizzle-orm";
import postgres from "postgres";

/**
 * Did this error come from Postgres refusing a duplicate (code 23505) on
 * this particular unique constraint or index?
 *
 * Drizzle wraps the driver's error in a DrizzleQueryError, so the Postgres
 * error, with its code and constraint name, is on `error.cause`.
 */
export function isUniqueViolation(error: unknown, constraint: string) {
	const cause = error instanceof DrizzleQueryError ? error.cause : error;
	return (
		cause instanceof postgres.PostgresError &&
		cause.code === "23505" &&
		cause.constraint_name === constraint
	);
}
