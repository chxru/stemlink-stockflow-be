import { eq } from "drizzle-orm";

import { type Db, db } from "../db.js";
import { warehouses } from "../schema.js";

export async function findWarehouseByCode(code: string) {
	const [warehouse] = await db
		.select()
		.from(warehouses)
		.where(eq(warehouses.code, code));
	return warehouse;
}

/**
 * Take the right to make stock decisions for one warehouse, until the
 * transaction ends. Call it inside db.transaction(), before reading stock.
 *
 * Stock is a SUM over the ledger, and you can't lock a SUM. So the
 * warehouse row stands in for "this warehouse's stock": allocation and
 * collection both lock it first, and a second one for the same warehouse
 * waits here until the first commits or rolls back. Other warehouses don't
 * wait.
 */
export async function lockWarehouse(tx: Db, warehouseId: number) {
	const [warehouse] = await tx
		.select({ id: warehouses.id })
		.from(warehouses)
		.where(eq(warehouses.id, warehouseId))
		.for("update");
	if (!warehouse) throw new Error(`Warehouse ${warehouseId} doesn't exist`);
}
