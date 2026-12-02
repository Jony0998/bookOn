import { ExtendedRequest } from "../libs/types/member";
import { Response } from "express";
import { T } from "../libs/types/common";
import Errors, { HttpCode, Message } from "../libs/types/Errors";
import { parsePagination } from "../libs/types/config";
import OrderService from "../models/Order.service";
import { OrderInquiry, OrderUpdateInput } from "../libs/types/order";
import { OrderStatus } from "../libs/types/enums/order.enum";
import { realtime } from "../realtime";
import { telegram } from "../telegram";
import notifyService from "../models/Notify.service";

const orderService = new OrderService();

const orderController: T = {};

orderController.createOrder = async (req: ExtendedRequest, res: Response ) => {
   try {
      console.log("createOrder");
      const result = await orderService.createOrder(req.member, req.body);
      realtime.orderCreated(result);
      telegram.orderCreated(result);
      // the cart became an order: no "books are waiting" reminder
      notifyService.clearCart(String(req.member._id)).catch(() => undefined);

   res.status(HttpCode.CREATED).json({result});
   } catch(err) {
   console.log("Error createOrder:", err);
    if (err instanceof Errors) res.status(err.code).json(err);
    else res.status(Errors.standard.code).json(Errors.standard);
   }
};

orderController.getMyOrders = async (req: ExtendedRequest, res: Response ) => {
   try {
      console.log("getMyOrders");
      const {page, limit, orderStatus} = req.query;
      if (!Object.values(OrderStatus).includes(orderStatus as OrderStatus))
        throw new Errors(HttpCode.BAD_REQUEST, Message.INVALID_INPUT);
      const inquiry: OrderInquiry = {
        ...parsePagination(page, limit),
        orderStatus: orderStatus as OrderStatus,
      };
      const result = await orderService.getMyOrders(req.member, inquiry);

      res.status(HttpCode.OK).json(result);
   } catch(err) {
   console.log("Error getMyOrders:", err);
    if (err instanceof Errors) res.status(err.code).json(err);
    else res.status(Errors.standard.code).json(Errors.standard);
   }
};

orderController.updateOrder = async (req: ExtendedRequest, res: Response ) => {
   try {
      console.log("updateOrder");
      const input: OrderUpdateInput = req.body;
      const result = await orderService.updateOrder(req.member, input);
      realtime.orderStatus(result, "READER");
      telegram.orderStatus(result, "READER");

      res.status(HttpCode.OK).json({ result });
   } catch(err) {
   console.log("Error updateOrder:", err);
    if (err instanceof Errors) res.status(err.code).json(err);
    else res.status(Errors.standard.code).json(Errors.standard);
   }
};

/** Admin panel: confirm / deliver / cancel (session-authenticated library) */
orderController.updateOrderByLibrary = async (req: ExtendedRequest, res: Response) => {
   try {
      const result = await orderService.updateOrderByLibrary(String(req.params.id), req.body?.orderStatus);
      realtime.orderStatus(result, "LIBRARY");
      telegram.orderStatus(result, "LIBRARY");
      res.status(HttpCode.OK).json({ result });
   } catch (err) {
      console.log("Error updateOrderByLibrary:", err);
      if (err instanceof Errors) res.status(err.code).json(err);
      else res.status(Errors.standard.code).json(Errors.standard);
   }
};

export default orderController;