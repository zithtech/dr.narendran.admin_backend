import { type NextFunction, type Request, type Response, Router } from "express";

import { ForbiddenError, UnauthorizedError } from "@/http/errors.js";
import { requireAuth } from "@/http/middleware/authenticate.js";
import { requirePermission } from "@/http/middleware/rbac.middleware.js";
import { validate } from "@/http/middleware/validate.js";
import { OrdersController } from "@/modules/orders/orders.controller.js";
import {
  orderIdParamSchema,
  updateOrderStatusSchema,
} from "@/modules/orders/orders.schema.js";

import { toAppError } from "@/http/toAppError.js";

import { PharmacyController } from "./pharmacy.controller.js";

export const pharmacyRouter: Router = Router();

pharmacyRouter.use(requireAuth);

pharmacyRouter.get("/orders/my-orders", PharmacyController.getMyPharmacyOrders);
pharmacyRouter.get("/orders", PharmacyController.getMyPharmacyOrders);
pharmacyRouter.post("/orders", PharmacyController.createOrder);
pharmacyRouter.get("/orders/:id", PharmacyController.getOrderById);

pharmacyRouter.patch(
  "/orders/:id/status",
  requirePermission("ORDERS", "update", ["PHARMACY"]),
  (req: Request, _res: Response, next: NextFunction) => {
    if (!req.user?.id) {
      next(new UnauthorizedError("Authentication required."));
      return;
    }
    if (req.user.role === "patient") {
      next(new ForbiddenError("Patients are not allowed to update order status."));
      return;
    }
    next();
  },
  validate({ params: orderIdParamSchema, body: updateOrderStatusSchema }),
  OrdersController.updateStatus,
);
