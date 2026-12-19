import { and, eq, gte, inArray, lt } from "drizzle-orm";
import express, { type Request, type Response } from "express";

import { db } from "../db.js";
import { sumBy, toIso, toPerson } from "../lib/format.js";
import { HttpError } from "../lib/http-error.js";
import {
	getRunTotalsByProduct,
	getStockLevels,
	sumOf,
	withFdoStatuses,
} from "../lib/stock.js";
import { findWarehouseByCode } from "../lib/warehouses.js";
import { currentUser } from "../middlewares/attach-user.js";
import { requireRole } from "../middlewares/require-role.js";
import {
	deliveries,
	deliveryItems,
	distributionRuns,
	products,
	stockMovements,
} from "../schema.js";
import {
	createStockReceiptSchema,
	stockSummaryQuerySchema,
} from "../types/stock.types.js";

const router = express.Router();

function monthRange(month: string) {
	const start = new Date(`${month}-01T00:00:00Z`);
	const end = new Date(start);
	end.setUTCMonth(end.getUTCMonth() + 1);
	return { start, end };
}

// Stock Summary page: overview cards, monthly movement and per-product table.
// Managers see the whole network; FDOs get their own figures at /fdo/summary.
router.get("/stock-summary", requireRole("stock_manager"), async (req, res) => {
	const { warehouse: warehouseCode, month } = stockSummaryQuerySchema.parse(
		req.query,
	);

	let warehouseId: number | undefined;
	if (warehouseCode !== "all") {
		const warehouse = await findWarehouseByCode(warehouseCode);
		if (!warehouse) throw new HttpError(404, "Warehouse not found");
		warehouseId = warehouse.id;
	}

	const { start, end } = monthRange(month);
	const runInWarehouse = warehouseId
		? eq(distributionRuns.warehouseId, warehouseId)
		: undefined;

	// None of these queries needs another's result, so start them all at once
	// and wait for every one to finish. Awaiting them one by one would pay the
	// database round trip (~100-200 ms to Supabase) once per query.
	const [
		activeProducts,
		stockLevels,
		openRuns,
		closedRuns,
		[deliveredRow],
		movementRows,
	] = await Promise.all([
		db
			.select()
			.from(products)
			.where(eq(products.isActive, true))
			.orderBy(products.name),

		// stock on hand at the end of the selected month
		getStockLevels({
			warehouseIds: warehouseId ? [warehouseId] : undefined,
			before: end,
		}),

		// stock out with FDOs: collected and not accepted back yet. A run
		// awaiting collection still has its stock on the shelf (in stockLevels)
		getRunTotalsByProduct(
			and(inArray(distributionRuns.status, withFdoStatuses), runInWarehouse),
		),

		// variance: runs closed during the selected month
		getRunTotalsByProduct(
			and(
				eq(distributionRuns.status, "closed"),
				gte(distributionRuns.closedAt, start),
				lt(distributionRuns.closedAt, end),
				runInWarehouse,
			),
		),

		db
			.select({ delivered: sumOf(deliveryItems.quantity) })
			.from(deliveryItems)
			.innerJoin(deliveries, eq(deliveryItems.deliveryId, deliveries.id))
			.innerJoin(distributionRuns, eq(deliveries.runId, distributionRuns.id))
			.where(
				and(
					gte(deliveries.deliveredAt, start),
					lt(deliveries.deliveredAt, end),
					runInWarehouse,
				),
			),

		db
			.select({
				type: stockMovements.type,
				quantity: sumOf(stockMovements.quantity),
			})
			.from(stockMovements)
			.where(
				and(
					gte(stockMovements.createdAt, start),
					lt(stockMovements.createdAt, end),
					warehouseId ? eq(stockMovements.warehouseId, warehouseId) : undefined,
				),
			)
			.groupBy(stockMovements.type),
	]);
	const movementOf = (type: string) =>
		movementRows.find((row) => row.type === type)?.quantity ?? 0;

	const productRows = activeProducts.map((product) => {
		const stock = sumBy(
			stockLevels.filter((level) => level.productId === product.id),
			(level) => level.quantity,
		);
		const open = openRuns.get(product.id);
		const closed = closedRuns.get(product.id);
		const fdos = open ? open.issued - open.delivered : 0;
		const variance = closed
			? closed.issued - closed.delivered - closed.verified
			: 0;

		let status = "healthy";
		if (variance > 0) status = "variance-detected";
		else if (stock < product.reorderLevel) status = "low-stock";

		return {
			productId: product.id,
			name: product.name,
			sku: product.sku,
			stock,
			fdos,
			variance,
			status,
		};
	});

	const delivered = deliveredRow?.delivered ?? 0;
	const withFdos = sumBy(productRows, (row) => row.fdos);
	const variance = sumBy(productRows, (row) => row.variance);

	res.json({
		totals: {
			activeProducts: activeProducts.length,
			remainingStock: sumBy(productRows, (row) => row.stock),
			deliveredThisMonth: delivered,
			withFdos,
			stockVariance: variance,
		},
		movement: [
			{
				month,
				issued: -movementOf("issue"), // issues are stored as negative
				returned: movementOf("return"),
				delivered,
				variance,
				withFdos,
			},
		],
		products: productRows,
	});
});

// Update Stock dialog: record stock received from the factory.
router.post(
	"/stock-receipts",
	requireRole("stock_manager"),
	async (req: Request, res: Response) => {
		const user = currentUser(req);
		// The body says what arrived, never who recorded it. If a client sends
		// `createdById`, Zod strips it (unknown key) and we never read it.
		const { warehouseCode, sku, quantity, reference } =
			createStockReceiptSchema.parse(req.body);

		const warehouse = await findWarehouseByCode(warehouseCode);
		if (!warehouse) throw new HttpError(404, "Warehouse not found");

		const [product] = await db
			.select()
			.from(products)
			.where(eq(products.sku, sku));
		if (!product) throw new HttpError(404, "Product not found");

		const [movement] = await db
			.insert(stockMovements)
			.values({
				warehouseId: warehouse.id,
				productId: product.id,
				type: "receipt",
				quantity, // positive: stock coming in
				reference: reference ?? null,
				createdById: user.id, // from the verified token, not the request
			})
			.returning();
		if (!movement) throw new Error("Couldn't save the stock receipt");

		res.status(201).json({
			id: movement.id,
			warehouseCode: warehouse.code,
			sku: product.sku,
			type: movement.type,
			quantity: movement.quantity,
			reference: movement.reference,
			createdBy: toPerson(user),
			createdAt: toIso(movement.createdAt),
		});
	},
);

export default router;
