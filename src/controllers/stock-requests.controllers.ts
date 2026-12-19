import { and, eq } from "drizzle-orm";
import express, { type Request, type Response } from "express";

import { db } from "../db.js";
import { HttpError } from "../lib/http-error.js";
import { moveRequest } from "../lib/lifecycle.js";
import { getAvailableStock } from "../lib/stock.js";
import { loadStockRequests } from "../lib/stock-requests.js";
import { findWarehouseByCode, lockWarehouse } from "../lib/warehouses.js";
import { currentUser } from "../middlewares/attach-user.js";
import { requireRole } from "../middlewares/require-role.js";
import { stockRequestItems } from "../schema.js";
import { idParamsSchema } from "../types/common.types.js";
import {
	allocateStockRequestSchema,
	listStockRequestsQuerySchema,
	rejectStockRequestSchema,
} from "../types/stock-request.types.js";

// Stock manager side of the request -> allocation -> acceptance cycle.
const router = express.Router();

// Every /stock-requests route is for stock managers. The path matters: all
// routers are mounted at /api, so a router.use() *without* a path would run
// for every request passing through this router, /api/fdo/* included.
router.use("/stock-requests", requireRole("stock_manager"));

// Stock Requests page: pending tab (?status=pending) and history.
router.get("/stock-requests", async (req: Request, res: Response) => {
	const {
		status,
		warehouse: warehouseCode,
		fdoId,
	} = listStockRequestsQuerySchema.parse(req.query);

	let warehouseId: number | undefined;
	if (warehouseCode) {
		const warehouse = await findWarehouseByCode(warehouseCode);
		if (!warehouse) throw new HttpError(404, "Warehouse not found");
		warehouseId = warehouse.id;
	}

	res.json(await loadStockRequests({ status, warehouseId, fdoId }));
});

router.get("/stock-requests/:id", async (req: Request, res: Response) => {
	const { id } = idParamsSchema.parse(req.params);

	const [request] = await loadStockRequests({ id });
	if (!request) throw new HttpError(404, "Request not found");
	res.json(request);
});

// Send Allocation dialog: the manager decides what is actually issued (BR-7).
// Nothing leaves the ledger here: an allocation is a promise. Stock leaves at
// collection (fdo.controllers.ts).
router.post(
	"/stock-requests/:id/allocation",
	async (req: Request, res: Response) => {
		const { id } = idParamsSchema.parse(req.params);
		const { note, products } = allocateStockRequestSchema.parse(req.body);
		const user = currentUser(req);

		await db.transaction(async (tx) => {
			// pending -> allocation_ready, or 404/409
			const request = await moveRequest(tx, id, "allocate", {
				decidedById: user.id, // who decided: from the token
				allocatedAt: new Date(),
				allocationNote: note ?? null,
			});

			// One line per product on the request, each at most what was asked.
			// A 400 thrown here rolls the status change back too.
			const items = await tx
				.select()
				.from(stockRequestItems)
				.where(eq(stockRequestItems.requestId, id));
			const requested = new Map(
				items.map((item) => [item.productId, item.requestedQty]),
			);
			const lineIds = new Set(products.map((line) => line.productId));
			if (
				lineIds.size !== products.length ||
				lineIds.size !== requested.size ||
				products.some((line) => !requested.has(line.productId))
			) {
				throw new HttpError(
					400,
					"Allocate each product on the request exactly once",
				);
			}
			for (const line of products) {
				if (line.allocated > (requested.get(line.productId) ?? 0)) {
					throw new HttpError(
						400,
						`Product ${line.productId}: can't allocate more than was requested`,
					);
				}
			}
			if (products.every((line) => line.allocated === 0)) {
				throw new HttpError(
					400,
					"Allocate at least one unit, or reject the request",
				);
			}

			// Two allocations for the same warehouse take turns from here, so
			// they can't both promise the same units. Read stock only after
			// holding the lock.
			await lockWarehouse(tx, request.warehouseId);
			const available = await getAvailableStock(tx, request.warehouseId);

			for (const line of products) {
				const left = available.get(line.productId) ?? 0;
				if (line.allocated > left) {
					throw new HttpError(
						409,
						`Only ${left} of product ${line.productId} available`,
					);
				}
				await tx
					.update(stockRequestItems)
					.set({ allocatedQty: line.allocated })
					.where(
						and(
							eq(stockRequestItems.requestId, id),
							eq(stockRequestItems.productId, line.productId),
						),
					);
			}
		});

		const [request] = await loadStockRequests({ id });
		res.json(request);
	},
);

// Reject Request dialog. One guarded UPDATE: a single statement is already
// all-or-nothing, so no transaction is needed.
router.post(
	"/stock-requests/:id/rejection",
	async (req: Request, res: Response) => {
		const { id } = idParamsSchema.parse(req.params);
		const { reason } = rejectStockRequestSchema.parse(req.body);
		const user = currentUser(req);

		await moveRequest(db, id, "reject", {
			decidedById: user.id, // who decided: from the token
			rejectedAt: new Date(),
			rejectionReason: reason,
		});

		const [request] = await loadStockRequests({ id });
		res.json(request);
	},
);

export default router;
