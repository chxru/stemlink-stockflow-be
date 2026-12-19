import {
	type AnyColumn,
	and,
	eq,
	inArray,
	lt,
	type SQL,
	sql,
} from "drizzle-orm";

import { type Db, db } from "../db.js";
import {
	deliveries,
	deliveryItems,
	distributionRuns,
	runItems,
	stockMovements,
	stockRequestItems,
	stockRequests,
} from "../schema.js";
import type { RunStatus } from "../types/responses.types.js";

/**
 * Run statuses where the stock is with the FDO: collected (it left the
 * warehouse ledger at collection) and not yet accepted back (Session 7).
 * A run that's still awaiting collection has its stock on the shelf.
 */
export const withFdoStatuses: RunStatus[] = [
	"in_progress",
	"return_submitted",
	"revision_requested",
];

// SUM() that returns 0 instead of NULL, as a JS number.
export const sumOf = (column: AnyColumn | SQL) =>
	sql<number>`coalesce(sum(${column}), 0)`.mapWith(Number);

/**
 * Stock on hand per warehouse and product.
 * There is no quantity column anywhere: stock is the SUM of the ledger.
 */
export async function getStockLevels(
	filter: {
		warehouseIds?: number[] | undefined;
		before?: Date | undefined;
	} = {},
	tx: Db = db,
) {
	return tx
		.select({
			warehouseId: stockMovements.warehouseId,
			productId: stockMovements.productId,
			quantity: sumOf(stockMovements.quantity),
		})
		.from(stockMovements)
		.where(
			and(
				filter.warehouseIds
					? inArray(stockMovements.warehouseId, filter.warehouseIds)
					: undefined,
				filter.before ? lt(stockMovements.createdAt, filter.before) : undefined,
			),
		)
		.groupBy(stockMovements.warehouseId, stockMovements.productId);
}

export const stockKey = (warehouseId: number, productId: number) =>
	`${warehouseId}:${productId}`;

/** Stock levels as a lookup: stockKey(warehouseId, productId) -> quantity. */
export async function getStockLookup(warehouseIds: number[], tx: Db = db) {
	const rows = await getStockLevels({ warehouseIds }, tx);
	return new Map(
		rows.map((row) => [stockKey(row.warehouseId, row.productId), row.quantity]),
	);
}

/**
 * Stock that's still on the shelf but already promised to an FDO: allocated
 * to a request the FDO hasn't accepted yet, or accepted into a run that
 * hasn't been collected yet. Lookup: stockKey(warehouseId, productId) -> qty.
 *
 * Stock only leaves the ledger at collection, so without this two
 * allocations could promise the same units.
 */
export async function getPromisedLookup(warehouseIds: number[], tx: Db = db) {
	if (warehouseIds.length === 0) return new Map<string, number>();

	const [allocated, accepted] = await Promise.all([
		tx
			.select({
				warehouseId: stockRequests.warehouseId,
				productId: stockRequestItems.productId,
				quantity: sumOf(stockRequestItems.allocatedQty),
			})
			.from(stockRequestItems)
			.innerJoin(
				stockRequests,
				eq(stockRequestItems.requestId, stockRequests.id),
			)
			.where(
				and(
					eq(stockRequests.status, "allocation_ready"),
					inArray(stockRequests.warehouseId, warehouseIds),
				),
			)
			.groupBy(stockRequests.warehouseId, stockRequestItems.productId),

		tx
			.select({
				warehouseId: distributionRuns.warehouseId,
				productId: runItems.productId,
				quantity: sumOf(runItems.issuedQty),
			})
			.from(runItems)
			.innerJoin(distributionRuns, eq(runItems.runId, distributionRuns.id))
			.where(
				and(
					eq(distributionRuns.status, "awaiting_collection"),
					inArray(distributionRuns.warehouseId, warehouseIds),
				),
			)
			.groupBy(distributionRuns.warehouseId, runItems.productId),
	]);

	const promised = new Map<string, number>();
	for (const row of [...allocated, ...accepted]) {
		const key = stockKey(row.warehouseId, row.productId);
		promised.set(key, (promised.get(key) ?? 0) + row.quantity);
	}
	return promised;
}

/**
 * What the next allocation may use: on hand - promised.
 * Lookup: stockKey(warehouseId, productId) -> quantity.
 */
export async function getAvailableLookup(warehouseIds: number[], tx: Db = db) {
	const [onHand, promised] = await Promise.all([
		getStockLookup(warehouseIds, tx),
		getPromisedLookup(warehouseIds, tx),
	]);

	const available = new Map(onHand);
	for (const [key, quantity] of promised) {
		available.set(key, (available.get(key) ?? 0) - quantity);
	}
	return available;
}

/** Available stock in one warehouse, as productId -> quantity. */
export async function getAvailableStock(tx: Db, warehouseId: number) {
	const lookup = await getAvailableLookup([warehouseId], tx);
	const byProduct = new Map<number, number>();
	for (const [key, quantity] of lookup) {
		const [, productId] = key.split(":");
		byProduct.set(Number(productId), quantity);
	}
	return byProduct;
}

/**
 * What the FDO still holds on one run, per product: issued - delivered.
 * Only products on the run are in the map. It's also the expected return
 * (BR-15).
 */
export async function getHoldingByProduct(tx: Db, runId: number) {
	const [issuedRows, deliveredRows] = await Promise.all([
		tx
			.select({ productId: runItems.productId, issued: runItems.issuedQty })
			.from(runItems)
			.where(eq(runItems.runId, runId)),
		tx
			.select({
				productId: deliveryItems.productId,
				delivered: sumOf(deliveryItems.quantity),
			})
			.from(deliveryItems)
			.innerJoin(deliveries, eq(deliveryItems.deliveryId, deliveries.id))
			.where(eq(deliveries.runId, runId))
			.groupBy(deliveryItems.productId),
	]);

	const holding = new Map(issuedRows.map((row) => [row.productId, row.issued]));
	for (const row of deliveredRows) {
		const issued = holding.get(row.productId);
		if (issued !== undefined) {
			holding.set(row.productId, issued - row.delivered);
		}
	}
	return holding;
}

/**
 * Issued, delivered and verified-return totals per product, over the
 * distribution runs matching `runFilter`.
 */
export async function getRunTotalsByProduct(runFilter: SQL | undefined) {
	// the two queries are independent, so run them at the same time
	const [issuedRows, deliveredRows] = await Promise.all([
		db
			.select({
				productId: runItems.productId,
				issued: sumOf(runItems.issuedQty),
				verified: sumOf(runItems.verifiedReturnQty),
			})
			.from(runItems)
			.innerJoin(distributionRuns, eq(runItems.runId, distributionRuns.id))
			.where(runFilter)
			.groupBy(runItems.productId),

		db
			.select({
				productId: deliveryItems.productId,
				delivered: sumOf(deliveryItems.quantity),
			})
			.from(deliveryItems)
			.innerJoin(deliveries, eq(deliveryItems.deliveryId, deliveries.id))
			.innerJoin(distributionRuns, eq(deliveries.runId, distributionRuns.id))
			.where(runFilter)
			.groupBy(deliveryItems.productId),
	]);

	const totals = new Map<
		number,
		{ issued: number; delivered: number; verified: number }
	>();
	for (const row of issuedRows) {
		totals.set(row.productId, {
			issued: row.issued,
			delivered: 0,
			verified: row.verified,
		});
	}
	for (const row of deliveredRows) {
		const entry = totals.get(row.productId);
		if (entry) entry.delivered = row.delivered;
	}
	return totals;
}
