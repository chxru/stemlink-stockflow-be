// Fire two requests at the running API at the same moment, to watch a race.
// By hand in Bruno you're never fast enough; Promise.all sends both together.
//
//   TOKEN=<fdo token>     npm run race -- collect <runId>
//   TOKEN=<manager token> npm run race -- allocate <requestA> <requestB> <productId> <qty>
//
// collect:  taps "Confirm collection" twice. Expect one 200 and one 409, and
//           only one set of `issue` rows in stock_movements.
// allocate: two allocations from the same warehouse at once, each request
//           for that one product. With little stock left, expect one 200 and
//           one 409. Comment out lockWarehouse() in
//           src/controllers/stock-requests.controllers.ts to watch both
//           succeed and promise more than the shelf holds.
//
// Get a token in the web app's browser console: await Clerk.session.getToken()
// It lasts 60 seconds, so copy it right before running this.

const base = process.env.API_URL ?? "http://localhost:4000/api";
const token = process.env.TOKEN;
const [command, ...args] = process.argv.slice(2);

function usage(): never {
	console.error(
		"Usage:\n" +
			"  TOKEN=... npm run race -- collect <runId>\n" +
			"  TOKEN=... npm run race -- allocate <requestA> <requestB> <productId> <qty>",
	);
	process.exit(1);
}

if (!token) usage();

async function post(label: string, path: string, body?: unknown) {
	const started = performance.now();
	const res = await fetch(`${base}${path}`, {
		method: "POST",
		headers: {
			authorization: `Bearer ${token}`,
			"content-type": "application/json",
		},
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	const data = (await res.json()) as { error?: unknown; status?: string };
	const ms = Math.round(performance.now() - started);
	const summary = data.error ?? `status: ${data.status}`;
	console.log(`${label}  ${res.status}  ${ms}ms  ${JSON.stringify(summary)}`);
}

if (command === "collect") {
	const [runId] = args;
	if (!runId) usage();
	const path = `/fdo/distribution-runs/${runId}/collection`;
	await Promise.all([post("tap 1", path), post("tap 2", path)]);
} else if (command === "allocate") {
	const [requestA, requestB, productId, qty] = args;
	if (!requestA || !requestB || !productId || !qty) usage();
	const body = {
		products: [{ productId: Number(productId), allocated: Number(qty) }],
	};
	await Promise.all([
		post(`request ${requestA}`, `/stock-requests/${requestA}/allocation`, body),
		post(`request ${requestB}`, `/stock-requests/${requestB}/allocation`, body),
	]);
} else {
	usage();
}
