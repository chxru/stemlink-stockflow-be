import express, { type Request, type Response } from "express";

import { HttpError } from "../lib/http-error.js";
import { loadStockRequests } from "../lib/stock-requests.js";
import { findWarehouseByCode } from "../lib/warehouses.js";
import { requireRole } from "../middlewares/require-role.js";
import { mockFdoStockRequests, mockManager } from "../mocks/fixtures.js";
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

// Send Allocation dialog.
router.post(
	"/stock-requests/:id/allocation",
	async (req: Request, res: Response) => {
		const { id } = idParamsSchema.parse(req.params);
		const { note } = allocateStockRequestSchema.parse(req.body);

		// TODO(lifecycle): Session 6. Mock response, nothing is written. The
		// real version, only while the request is 'pending', sets each
		// allocated_qty, then status = 'allocation_ready', allocated_at,
		// allocation_note and decided_by_id = currentUser(req).id.
		const [mock] = mockFdoStockRequests;
		res.json({
			...mock,
			id,
			status: "allocation_ready",
			decidedBy: mockManager,
			allocatedAt: new Date().toISOString(),
			allocationNote: note ?? null,
		});
	},
);

// Reject Request dialog.
router.post(
	"/stock-requests/:id/rejection",
	async (req: Request, res: Response) => {
		const { id } = idParamsSchema.parse(req.params);
		const { reason } = rejectStockRequestSchema.parse(req.body);

		// TODO(lifecycle): Session 6. Mock response, nothing is written. The
		// real version, only while the request is 'pending', sets
		// status = 'rejected', rejected_at, rejection_reason and
		// decided_by_id = currentUser(req).id.
		const [, , mock] = mockFdoStockRequests;
		res.json({
			...mock,
			id,
			decidedBy: mockManager,
			rejectedAt: new Date().toISOString(),
			rejectionReason: reason,
		});
	},
);

export default router;
