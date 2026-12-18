import "dotenv/config";
import { clerkMiddleware } from "@clerk/express";
import cors from "cors";
import express from "express";

import distributionRunsRouter from "./controllers/distribution-runs.controllers.js";
import fdoRouter from "./controllers/fdo.controllers.js";
import meRouter from "./controllers/me.controllers.js";
import outletsRouter from "./controllers/outlets.controllers.js";
import productsRouter from "./controllers/products.controllers.js";
import stockRouter from "./controllers/stock.controllers.js";
import stockRequestsRouter from "./controllers/stock-requests.controllers.js";
import usersRouter from "./controllers/users.controllers.js";
import warehousesRouter from "./controllers/warehouses.controllers.js";
import { attachUser } from "./middlewares/attach-user.js";
import { errorHandler, notFound } from "./middlewares/errors.js";
import { requestLogger } from "./middlewares/request-logger.js";

// clerkMiddleware can't verify anything without these, and every request
// would fail with a vague 500. Fail loudly at startup instead.
for (const name of ["CLERK_PUBLISHABLE_KEY", "CLERK_SECRET_KEY"]) {
	if (!process.env[name]) {
		console.error(
			`Missing ${name}. Copy it from the Clerk dashboard into .env`,
		);
		process.exit(1);
	}
}

const app = express();
// the frontend's VITE_SERVER_URL points at 4000 (it runs on 3000 itself)
const port = Number(process.env.PORT ?? 4000);

// Browsers may only call this API from these origins (comma separated).
// Native mobile apps aren't browsers, so CORS doesn't apply to them.
const corsOrigins = (
	process.env.CORS_ORIGINS ?? "http://localhost:3000,http://127.0.0.1:3000"
)
	.split(",")
	.map((origin) => origin.trim());

// Middleware runs top to bottom, for every request that reaches it.
app.use(requestLogger); // first, so it times the whole request
app.use(cors({ origin: corsOrigins })); // the frontend runs on a different port
app.use(express.json());
// Reads the session token (Authorization: Bearer ... or the __session cookie),
// checks its signature and expiry, and makes getAuth(req) work. It doesn't
// block anyone: attachUser (below) does that.
app.use(clerkMiddleware());

// Public: registered before attachUser, so it needs no token.
app.get("/health", (_req, res) => {
	res.json({ status: "ok" });
});

// Everything under /api needs a signed-in user (401/403 otherwise). A route
// added later is protected without anyone remembering to protect it.
app.use("/api", attachUser);

// Which *role* may call what is decided in each router, with requireRole.
app.use(
	"/api",
	meRouter,
	warehousesRouter,
	productsRouter,
	outletsRouter,
	usersRouter,
	stockRouter,
	stockRequestsRouter,
	distributionRunsRouter,
	fdoRouter,
);

// Last: nothing matched, so 404. Then every thrown error, from any
// middleware or handler (Express 5 catches async ones too), lands in
// errorHandler, which sends the one error shape.
app.use(notFound);
app.use(errorHandler);

app.listen(port, (error) => {
	if (error) {
		console.error("couldn't start server", error);
		return;
	}

	console.log(`server is running in localhost:${port}`);
});
