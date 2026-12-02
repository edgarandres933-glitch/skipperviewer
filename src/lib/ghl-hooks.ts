// Hooks de React Query para consumir las funciones de servidor de la subcuenta.
// Browser-safe: importa solo ghl.functions.ts (wrappers delgados).

import { useMutation, useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";

import {
  fetchLeads,
  fetchCustomers,
  fetchOrders,
  fetchAdvisors,
  fetchDashboard,
  fetchAdvisorById,
  fetchSourceStatus,
  saveOrderAmount,
  saveOrderDetails,
  sendOrderReminder,
  fetchOrderActivity,
  saveOrderTask,
  deleteOrderTask,
  saveOrderAppointment,
  deleteOrderAppointment,
} from "./ghl.functions";

export const GHL_QUERY_KEYS = {
  leads: ["ghl", "leads"] as const,
  customers: ["ghl", "customers"] as const,
  orders: ["ghl", "orders"] as const,
  advisors: ["ghl", "advisors"] as const,
  dashboard: ["ghl", "dashboard"] as const,
  sourceStatus: ["ghl", "source-status"] as const,
  advisor: (id: string) => ["ghl", "advisor", id] as const,
  orderActivity: (orderId: string) => ["ghl", "order-activity", orderId] as const,
};

// Los datos de la subcuenta se cachean 5 minutos en el cliente para que
// navegar entre páginas NO dispare un refetch cada vez. El servidor además
// mantiene su propio cache (10 min) con deduplicación, así que la información
// de los últimos 3 meses siempre queda disponible sin tener que actualizar.
const STALE_TIME = 5 * 60 * 1000; // 5 min

/** Hook de carga con suspense para usar en loaders / componentes. */
export function useLeadsQuery() {
  const fn = useServerFn(fetchLeads);
  return useSuspenseQuery({
    queryKey: GHL_QUERY_KEYS.leads,
    queryFn: fn,
    staleTime: STALE_TIME,
    refetchOnWindowFocus: false,
  });
}

export function useCustomersQuery() {
  const fn = useServerFn(fetchCustomers);
  return useSuspenseQuery({
    queryKey: GHL_QUERY_KEYS.customers,
    queryFn: fn,
    staleTime: STALE_TIME,
    refetchOnWindowFocus: false,
  });
}

export function useOrdersQuery() {
  const fn = useServerFn(fetchOrders);
  return useSuspenseQuery({
    queryKey: GHL_QUERY_KEYS.orders,
    queryFn: fn,
    staleTime: STALE_TIME,
    refetchOnWindowFocus: false,
  });
}

export function useAdvisorsQuery() {
  const fn = useServerFn(fetchAdvisors);
  return useSuspenseQuery({
    queryKey: GHL_QUERY_KEYS.advisors,
    queryFn: fn,
    staleTime: STALE_TIME,
    refetchOnWindowFocus: false,
  });
}

export function useDashboardQuery() {
  const fn = useServerFn(fetchDashboard);
  return useSuspenseQuery({
    queryKey: GHL_QUERY_KEYS.dashboard,
    queryFn: fn,
    staleTime: STALE_TIME,
    refetchOnWindowFocus: false,
  });
}

export function useAdvisorQuery(id: string) {
  const fn = useServerFn(fetchAdvisorById);
  return useQuery({
    queryKey: GHL_QUERY_KEYS.advisor(id),
    queryFn: () => fn({ data: { id } }),
    enabled: !!id,
    staleTime: STALE_TIME,
    refetchOnWindowFocus: false,
  });
}

/**
 * Estado de las fuentes de datos (cuáles fallaron).
 * Usa useQuery (no suspense) para no bloquear el render de la página.
 */
export function useSourceStatusQuery() {
  const fn = useServerFn(fetchSourceStatus);
  return useQuery({
    queryKey: GHL_QUERY_KEYS.sourceStatus,
    queryFn: fn,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });
}

export function useUpdateOrderAmountMutation() {
  const fn = useServerFn(saveOrderAmount);
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (variables: { orderId: string; amount: number }) =>
      fn({ data: variables }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: GHL_QUERY_KEYS.orders });
      queryClient.invalidateQueries({ queryKey: GHL_QUERY_KEYS.dashboard });
      queryClient.invalidateQueries({ queryKey: GHL_QUERY_KEYS.customers });
    },
  });
}

export function useUpdateOrderDetailsMutation() {
  const fn = useServerFn(saveOrderDetails);
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (variables: {
      orderId: string;
      amount?: number;
      deposit?: number;
      course?: string;
      advisor?: string;
      advisorId?: string;
      tasks?: any[];
      appointments?: any[];
    }) => fn({ data: variables }),
    onSuccess: (_data, variables) => {
      queryClient.invalidateQueries({ queryKey: GHL_QUERY_KEYS.orders });
      queryClient.invalidateQueries({ queryKey: GHL_QUERY_KEYS.dashboard });
      queryClient.invalidateQueries({ queryKey: GHL_QUERY_KEYS.customers });
      queryClient.invalidateQueries({ queryKey: GHL_QUERY_KEYS.advisors });
      queryClient.invalidateQueries({ queryKey: GHL_QUERY_KEYS.leads });
      queryClient.invalidateQueries({ queryKey: GHL_QUERY_KEYS.orderActivity(variables.orderId) });
    },
  });
}

export function useSendOrderReminderMutation() {
  const fn = useServerFn(sendOrderReminder);
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (variables: {
      orderId: string;
      contactId?: string;
      phone?: string;
      message: string;
    }) => fn({ data: variables }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: GHL_QUERY_KEYS.orders });
    },
  });
}

export function useOrderActivityQuery(orderId?: string, contactId?: string) {
  const fn = useServerFn(fetchOrderActivity);
  return useQuery({
    queryKey: GHL_QUERY_KEYS.orderActivity(orderId || ""),
    queryFn: () => fn({ data: { orderId: orderId!, contactId } }),
    enabled: !!orderId,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
}

export function useUpsertOrderTaskMutation() {
  const fn = useServerFn(saveOrderTask);
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (variables: {
      orderId: string;
      contactId?: string;
      assignedTo?: string;
      task: { id: string; ghlId?: string; title: string; dueDate?: string; completed?: boolean };
    }) => fn({ data: variables }),
    onSuccess: (_data, variables) => {
      queryClient.invalidateQueries({ queryKey: GHL_QUERY_KEYS.orderActivity(variables.orderId) });
      queryClient.invalidateQueries({ queryKey: GHL_QUERY_KEYS.orders });
    },
  });
}

export function useDeleteOrderTaskMutation() {
  const fn = useServerFn(deleteOrderTask);
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (variables: {
      orderId: string;
      contactId?: string;
      taskId: string;
      ghlId?: string;
    }) => fn({ data: variables }),
    onSuccess: (_data, variables) => {
      queryClient.invalidateQueries({ queryKey: GHL_QUERY_KEYS.orderActivity(variables.orderId) });
      queryClient.invalidateQueries({ queryKey: GHL_QUERY_KEYS.orders });
    },
  });
}

export function useCreateOrderAppointmentMutation() {
  const fn = useServerFn(saveOrderAppointment);
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (variables: {
      orderId: string;
      contactId?: string;
      calendarId?: string;
      assignedUserId?: string;
      appointment: {
        id: string;
        ghlId?: string;
        calendarId?: string;
        title: string;
        date: string;
        time?: string;
        notes?: string;
        status?: string;
      };
    }) => fn({ data: variables }),
    onSuccess: (_data, variables) => {
      queryClient.invalidateQueries({ queryKey: GHL_QUERY_KEYS.orderActivity(variables.orderId) });
      queryClient.invalidateQueries({ queryKey: GHL_QUERY_KEYS.orders });
    },
  });
}

export function useDeleteOrderAppointmentMutation() {
  const fn = useServerFn(deleteOrderAppointment);
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (variables: {
      orderId: string;
      appointmentId: string;
      ghlId?: string;
    }) => fn({ data: variables }),
    onSuccess: (_data, variables) => {
      queryClient.invalidateQueries({ queryKey: GHL_QUERY_KEYS.orderActivity(variables.orderId) });
      queryClient.invalidateQueries({ queryKey: GHL_QUERY_KEYS.orders });
    },
  });
}
