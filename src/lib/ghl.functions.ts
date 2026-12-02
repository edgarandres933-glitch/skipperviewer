// Wrappers delgados con createServerFn para exponer los datos de la subcuenta
// al cliente. Solo importan desde ghl.server.ts (que queda fuera del bundle).

import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";

import {
  getLeadsData,
  getCustomersData,
  getOrdersData,
  getAdvisorsData,
  getDashboardData,
  getSourceStatus,
  clearGhlCache,
  updateOrderAmount,
  updateOrderDetails,
  sendOrderPaymentReminder,
  getOrderActivity,
  addOrUpdateOrderTask,
  removeOrderTaskItem,
  createOrderAppointmentItem,
  removeOrderAppointmentItem,
} from "./ghl.server";

export const fetchLeads = createServerFn({ method: "GET" }).handler(async () => {
  return getLeadsData();
});

export const fetchCustomers = createServerFn({ method: "GET" }).handler(async () => {
  return getCustomersData();
});

export const fetchOrders = createServerFn({ method: "GET" }).handler(async () => {
  return getOrdersData();
});

export const fetchAdvisors = createServerFn({ method: "GET" }).handler(async () => {
  return getAdvisorsData();
});

export const fetchDashboard = createServerFn({ method: "GET" }).handler(async () => {
  return getDashboardData();
});

export const fetchAdvisorById = createServerFn({ method: "GET" })
  .validator((data) => z.object({ id: z.string() }).parse(data))
  .handler(async ({ data }) => {
    const advisors = await getAdvisorsData();
    const advisor = advisors.find((a) => a.id === data.id);
    if (!advisor) throw new Error("Asesor no encontrado");
    const leads = await getLeadsData();
    const assigned = leads.filter((l) => advisor.assignedLeadIds.includes(l.id));
    return { advisor, leads: assigned };
  });

export const fetchSourceStatus = createServerFn({ method: "GET" }).handler(async () => {
  return getSourceStatus();
});

export const refreshGhlData = createServerFn({ method: "POST" }).handler(async () => {
  clearGhlCache();
  return { ok: true, clearedAt: new Date().toISOString() };
});

export const saveOrderAmount = createServerFn({ method: "POST" })
  .validator((data) =>
    z
      .object({
        orderId: z.string(),
        amount: z.number().min(0),
      })
      .parse(data),
  )
  .handler(async ({ data }) => {
    return updateOrderAmount(data.orderId, data.amount);
  });

export const saveOrderDetails = createServerFn({ method: "POST" })
  .validator((data) =>
    z
      .object({
        orderId: z.string(),
        amount: z.number().min(0).optional(),
        deposit: z.number().min(0).optional(),
        course: z.string().optional(),
        advisor: z.string().optional(),
        advisorId: z.string().optional(),
        tasks: z
          .array(
            z.object({
              id: z.string(),
              title: z.string(),
              dueDate: z.string().optional(),
              completed: z.boolean().optional(),
            }),
          )
          .optional(),
        appointments: z
          .array(
            z.object({
              id: z.string(),
              title: z.string(),
              date: z.string(),
              time: z.string().optional(),
              notes: z.string().optional(),
            }),
          )
          .optional(),
      })
      .parse(data),
  )
  .handler(async ({ data }) => {
    const { orderId, ...details } = data;
    return updateOrderDetails(orderId, details);
  });

export const sendOrderReminder = createServerFn({ method: "POST" })
  .validator((data) =>
    z
      .object({
        orderId: z.string(),
        contactId: z.string().optional(),
        phone: z.string().optional(),
        message: z.string().min(1),
      })
      .parse(data),
  )
  .handler(async ({ data }) => {
    return sendOrderPaymentReminder(data);
  });

export const fetchOrderActivity = createServerFn({ method: "GET" })
  .validator((data) =>
    z
      .object({
        orderId: z.string(),
        contactId: z.string().optional(),
      })
      .parse(data),
  )
  .handler(async ({ data }) => {
    return getOrderActivity(data.orderId, data.contactId);
  });

export const saveOrderTask = createServerFn({ method: "POST" })
  .validator((data) =>
    z
      .object({
        orderId: z.string(),
        contactId: z.string().optional(),
        assignedTo: z.string().optional(),
        task: z.object({
          id: z.string(),
          ghlId: z.string().optional(),
          title: z.string(),
          dueDate: z.string().optional(),
          completed: z.boolean().optional(),
        }),
      })
      .parse(data),
  )
  .handler(async ({ data }) => {
    return addOrUpdateOrderTask(data);
  });

export const deleteOrderTask = createServerFn({ method: "POST" })
  .validator((data) =>
    z
      .object({
        orderId: z.string(),
        contactId: z.string().optional(),
        taskId: z.string(),
        ghlId: z.string().optional(),
      })
      .parse(data),
  )
  .handler(async ({ data }) => {
    return removeOrderTaskItem(data);
  });

export const saveOrderAppointment = createServerFn({ method: "POST" })
  .validator((data) =>
    z
      .object({
        orderId: z.string(),
        contactId: z.string().optional(),
        calendarId: z.string().optional(),
        assignedUserId: z.string().optional(),
        appointment: z.object({
          id: z.string(),
          ghlId: z.string().optional(),
          calendarId: z.string().optional(),
          title: z.string(),
          date: z.string(),
          time: z.string().optional(),
          notes: z.string().optional(),
          status: z.string().optional(),
        }),
      })
      .parse(data),
  )
  .handler(async ({ data }) => {
    return createOrderAppointmentItem(data);
  });

export const deleteOrderAppointment = createServerFn({ method: "POST" })
  .validator((data) =>
    z
      .object({
        orderId: z.string(),
        appointmentId: z.string(),
        ghlId: z.string().optional(),
      })
      .parse(data),
  )
  .handler(async ({ data }) => {
    return removeOrderAppointmentItem(data);
  });
