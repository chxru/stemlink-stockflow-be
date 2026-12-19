import express, { type Request, type Response } from "express";

import { db } from "../db.js";
import { loadRuns } from "../lib/distribution-runs.js";
import { toPerson } from "../lib/format.js";
import { HttpError } from "../lib/http-error.js";
import { moveRun } from "../lib/lifecycle.js";
import { findWarehouseByCode } from "../lib/warehouses.js";
import { currentUser } from "../middlewares/attach-user.js";
import { requireRole } from "../middlewares/require-role.js";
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

		// only a submitted return can be sent back: return_submitted ->
		// revision_requested in one guarded UPDATE, or 404/409 (lib/lifecycle.ts)
		await moveRun(db, id, "requestRevision", { revisionFeedback: feedback });

		const [run] = await loadRuns({ id });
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
		const [run] = await loadRuns({ id });
		if (!run) throw new HttpError(404, "Run not found");
		res.json({
			...run,
			status: "closed",
			closedBy: toPerson(currentUser(req)),
			closedAt: new Date().toISOString(),
			verificationNote: note ?? null,
		});
	},
);

export default router;
