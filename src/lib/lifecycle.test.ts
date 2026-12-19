import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { requestStatus, runStatus } from "../schema.js";
import { requestTransitions, runTransitions } from "./lifecycle.js";

// The transitions table is data, so it can be checked without a database:
// does it match the state machine diagrams from the session?

type Table = Record<string, { from: readonly string[]; to: string }>;

/** Every [from, to] arrow in a transitions table. */
function arrows(table: Table) {
	return Object.values(table).flatMap(({ from, to }) =>
		from.map((start) => [start, to] as const),
	);
}

/** The statuses that can be reached from `start` by following arrows. */
function reachableFrom(table: Table, start: string) {
	const seen = new Set([start]);
	const queue = [start];
	while (queue.length > 0) {
		const current = queue.shift();
		for (const [from, to] of arrows(table)) {
			if (from === current && !seen.has(to)) {
				seen.add(to);
				queue.push(to);
			}
		}
	}
	return seen;
}

describe("request transitions", () => {
	it("can reach every request status from pending", () => {
		const reachable = reachableFrom(requestTransitions, "pending");
		assert.deepEqual(
			[...reachable].sort(),
			[...requestStatus.enumValues].sort(),
		);
	});

	it("has no way out of approved or rejected", () => {
		for (const [from] of arrows(requestTransitions)) {
			assert.notEqual(from, "approved");
			assert.notEqual(from, "rejected");
		}
	});
});

describe("run transitions", () => {
	it("can reach every run status from awaiting_collection", () => {
		const reachable = reachableFrom(runTransitions, "awaiting_collection");
		assert.deepEqual([...reachable].sort(), [...runStatus.enumValues].sort());
	});

	it("has no way out of closed", () => {
		for (const [from] of arrows(runTransitions)) {
			assert.notEqual(from, "closed");
		}
	});

	it("lets a return be resubmitted after a send-back", () => {
		assert.ok(runTransitions.submitReturn.from.includes("revision_requested"));
	});

	it("can only collect a run once", () => {
		assert.deepEqual(runTransitions.collect.from, ["awaiting_collection"]);
		const backToStart = arrows(runTransitions).some(
			([, to]) => to === "awaiting_collection",
		);
		assert.equal(backToStart, false);
	});
});
