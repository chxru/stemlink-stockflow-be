import { and, eq } from "drizzle-orm";
import express, { type Request, type Response } from "express";

import { db } from "../db.js";
import { loadRuns } from "../lib/distribution-runs.js";
import { HttpError } from "../lib/http-error.js";
import { findWarehouseByCode } from "../lib/warehouses.js";
import { requireRole } from "../middlewares/require-role.js";
import { mockManager, mockRunHistory } from "../mocks/fixtures.js";
import { distributionRuns } from "../schema.js";
import { idParamsSchema } from "../types/common.types.js";
import {
	acceptReturnSchema,
	listRunsQuerySchema,
	requestRevisionSchema,
} from "../types/distribution-run.types.js";

// Stock manager side of distribution runs and return approvals.
const router = express.Router();

// Every /distribution-runs route is for stock managers (see the note in
// stock-requests.controllers.ts on why the path is there).
router.use("/distribution-runs", requireRole("stock_manager"));

// Distribution Runs page, and Return Approvals
// (?status=return_submitted for pending, ?status=closed for accepted).
router.get("/distribution-runs", async (req: Request, res: Response) => {
	const {
		status,
		warehouse: warehouseCode,
		fdoId,
	} = listRunsQuerySchema.parse(req.query);

	let warehouseId: number | undefined;
	if (warehouseCode) {
		const warehouse = await findWarehouseByCode(warehouseCode);
		if (!warehouse) throw new HttpError(404, "Warehouse not found");
		warehouseId = warehouse.id;
	}

	res.json(await loadRuns({ status, warehouseId, fdoId }));
});

router.get("/distribution-runs/:id", async (req: Request, res: Response) => {
	const { id } = idParamsSchema.parse(req.params);

	const [run] = await loadRuns({ id });
	if (!run) throw new HttpError(404, "Run not found");
	res.json(run);
});

// Request Revision form: send a submitted return back to the FDO.
router.post(
	"/distribution-runs/:id/revision-request",
	async (req: Request, res: Response) => {
		const { id } = idParamsSchema.parse(req.params);
		const { feedback } = requestRevisionSchema.parse(req.body);

		// only a submitted return can be sent back
		const [updated] = await db
			.update(distributionRuns)
			.set({
				status: "revision_requested",
				revisionFeedback: feedback,
			})
			.where(
				and(
					eq(distributionRuns.id, id),
					eq(distributionRuns.status, "return_submitted"),
				),
			)
			.returning({ id: distributionRuns.id });

		if (!updated) {
			const [run] = await db
				.select({ id: distributionRuns.id })
				.from(distributionRuns)
				.where(eq(distributionRuns.id, id));
			if (!run) throw new HttpError(404, "Run not found");
			throw new HttpError(
				409,
				"Only a submitted return can be sent back for revision",
			);
		}

		const [run] = await loadRuns({ id: updated.id });
		res.json(run);
	},
);

// Accept Return: close the run and put the verified stock back.
router.post(
	"/distribution-runs/:id/acceptance",
	async (req: Request, res: Response) => {
		const { id } = idParamsSchema.parse(req.params);
		const { note } = acceptReturnSchema.parse(req.body);

		// TODO(returns): Session 7. Mock response, nothing is written. The
		// real version, in one transaction and only while 'return_submitted':
		// sets verified_return_qty per product, inserts a `return` movement
		// per product (+verified qty), and sets status = 'closed', closed_at,
		// verification_note (required when there is a variance), and
		// closed_by_id = stock_movements.created_by_id = currentUser(req).id.
		const [mock] = mockRunHistory;
		res.json({
			...mock,
			id,
			closedBy: mockManager,
			closedAt: new Date().toISOString(),
			verificationNote: note ?? null,
		});
	},
);

export default router;
