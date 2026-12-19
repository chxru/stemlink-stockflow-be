import "dotenv/config";
import type { PgDatabase } from "drizzle-orm/pg-core";
import {
	drizzle,
	type PostgresJsQueryResultHKT,
} from "drizzle-orm/postgres-js";
import postgres from "postgres";

import * as relations from "./relations.js";
import * as tables from "./schema.js";

// biome-ignore lint/style/noNonNullAssertion: life is too short to worry about this rn
const client = postgres(process.env.DATABASE_URL!, { prepare: false });

const schema = { ...tables, ...relations };

// logger: print every SQL query
// schema: tables + relations, which enables `db.query.*` (relational queries)
export const db = drizzle({
	client,
	schema,
	logger: true,
});

/**
 * Either `db` or the `tx` inside `db.transaction(async (tx) => ...)`.
 * Helpers that may run inside a transaction take one of these as their
 * first argument, so the caller decides which connection the query uses.
 */
export type Db = PgDatabase<PostgresJsQueryResultHKT, typeof schema>;
