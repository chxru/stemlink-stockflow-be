import { and, eq, gt, inArray } from "drizzle-orm";
import express, { type Request, type Response } from "express";

import { db } from "../db.js";
import { isUniqueViolation } from "../lib/db-errors.js";
import { loadRuns } from "../lib/distribution-runs.js";
import { sumBy } from "../lib/format.js";
import { HttpError } from "../lib/http-error.js";
import { moveRequest, moveRun } from "../lib/lifecycle.js";
import { findOwnRequest, findOwnRun } from "../lib/ownership.js";
import {
	getHoldingByProduct,
	getRunTotalsByProduct,
	getStockLevels,
	getStockLookup,
	stockKey,
	withFdoStatuses,
} from "../lib/stock.js";
import { loadStockRequests } from "../lib/stock-requests.js";
import { findWarehouseByCode, lockWarehouse } from "../lib/warehouses.js";
import { currentUser } from "../middlewares/attach-user.js";
import { requireRole } from "../middlewares/require-role.js";
import {
	deliveries,
	deliveryItems,
	distributionRuns,
	outlets,
	products,
	runItems,
	stockMovements,
	stockRequestItems,
	stockRequests,
} from "../schema.js";
import { idParamsSchema } from "../types/common.types.js";
import {
	recordDeliverySchema,
	submitReturnSchema,
} from "../types/distribution-run.types.js";
import { createStockRequestSchema } from "../types/stock-request.types.js";

// Everything an FDO does is about *their own* requests and runs. Two checks:
//   1. role:      requireRole("fdo") below, for every /fdo route
//   2. ownership: the signed-in FDO's id goes into every query (fdoId: user.id),
//                 or findOwnRun / findOwnRequest for an id from the URL
// The FDO's id always comes from the token (req.user), never from the request.
//
// Every status change goes through moveRequest / moveRun (lib/lifecycle.ts),
// and every route that writes more than one row does it in a transaction.
const router = express.Router();

router.use("/fdo", requireRole("fdo"));

// The one-open-run-per-FDO partial unique index from schema.ts (BR-13).
const ONE_OPEN_RUN_INDEX = "distribution_runs_one_open_run_per_fdo_idx";

// Summary cards on the FDO Stock Requests page: figures for the FDO's home
// warehouse. The warehouse comes from their user row, not a query parameter.
router.get("/fdo/summary", async (req: Request, res: Response) => {
	const user = currentUser(req);
	const warehouseId = user.homeWarehouseId;
	// can't happen: a CHECK constraint requires a home warehouse for FDOs
	if (!warehouseId) throw new Error(`FDO ${user.id} has no home warehouse`);

	const runInWarehouse = eq(distributionRuns.warehouseId, warehouseId);
	const [activeProducts, stockLevels, collectedRuns, closedRuns] =
		await Promise.all([
			db
				.select({ id: products.id })
				.from(products)
				.where(eq(products.isActive, true)),
			getStockLevels({ warehouseIds: [warehouseId] }),
			// collected and not back yet: a run awaiting collection still has
			// its stock on the shelf, so it's in remainingStock instead
			getRunTotalsByProduct(
				and(inArray(distributionRuns.status, withFdoStatuses), runInWarehouse),
			),
			getRunTotalsByProduct(
				and(eq(distributionRuns.status, "closed"), runInWarehouse),
			),
		]);

	res.json({
		activeProducts: activeProducts.length,
		remainingStock: sumBy(stockLevels, (level) => level.quantity),
		// out on runs right now: issued but not delivered yet
		withFdos: sumBy([...collectedRuns.values()], (t) => t.issued - t.delivered),
		// closed runs: what should have come back but didn't (Session 7)
		variance: sumBy(
			[...closedRuns.values()],
			(t) => t.issued - t.delivered - t.verified,
		),
	});
});

// FDO Stock Requests page: the FDO's own requests.
router.get("/fdo/stock-requests", async (req: Request, res: Response) => {
	const user = currentUser(req);
	res.json(await loadStockRequests({ fdoId: user.id }));
});

// Request Stock dialog. A request and its products are saved together, or
// not at all: never a request with no products.
router.post("/fdo/stock-requests", async (req: Request, res: Response) => {
	const user = currentUser(req);
	const {
		warehouseCode,
		route,
		plannedDate,
		note,
		products: lines,
	} = createStockRequestSchema.parse(req.body);

	// Business rule 9.4: an FDO may draw from a warehouse other than their own.
	const warehouse = await findWarehouseByCode(warehouseCode);
	if (!warehouse) throw new HttpError(404, "Warehouse not found");

	const productIds = lines.map((line) => line.productId);
	const known = await db
		.select({ id: products.id })
		.from(products)
		.where(and(inArray(products.id, productIds), eq(products.isActive, true)));
	if (known.length !== productIds.length) {
		throw new HttpError(400, "Every product must exist and be active");
	}

	const request = await db.transaction(async (tx) => {
		const [request] = await tx
			.insert(stockRequests)
			.values({
				fdoId: user.id, // from the token; status defaults to 'pending'
				warehouseId: warehouse.id,
				route: route ?? null,
				plannedDate: plannedDate ?? null,
				requestNote: note ?? null,
			})
			.returning();
		if (!request) throw new Error("Couldn't save the stock request");

		await tx.insert(stockRequestItems).values(
			lines.map((line) => ({
				requestId: request.id,
				productId: line.productId,
				requestedQty: line.quantity,
			})),
		);
		return request; // the callback returns: COMMIT. It throws: ROLLBACK.
	});

	const [created] = await loadStockRequests({ id: request.id });
	res.status(201).json(created);
});

// Accept Allocation dialog: the FDO agrees to the allocated quantities
// (BR-8, rule 9.6). Three tables change together: the request is approved,
// and its run and run items are created. No stock moves yet: that happens at
// collection, when the FDO picks the stock up.
router.post(
	"/fdo/stock-requests/:id/acceptance",
	async (req: Request, res: Response) => {
		const { id } = idParamsSchema.parse(req.params);
		const user = currentUser(req);
		await findOwnRequest(user, id); // 404 unless it's theirs

		try {
			await db.transaction(async (tx) => {
				// allocation_ready -> approved, or 409
				const request = await moveRequest(tx, id, "accept", {
					acceptedAt: new Date(),
				});

				const [run] = await tx
					.insert(distributionRuns)
					.values({
						requestId: id,
						fdoId: request.fdoId,
						warehouseId: request.warehouseId,
					}) // status defaults to 'awaiting_collection'
					.returning();
				if (!run) throw new Error("Couldn't create the run");

				// the products with an allocation above zero (issued_qty > 0 CHECK)
				const lines = await tx
					.select()
					.from(stockRequestItems)
					.where(
						and(
							eq(stockRequestItems.requestId, id),
							gt(stockRequestItems.allocatedQty, 0),
						),
					);
				if (lines.length === 0) {
					throw new Error(`Request ${id} has no allocated products`);
				}
				await tx.insert(runItems).values(
					lines.map((line) => ({
						runId: run.id,
						productId: line.productId,
						issuedQty: line.allocatedQty ?? 0, // what the FDO agreed to take
					})),
				);
			});
		} catch (error) {
			// The partial unique index allows one open run per FDO (BR-13). It's
			// the guarantee: checking for an open run first would leave a gap
			// for two acceptances at the same moment. The transaction has rolled
			// back, so the request is still allocation_ready.
			if (isUniqueViolation(error, ONE_OPEN_RUN_INDEX)) {
				throw new HttpError(
					409,
					"You already have an open run. Finish it first.",
				);
			}
			throw error;
		}

		const [request] = await loadStockRequests({ id });
		res.json(request);
	},
);

// The FDO's current run (Distributions page). null when there is none.
// The one-open-run index guarantees there's at most one.
router.get(
	"/fdo/distribution-runs/active",
	async (req: Request, res: Response) => {
		const user = currentUser(req);
		const [run] = await loadRuns({ fdoId: user.id, open: true });
		res.json(run ?? null);
	},
);

// Run History page.
router.get(
	"/fdo/distribution-runs/history",
	async (req: Request, res: Response) => {
		const user = currentUser(req);
		res.json(await loadRuns({ fdoId: user.id, status: "closed" }));
	},
);

// Confirm Collection dialog: the FDO confirms what they received (BR-8), and
// the stock leaves the warehouse ledger in the same transaction (BR-9).
router.post(
	"/fdo/distribution-runs/:id/collection",
	async (req: Request, res: Response) => {
		const { id } = idParamsSchema.parse(req.params);
		const user = currentUser(req);
		await findOwnRun(user, id); // 404 unless it's theirs

		await db.transaction(async (tx) => {
			// awaiting_collection -> in_progress, or 409 (a second tap lands here)
			const run = await moveRun(tx, id, "collect", { collectedAt: new Date() });
			// one stock decision at a time for this warehouse
			await lockWarehouse(tx, run.warehouseId);

			const items = await tx
				.select()
				.from(runItems)
				.where(eq(runItems.runId, id));
			const onHand = await getStockLookup([run.warehouseId], tx);
			for (const item of items) {
				// A safety net: the allocation reserved this stock, so this should
				// never fail. If it does, it's a 409, and the status change above
				// rolls back with it, instead of the ledger going negative.
				const left = onHand.get(stockKey(run.warehouseId, item.productId)) ?? 0;
				if (left < item.issuedQty) {
					throw new HttpError(
						409,
						`Only ${left} of product ${item.productId} left in the warehouse`,
					);
				}
			}

			await tx.insert(stockMovements).values(
				items.map((item) => ({
					warehouseId: run.warehouseId,
					productId: item.productId,
					type: "issue" as const,
					quantity: -item.issuedQty, // negative: out of the warehouse
					runId: run.id,
					createdById: user.id, // the FDO who confirmed the handover
				})),
			);
		});

		const [run] = await loadRuns({ id });
		res.json(run);
	},
);

// Record Outlet Delivery dialog. Not a status change: it's only allowed while
// the run is in progress, and only up to what the FDO still holds (BR-10).
router.post(
	"/fdo/distribution-runs/:id/deliveries",
	async (req: Request, res: Response) => {
		const { id } = idParamsSchema.parse(req.params);
		const {
			outletId,
			note,
			products: lines,
		} = recordDeliverySchema.parse(req.body);
		const user = currentUser(req);

		const [outlet] = await db
			.select({ id: outlets.id })
			.from(outlets)
			.where(eq(outlets.id, outletId));
		if (!outlet) throw new HttpError(404, "Outlet not found");

		const deliveryId = await db.transaction(async (tx) => {
			// Lock the FDO's own run row. Two quick taps, or a delivery racing
			// the return submission, take turns here, and each one sees the
			// status and quantities the one before it left behind.
			const [run] = await tx
				.select()
				.from(distributionRuns)
				.where(
					and(eq(distributionRuns.id, id), eq(distributionRuns.fdoId, user.id)),
				)
				.for("update");
			if (!run) throw new HttpError(404, "Run not found");
			if (run.status !== "in_progress") {
				throw new HttpError(409, `This run is ${run.status}`);
			}

			const holding = await getHoldingByProduct(tx, id); // issued - delivered
			for (const line of lines) {
				const left = holding.get(line.productId);
				if (left === undefined) {
					throw new HttpError(
						400,
						`Product ${line.productId} isn't on this run`,
					);
				}
				if (line.quantity > left) {
					throw new HttpError(
						409,
						`You only have ${left} of product ${line.productId} left`,
					);
				}
			}

			const [delivery] = await tx
				.insert(deliveries)
				.values({ runId: id, outletId, note: note ?? null })
				.returning();
			if (!delivery) throw new Error("Couldn't save the delivery");
			await tx.insert(deliveryItems).values(
				lines.map((line) => ({
					deliveryId: delivery.id,
					productId: line.productId,
					quantity: line.quantity,
				})),
			);
			return delivery.id;
		});

		const [run] = await loadRuns({ id });
		const delivery = run?.deliveries.find((d) => d.id === deliveryId);
		res.status(201).json(delivery);
	},
);

// Finish Run -> Submit Return dialog. The same route handles a resubmission
// after the manager sends the return back. No stock moves yet: it re-enters
// the warehouse only when the manager accepts the return (BR-17, Session 7).
router.post(
	"/fdo/distribution-runs/:id/return",
	async (req: Request, res: Response) => {
		const { id } = idParamsSchema.parse(req.params);
		const { note, products: lines } = submitReturnSchema.parse(req.body);
		await findOwnRun(currentUser(req), id); // 404 unless it's theirs

		await db.transaction(async (tx) => {
			// in_progress or revision_requested -> return_submitted, or 409.
			// The UPDATE locks the run row, so a delivery waiting on it sees
			// return_submitted afterwards and gets a 409.
			await moveRun(tx, id, "submitReturn", {
				returnSubmittedAt: new Date(),
				returnNote: note ?? null,
			});

			// expected return = issued - delivered (BR-15), per product
			const expected = await getHoldingByProduct(tx, id);
			const lineIds = new Set(lines.map((line) => line.productId));
			if (
				lineIds.size !== lines.length ||
				lineIds.size !== expected.size ||
				lines.some((line) => !expected.has(line.productId))
			) {
				throw new HttpError(
					400,
					"Declare a return for each product on the run exactly once",
				);
			}
			// BR-16: a shortfall (or surplus) is explained when it's discovered
			const differs = lines.some(
				(line) => line.declaredReturn !== expected.get(line.productId),
			);
			if (differs && !note) {
				throw new HttpError(400, "Explain the difference in a return note");
			}

			for (const line of lines) {
				await tx
					.update(runItems)
					.set({ declaredReturnQty: line.declaredReturn })
					.where(
						and(eq(runItems.runId, id), eq(runItems.productId, line.productId)),
					);
			}
		});

		const [run] = await loadRuns({ id });
		res.json(run);
	},
);

export default router;
