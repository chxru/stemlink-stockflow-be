import { and, eq, ne } from "drizzle-orm";
import express, { type Request, type Response } from "express";

import { db } from "../db.js";
import { loadRuns } from "../lib/distribution-runs.js";
import { sumBy } from "../lib/format.js";
import { findOwnRequest, findOwnRun } from "../lib/ownership.js";
import { getRunTotalsByProduct, getStockLevels } from "../lib/stock.js";
import { loadStockRequests } from "../lib/stock-requests.js";
import { currentUser } from "../middlewares/attach-user.js";
import { requireRole } from "../middlewares/require-role.js";
import {
	mockActiveRun,
	mockFdo,
	mockFdoStockRequests,
	mockWarehouse,
} from "../mocks/fixtures.js";
import { distributionRuns, products } from "../schema.js";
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
const router = express.Router();

router.use("/fdo", requireRole("fdo"));

// Summary cards on the FDO Stock Requests page: figures for the FDO's home
// warehouse. The warehouse comes from their user row, not a query parameter.
router.get("/fdo/summary", async (req: Request, res: Response) => {
	const user = currentUser(req);
	const warehouseId = user.homeWarehouseId;
	// can't happen: a CHECK constraint requires a home warehouse for FDOs
	if (!warehouseId) throw new Error(`FDO ${user.id} has no home warehouse`);

	const runInWarehouse = eq(distributionRuns.warehouseId, warehouseId);
	const [activeProducts, stockLevels, openRuns, closedRuns] = await Promise.all(
		[
			db
				.select({ id: products.id })
				.from(products)
				.where(eq(products.isActive, true)),
			getStockLevels({ warehouseIds: [warehouseId] }),
			getRunTotalsByProduct(
				and(ne(distributionRuns.status, "closed"), runInWarehouse),
			),
			getRunTotalsByProduct(
				and(eq(distributionRuns.status, "closed"), runInWarehouse),
			),
		],
	);

	res.json({
		activeProducts: activeProducts.length,
		remainingStock: sumBy(stockLevels, (level) => level.quantity),
		// out on runs right now: issued but not delivered yet
		withFdos: sumBy([...openRuns.values()], (t) => t.issued - t.delivered),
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

// Request Stock dialog.
router.post("/fdo/stock-requests", (req: Request, res: Response) => {
	const { route, plannedDate, note, products } = createStockRequestSchema.parse(
		req.body,
	);

	// TODO(lifecycle): Session 6. Insert a stock_request
	// (fdo_id = currentUser(req).id, status 'pending') and its
	// stock_request_items in one transaction. Mock response for now.
	res.status(201).json({
		id: 1062,
		status: "pending",
		fdo: mockFdo,
		warehouse: mockWarehouse,
		route: route ?? null,
		plannedDate: plannedDate ?? null,
		note: note ?? null,
		requestedAt: new Date().toISOString(),
		decidedBy: null,
		allocatedAt: null,
		allocationNote: null,
		rejectedAt: null,
		rejectionReason: null,
		acceptedAt: null,
		run: null,
		totalRequested: products.reduce((total, line) => total + line.quantity, 0),
		totalAllocated: null,
		products: products.map((line) => ({
			productId: line.productId,
			sku: "MOCK-SKU",
			name: "Mock product",
			requested: line.quantity,
			allocated: null,
			available: 0,
		})),
	});
});

// Accept Allocation dialog: the FDO agrees to the allocated quantities.
router.post(
	"/fdo/stock-requests/:id/acceptance",
	async (req: Request, res: Response) => {
		const { id } = idParamsSchema.parse(req.params);
		await findOwnRequest(currentUser(req), id); // 404 unless it's theirs

		// TODO(lifecycle): Session 6. Only while 'allocation_ready'. Then in
		// one transaction: status = 'approved', create the distribution_run
		// and run_items. The one-open-run index rejects this if the FDO
		// already has an open run. Stock leaves the ledger (`issue` movements)
		// here or at collection: decide in Session 6 (see AGENTS.md).
		// Mock response for now.
		const [mock] = mockFdoStockRequests;
		res.json({
			...mock,
			id,
			status: "approved",
			acceptedAt: new Date().toISOString(),
			run: { id: mockActiveRun.id, status: "awaiting_collection" },
		});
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

// Confirm Collection dialog.
router.post(
	"/fdo/distribution-runs/:id/collection",
	async (req: Request, res: Response) => {
		const { id } = idParamsSchema.parse(req.params);
		await findOwnRun(currentUser(req), id); // 404 unless it's theirs

		// TODO(lifecycle): Session 6. Only while 'awaiting_collection'. Sets
		// status = 'in_progress' and collected_at. Mock response for now.
		res.json({
			...mockActiveRun,
			id,
			status: "in_progress",
			collectedAt: new Date().toISOString(),
		});
	},
);

// Record Outlet Delivery dialog.
router.post(
	"/fdo/distribution-runs/:id/deliveries",
	async (req: Request, res: Response) => {
		const { id } = idParamsSchema.parse(req.params);
		const { outletId, note, products } = recordDeliverySchema.parse(req.body);
		await findOwnRun(currentUser(req), id); // 404 unless it's theirs

		// TODO(lifecycle): Session 6. Only while 'in_progress'. Each quantity
		// must not exceed what is left (issued - delivered). Inserts a
		// delivery and its delivery_items. Mock response for now.
		res.status(201).json({
			id: 2004,
			runId: id,
			outlet: { id: outletId, name: "Mock outlet", area: "Mock area" },
			deliveredAt: new Date().toISOString(),
			note: note ?? null,
			totalUnits: products.reduce((total, line) => total + line.quantity, 0),
			products: products.map((line) => ({
				productId: line.productId,
				sku: "MOCK-SKU",
				name: "Mock product",
				quantity: line.quantity,
			})),
		});
	},
);

// Finish Run -> Submit Return dialog.
router.post(
	"/fdo/distribution-runs/:id/return",
	async (req: Request, res: Response) => {
		const { id } = idParamsSchema.parse(req.params);
		const { note } = submitReturnSchema.parse(req.body);
		await findOwnRun(currentUser(req), id); // 404 unless it's theirs

		// TODO(lifecycle): Session 6. Only while 'in_progress' or
		// 'revision_requested'. Sets declared_return_qty per product, then
		// status = 'return_submitted', return_submitted_at and return_note
		// (required when any declared return differs from expected).
		res.json({
			...mockActiveRun,
			id,
			status: "return_submitted",
			returnSubmittedAt: new Date().toISOString(),
			returnNote: note ?? null,
		});
	},
);

export default router;
