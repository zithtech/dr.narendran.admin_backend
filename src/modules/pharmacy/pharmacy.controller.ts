import type { NextFunction, Request, Response } from "express";

import {
  BadRequestError,
  ForbiddenError,
  NotFoundError,
  UnauthorizedError,
} from "@/http/errors.js";
import { rbacService } from "@/modules/rbac/rbac.service.js";

import { toAppError } from "@/http/toAppError.js";

import { pharmacyService } from "./pharmacy.service.js";

function getAuthenticatedUser(req: Request): NonNullable<Request["user"]> {
  if (!req.user?.id) {
    throw new UnauthorizedError("Authentication required.");
  }
  return req.user;
}

export const PharmacyController = {
  async getMyPharmacyOrders(req: Request, res: Response, next: NextFunction) {
    try {
      const user = getAuthenticatedUser(req);
      const status = typeof req.query["status"] === "string" ? req.query["status"] : "all";

      const orders = await pharmacyService.getMyPharmacyOrders({
        user_id: String(user.id),
        status,
      });
      res.json({ success: true, orders });
    } catch (err) {
      throw toAppError(err, "Failed to fetch pharmacy orders");
    }
  },

  async createOrder(req: Request, res: Response, _next: NextFunction) {
    try {
      const user = getAuthenticatedUser(req);
      const { prescription_id, items, delivery_address } = req.body || {};
      if (!prescription_id || !Array.isArray(items) || items.length === 0) {
        throw new BadRequestError("prescription_id and items array are required");
      }

      const order = await pharmacyService.createOrder({
        user_id: String(user.id),
        prescription_id,
        items,
        delivery_address,
      });
      res.status(201).json({ status: "success", data: order });
    } catch (err) {
      throw toAppError(err, "Failed to place pharmacy order");
    }
  },

  async getOrderById(req: Request, res: Response, _next: NextFunction) {
    try {
      const user = getAuthenticatedUser(req);
      const id = String(req.params["id"] || "").trim();
      if (!id || id === "undefined" || id === "null") {
        throw new BadRequestError("Invalid order ID");
      }

      const order = await pharmacyService.getOrderById(id);
      if (!order) {
        throw new NotFoundError("Pharmacy order not found");
      }

      const isOwner = await pharmacyService.isOrderOwnedByUser(order, String(user.id));
      if (!isOwner) {
        if (user.role === "patient") {
          throw new ForbiddenError("You do not have permission to view this pharmacy order.");
        }
        const roleName = user.rbacRole || user.role;
        const canReadOrders = await rbacService.hasPermission(roleName, "ORDERS", "read", ["PHARMACY"]);
        if (!canReadOrders) {
          throw new ForbiddenError("You do not have permission to view this pharmacy order.");
        }
      }

      res.json({ status: "success", data: order });
    } catch (err) {
      throw toAppError(err, "Failed to fetch pharmacy order");
    }
  },
};
