import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";
import {
  ChevronLeft,
  ChevronRight,
  Search,
  Download,
  Loader2,
  RefreshCw,
  BookOpen,
  Pencil,
  Check,
  X,
  DollarSign,
  Calendar,
  CheckSquare,
  Plus,
  Trash2,
  Clock,
  Sparkles,
  UserCheck,
  MessageSquare,
  Send,
  Phone,
  AlertCircle,
} from "lucide-react";

import { Button } from "@/components/ui/button";
import { PageHeader, StatusBadge } from "@/components/dashboard";
import { DataSourceBanner } from "@/components/data-source-banner";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import type { Order, OrderStatus, OrderTask, OrderAppointment } from "@/lib/dashboard-data";
import {
  useOrdersQuery,
  useAdvisorsQuery,
  useOrderActivityQuery,
  useUpdateOrderDetailsMutation,
  useUpsertOrderTaskMutation,
  useDeleteOrderTaskMutation,
  useCreateOrderAppointmentMutation,
  useDeleteOrderAppointmentMutation,
  useSendOrderReminderMutation,
} from "@/lib/ghl-hooks";
import { useDateRange, inRange } from "@/lib/date-range";
import { cn } from "@/lib/utils";
import { toast } from "sonner";

export const Route = createFileRoute("/orders")({
  head: () => ({
    meta: [
      { title: "Pedidos — Skipper View" },
      { name: "description", content: "Explora, filtra y gestiona los pedidos de clientes." },
      { property: "og:title", content: "Pedidos — Skipper View" },
      {
        property: "og:description",
        content: "Explora, filtra y gestiona los pedidos de clientes.",
      },
    ],
  }),
  component: OrdersPage,
});

const statusFilters: (OrderStatus | "Todos")[] = [
  "Todos",
  "Pagado",
  "Pendiente",
  "Reembolsado",
  "Fallido",
];
const PAGE_SIZE = 10;

/**
 * Detecta y descarta si un valor corresponde al nombre de un estudiante/cliente
 * en lugar de ser un curso real.
 */
function isStudentName(val?: string, customerNamesSet?: Set<string>): boolean {
  if (!val) return true;
  const v = val.trim().toLowerCase();
  if (!v || v === "—" || v === "-" || v === "general" || v === "undefined" || v === "sin curso asignado") {
    return true;
  }

  // Si coincide con algún nombre de cliente
  if (customerNamesSet) {
    if (customerNamesSet.has(v)) return true;
    for (const name of customerNamesSet) {
      if (name.length > 4 && (v.includes(name) || name.includes(v))) return true;
      // Si 2 o más palabras del nombre coinciden
      const nParts = name.split(/\s+/).filter((p) => p.length > 2);
      const vParts = v.split(/\s+/).filter((p) => p.length > 2);
      const common = nParts.filter((p) => vParts.includes(p));
      if (common.length >= 2) return true;
    }
  }

  // Si tiene términos o códigos típicos de cursos, es un curso legítimo
  const isCourseWord =
    /curso|programa|taller|diplomado|marketing|mrk|excel|contab|cconta|ofimat|capcut|ia\b|artificial|chatgpt|canva|finanz|rmq|presencial|virtual/i.test(
      v,
    );
  if (isCourseWord) return false;

  // Si no contiene palabras de cursos y parece nombre propio de persona (solo letras/espacios y 2+ palabras)
  if (/^[a-záéíóúñ\s]+$/i.test(v) && v.split(/\s+/).length >= 2) {
    return true;
  }

  return false;
}

async function exportOrdersToExcel(
  orders: Awaited<ReturnType<typeof useOrdersQuery>>["data"],
  dateLabel: string,
  courseFilter: string,
  customerNamesSet: Set<string>,
) {
  if (!orders || orders.length === 0) {
    toast.error("No hay pedidos para exportar.");
    return;
  }
  try {
    const XLSX = await import("xlsx");
    const wb = XLSX.utils.book_new();

    const headers = [
      "ID Pedido",
      "Cliente",
      "Email",
      "Teléfono",
      "Curso / Programa",
      "Asesor",
      "Fecha",
      "Total ($)",
      "Abono ($)",
      "Saldo ($)",
      "Estado",
    ];

    const rows = orders.map((o) => {
      const rawCourse = ((o as any).course as string | undefined)?.trim();
      const course = rawCourse && !isStudentName(rawCourse, customerNamesSet) ? rawCourse : "—";
      const deposit = o.deposit ?? o.amount;
      const saldo = o.saldo ?? Math.max(0, o.amount - deposit);
      return [
        o.id,
        o.customer,
        o.email || "—",
        (o as any).phone || "—",
        course,
        o.advisor || "Sin asignar",
        o.date,
        o.amount,
        deposit,
        saldo,
        o.status,
      ];
    });

    const title = courseFilter !== "Todos" ? `Pedidos - ${courseFilter}` : "Todos los Pedidos";
    const wsData = [
      [`REPORTE DE PEDIDOS — ${title.toUpperCase()}`],
      [`Período: ${dateLabel}`],
      [`Total registros: ${rows.length}`],
      [],
      headers,
      ...rows,
    ];

    const ws = XLSX.utils.aoa_to_sheet(wsData);
    ws["!cols"] = headers.map((h, i) => {
      let max = h.length;
      for (const r of rows) {
        const v = String(r[i] ?? "");
        if (v.length > max) max = v.length;
      }
      return { wch: Math.min(Math.max(max + 3, 12), 50) };
    });

    XLSX.utils.book_append_sheet(wb, ws, "Pedidos");

    const cleanDate = dateLabel
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, "_")
      .replace(/__+/g, "_");
    XLSX.writeFile(wb, `SkipperView_Pedidos_${cleanDate}.xlsx`, { compression: true });
    toast.success("Archivo Excel descargado correctamente.");
  } catch (err) {
    console.error(err);
    toast.error("No se pudo generar el archivo Excel.");
  }
}

function OrdersPage() {
  const { range } = useDateRange();
  const { data: orders, isPending } = useOrdersQuery();
  const { data: advisors } = useAdvisorsQuery();
  const updateDetailsMutation = useUpdateOrderDetailsMutation();
  const upsertTaskMutation = useUpsertOrderTaskMutation();
  const deleteTaskMutation = useDeleteOrderTaskMutation();
  const createAppointmentMutation = useCreateOrderAppointmentMutation();
  const deleteAppointmentMutation = useDeleteOrderAppointmentMutation();
  const sendReminderMutation = useSendOrderReminderMutation();
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<(typeof statusFilters)[number]>("Todos");
  const [courseFilter, setCourseFilter] = useState("Todos");
  const [advisorFilter, setAdvisorFilter] = useState("Todos");
  const [page, setPage] = useState(1);
  const [exporting, setExporting] = useState(false);

  const [editingOrder, setEditingOrder] = useState<Order | null>(null);
  const [totalAmountInput, setTotalAmountInput] = useState<string>("");
  const [depositInput, setDepositInput] = useState<string>("");
  const [selectedCourse, setSelectedCourse] = useState<string>("");
  const [selectedAdvisorId, setSelectedAdvisorId] = useState<string>("");
  const [selectedAdvisorName, setSelectedAdvisorName] = useState<string>("");
  const [tasksList, setTasksList] = useState<OrderTask[]>([]);
  const [appointmentsList, setAppointmentsList] = useState<OrderAppointment[]>([]);

  // Campos para agregar nueva tarea
  const [newTaskTitle, setNewTaskTitle] = useState("");
  const [newTaskDueDate, setNewTaskDueDate] = useState("");

  // Campos para agregar nueva cita
  const [newAppTitle, setNewAppTitle] = useState("");
  const [newAppDate, setNewAppDate] = useState("");
  const [newAppTime, setNewAppTime] = useState("");
  const [newAppNotes, setNewAppNotes] = useState("");
  const [newAppCalendarId, setNewAppCalendarId] = useState("");

  const [activeTab, setActiveTab] = useState<"valores" | "tareas" | "citas">("valores");
  const [isSavingDetails, setIsSavingDetails] = useState(false);
  const [isSyncingActivity, setIsSyncingActivity] = useState(false);

  const activityQuery = useOrderActivityQuery(editingOrder?.id, editingOrder?.contactId);
  const calendars = activityQuery.data?.calendars ?? [];

  useEffect(() => {
    if (!editingOrder || !activityQuery.data) return;
    setTasksList(activityQuery.data.tasks);
    setAppointmentsList(activityQuery.data.appointments);
    if (!newAppCalendarId && activityQuery.data.calendars.length > 0) {
      setNewAppCalendarId(activityQuery.data.calendars[0].id);
    }
  }, [editingOrder?.id, activityQuery.data]);

  // Estado para modal de recordatorio SMS de saldo pendiente
  const [reminderOrder, setReminderOrder] = useState<Order | null>(null);
  const [reminderMessage, setReminderMessage] = useState<string>("");
  const [isSendingReminder, setIsSendingReminder] = useState(false);

  function openReminderModal(order: Order, saldo: number) {
    setReminderOrder(order);
    const firstName = order.customer.trim().split(/\s+/)[0] || order.customer;
    const coursePart = order.course ? ` de tu curso ${order.course}` : "";
    setReminderMessage(
      `Hola ${firstName}, te saludamos de Skipper. Te recordamos que tienes un saldo restante por cancelar de $${saldo.toFixed(2)}${coursePart}. Por favor contáctanos para completar tu pago. ¡Gracias!`,
    );
  }

  function closeReminderModal() {
    setReminderOrder(null);
    setReminderMessage("");
    setIsSendingReminder(false);
  }

  async function handleSendReminder(e?: React.FormEvent) {
    if (e) e.preventDefault();
    if (!reminderOrder) return;
    if (!reminderMessage.trim()) {
      toast.error("Por favor escribe el mensaje del recordatorio.");
      return;
    }

    setIsSendingReminder(true);
    try {
      const targetId = reminderOrder.rawId || reminderOrder.id;
      const res = await sendReminderMutation.mutateAsync({
        orderId: targetId,
        contactId: reminderOrder.contactId,
        phone: reminderOrder.phone,
        message: reminderMessage.trim(),
      });

      if (!res.ok) {
        toast.error(res.error || "No se pudo enviar el SMS de recordatorio.");
        return;
      }

      toast.success(
        res.sentVia === "ghl"
          ? `SMS de recordatorio enviado a ${reminderOrder.customer} (${reminderOrder.phone}).`
          : `Recordatorio SMS registrado para ${reminderOrder.customer}.`,
      );
      closeReminderModal();
    } catch (err: any) {
      console.error(err);
      toast.error(err?.message || "No se pudo enviar el SMS de recordatorio.");
    } finally {
      setIsSendingReminder(false);
    }
  }

  // Cálculo dinámico automático del saldo: Total - Abono
  const parsedTotal = parseFloat(totalAmountInput.replace(",", ".")) || 0;
  const parsedDeposit = parseFloat(depositInput.replace(",", ".")) || 0;
  const calculatedSaldo = Math.max(0, parsedTotal - parsedDeposit);

  function openEditModal(order: Order) {
    setEditingOrder(order);
    const orderTotal = order.amount ?? 0;
    const orderDeposit = order.deposit !== undefined ? order.deposit : orderTotal;
    setTotalAmountInput(orderTotal.toString());
    setDepositInput(orderDeposit.toString());
    setSelectedCourse(order.course || "");
    setSelectedAdvisorName(order.advisor || "");
    setSelectedAdvisorId(order.advisorId || "");
    setTasksList(order.tasks ? [...order.tasks] : []);
    setAppointmentsList(order.appointments ? [...order.appointments] : []);
    setActiveTab("valores");
    setNewTaskTitle("");
    setNewTaskDueDate("");
    setNewAppTitle("");
    setNewAppDate("");
    setNewAppTime("");
    setNewAppNotes("");
    setNewAppCalendarId("");
    setIsSyncingActivity(false);
  }

  function closeEditModal() {
    setEditingOrder(null);
    setTotalAmountInput("");
    setDepositInput("");
    setSelectedCourse("");
    setSelectedAdvisorName("");
    setSelectedAdvisorId("");
    setTasksList([]);
    setAppointmentsList([]);
    setNewAppCalendarId("");
    setIsSavingDetails(false);
    setIsSyncingActivity(false);
  }

  async function handleAddTask() {
    if (!editingOrder) return;
    if (!newTaskTitle.trim()) {
      toast.error("Ingresa una descripción para la tarea.");
      return;
    }
    const draftTask: OrderTask = {
      id: `task-${Date.now()}`,
      title: newTaskTitle.trim(),
      dueDate: newTaskDueDate || undefined,
      completed: false,
    };
    setIsSyncingActivity(true);
    try {
      const res = await upsertTaskMutation.mutateAsync({
        orderId: editingOrder.id,
        contactId: editingOrder.contactId,
        assignedTo: selectedAdvisorId || editingOrder.advisorId || undefined,
        task: draftTask,
      });
      const savedTask = res.task ?? draftTask;
      setTasksList((prev) => [...prev, savedTask]);
      setNewTaskTitle("");
      setNewTaskDueDate("");
      if (res.ghlSynced) {
        toast.success("Tarea guardada y sincronizada en GoHighLevel.");
      } else {
        toast.warning(res.error ? `Guardada localmente (GHL: ${res.error})` : "Tarea guardada localmente.");
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "No se pudo guardar la tarea.");
    } finally {
      setIsSyncingActivity(false);
    }
  }

  async function handleRemoveTask(id: string) {
    if (!editingOrder) return;
    const target = tasksList.find((t) => t.id === id);
    const prevList = tasksList;
    setTasksList((prev) => prev.filter((t) => t.id !== id));
    setIsSyncingActivity(true);
    try {
      const res = await deleteTaskMutation.mutateAsync({
        orderId: editingOrder.id,
        contactId: editingOrder.contactId,
        taskId: id,
        ghlId: target?.ghlId,
      });
      if (res.ghlSynced) {
        toast.success("Tarea eliminada en GoHighLevel.");
      } else if (res.error) {
        toast.warning(`Eliminada localmente (GHL: ${res.error})`);
      } else {
        toast.info("Tarea eliminada.");
      }
    } catch (err) {
      setTasksList(prevList);
      toast.error(err instanceof Error ? err.message : "No se pudo eliminar la tarea.");
    } finally {
      setIsSyncingActivity(false);
    }
  }

  async function handleToggleTask(id: string) {
    if (!editingOrder) return;
    const target = tasksList.find((t) => t.id === id);
    if (!target) return;
    const updatedTask: OrderTask = { ...target, completed: !target.completed };
    const prevList = tasksList;
    setTasksList((prev) => prev.map((t) => (t.id === id ? updatedTask : t)));
    setIsSyncingActivity(true);
    try {
      const res = await upsertTaskMutation.mutateAsync({
        orderId: editingOrder.id,
        contactId: editingOrder.contactId,
        assignedTo: selectedAdvisorId || editingOrder.advisorId || undefined,
        task: updatedTask,
      });
      if (res.task) {
        setTasksList((prev) => prev.map((t) => (t.id === id ? res.task : t)));
      }
      if (res.ghlSynced) {
        toast.success(updatedTask.completed ? "Tarea completada en GoHighLevel." : "Tarea reabierta en GoHighLevel.");
      } else if (res.error) {
        toast.warning(`Actualizada localmente (GHL: ${res.error})`);
      }
    } catch (err) {
      setTasksList(prevList);
      toast.error(err instanceof Error ? err.message : "No se pudo actualizar la tarea.");
    } finally {
      setIsSyncingActivity(false);
    }
  }

  async function handleAddAppointment() {
    if (!editingOrder) return;
    if (!newAppTitle.trim() || !newAppDate) {
      toast.error("Por favor completa el título y la fecha de la cita.");
      return;
    }
    const chosenCalendarId = newAppCalendarId || calendars[0]?.id || undefined;
    const draftApp: OrderAppointment = {
      id: `app-${Date.now()}`,
      title: newAppTitle.trim(),
      date: newAppDate,
      time: newAppTime || undefined,
      notes: newAppNotes.trim() || undefined,
      calendarId: chosenCalendarId,
    };
    setIsSyncingActivity(true);
    try {
      const res = await createAppointmentMutation.mutateAsync({
        orderId: editingOrder.id,
        contactId: editingOrder.contactId,
        calendarId: chosenCalendarId,
        assignedUserId: selectedAdvisorId || editingOrder.advisorId || undefined,
        appointment: draftApp,
      });
      const savedApp = res.appointment ?? draftApp;
      setAppointmentsList((prev) => [...prev, savedApp]);
      setNewAppTitle("");
      setNewAppDate("");
      setNewAppTime("");
      setNewAppNotes("");
      if (res.ghlSynced) {
        toast.success("Cita creada y sincronizada en GoHighLevel.");
      } else {
        toast.warning(res.error ? `Cita guardada localmente (GHL: ${res.error})` : "Cita guardada localmente.");
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "No se pudo crear la cita.");
    } finally {
      setIsSyncingActivity(false);
    }
  }

  async function handleRemoveAppointment(id: string) {
    if (!editingOrder) return;
    const target = appointmentsList.find((a) => a.id === id);
    const prevList = appointmentsList;
    setAppointmentsList((prev) => prev.filter((a) => a.id !== id));
    setIsSyncingActivity(true);
    try {
      const res = await deleteAppointmentMutation.mutateAsync({
        orderId: editingOrder.id,
        appointmentId: id,
        ghlId: target?.ghlId,
      });
      if (res.ghlSynced) {
        toast.success("Cita eliminada en GoHighLevel.");
      } else if (res.error) {
        toast.warning(`Eliminada localmente (GHL: ${res.error})`);
      } else {
        toast.info("Cita eliminada.");
      }
    } catch (err) {
      setAppointmentsList(prevList);
      toast.error(err instanceof Error ? err.message : "No se pudo eliminar la cita.");
    } finally {
      setIsSyncingActivity(false);
    }
  }

  async function handleSaveOrder(e?: React.FormEvent) {
    if (e) e.preventDefault();
    if (!editingOrder) return;

    if (isNaN(parsedTotal) || parsedTotal < 0) {
      toast.error("Por favor ingresa un importe total válido.");
      return;
    }
    if (isNaN(parsedDeposit) || parsedDeposit < 0) {
      toast.error("Por favor ingresa un abono válido.");
      return;
    }

    setIsSavingDetails(true);
    try {
      const targetId = editingOrder.rawId || editingOrder.id;
      await updateDetailsMutation.mutateAsync({
        orderId: targetId,
        amount: parsedTotal,
        deposit: parsedDeposit,
        course: selectedCourse.trim() || undefined,
        advisor: selectedAdvisorName.trim() || undefined,
        advisorId: selectedAdvisorId || undefined,
        tasks: tasksList,
        appointments: appointmentsList,
      });
      toast.success(`Datos actualizados correctamente para ${editingOrder.customer}.`);
      closeEditModal();
    } catch (err: any) {
      console.error(err);
      toast.error(err?.message || "No se pudieron actualizar los datos del pedido.");
    } finally {
      setIsSavingDetails(false);
    }
  }

  // Conjunto de todos los nombres de clientes para descartarlos de los cursos
  const customerNamesSet = useMemo(() => {
    const set = new Set<string>();
    for (const o of orders ?? []) {
      if (o.customer?.trim()) {
        set.add(o.customer.toLowerCase().trim());
      }
    }
    return set;
  }, [orders]);

  // Extraer lista única de cursos REALES (excluyendo cualquier nombre de alumno)
  const availableCourses = useMemo(() => {
    const set = new Set<string>();
    for (const o of orders ?? []) {
      const c = ((o as any).course as string | undefined)?.trim();
      if (c && !isStudentName(c, customerNamesSet)) {
        set.add(c);
      }
    }
    return Array.from(set).sort();
  }, [orders, customerNamesSet]);

  // Lista de asesores únicos para filtro
  const availableAdvisorNames = useMemo(() => {
    const set = new Set<string>();
    for (const a of advisors ?? []) {
      if (a.name?.trim()) set.add(a.name.trim());
    }
    for (const o of orders ?? []) {
      if (o.advisor?.trim() && o.advisor !== "Sin asignar") {
        set.add(o.advisor.trim());
      }
    }
    return Array.from(set).sort();
  }, [advisors, orders]);

  const filtered = useMemo(() => {
    return (orders ?? [])
      .filter((o) => inRange(o.date, range.start, range.end))
      .filter((o) => {
        const matchesQuery =
          o.customer.toLowerCase().includes(query.toLowerCase()) ||
          o.id.toLowerCase().includes(query.toLowerCase()) ||
          o.email.toLowerCase().includes(query.toLowerCase()) ||
          (o.advisor && o.advisor.toLowerCase().includes(query.toLowerCase()));
        const orderSaldo =
          o.saldo !== undefined ? o.saldo : Math.max(0, o.amount - (o.deposit !== undefined ? o.deposit : o.amount));

        const matchesStatus =
          statusFilter === "Todos"
            ? true
            : statusFilter === "Pendiente"
              ? orderSaldo > 0
              : statusFilter === "Pagado"
                ? orderSaldo === 0 && o.status !== "Reembolsado" && o.status !== "Fallido" && (o.amount > 0 || (o.deposit ?? 0) > 0 || o.status === "Pagado")
                : o.status === statusFilter;

        const rawCourse = ((o as any).course as string | undefined)?.trim();
        const effectiveCourse = rawCourse && !isStudentName(rawCourse, customerNamesSet) ? rawCourse : "";

        const matchesCourse =
          courseFilter === "Todos" ||
          effectiveCourse === courseFilter;

        const matchesAdvisor =
          advisorFilter === "Todos" ||
          (o.advisor || "Sin asignar") === advisorFilter;

        return matchesQuery && matchesStatus && matchesCourse && matchesAdvisor;
      });
  }, [orders, query, statusFilter, courseFilter, advisorFilter, range.start, range.end, customerNamesSet]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const current = Math.min(page, totalPages);
  const pageItems = filtered.slice((current - 1) * PAGE_SIZE, current * PAGE_SIZE);

  const filteredTotals = useMemo(() => {
    let totalProyectado = 0;
    let totalRecaudado = 0;
    let totalSaldo = 0;
    for (const o of filtered) {
      const dep = o.deposit ?? o.amount;
      const sal = o.saldo ?? Math.max(0, o.amount - dep);
      totalRecaudado += dep;
      totalSaldo += sal;
      totalProyectado += Math.max(o.amount, dep + sal);
    }
    return { totalProyectado, totalRecaudado, totalSaldo };
  }, [filtered]);

  async function handleExport() {
    setExporting(true);
    try {
      await exportOrdersToExcel(filtered, range.label, courseFilter, customerNamesSet);
    } finally {
      setExporting(false);
    }
  }

  return (
    <div>
      <DataSourceBanner sources={["opportunities", "pipelines"]} />
      <PageHeader
        title="Pedidos"
        subtitle={`${filtered.length} pedidos · ${range.label.toLowerCase()}`}
        action={
          <Button size="sm" onClick={handleExport} disabled={exporting || isPending}>
            {exporting ? (
              <Loader2 className="size-4 animate-spin" />
            ) : (
              <Download className="size-4" />
            )}
            {exporting ? "Exportando..." : "Exportar Excel"}
          </Button>
        }
      />

      <div className="rounded-xl border border-border bg-card">
        {/* Barra de filtros */}
        <div className="flex flex-wrap items-center gap-3 border-b border-border p-4">
          {/* Búsqueda */}
          <div className="relative min-w-[200px] flex-1">
            <Search className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
            <input
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setPage(1);
              }}
              placeholder="Buscar pedidos, clientes, email..."
              className="h-9 w-full rounded-lg border border-input bg-muted/40 pl-9 pr-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring"
            />
          </div>

          {/* Filtro de estado */}
          <div className="flex items-center gap-1 rounded-lg border border-border bg-muted/40 p-1">
            {statusFilters.map((f) => (
              <button
                key={f}
                onClick={() => {
                  setStatusFilter(f);
                  setPage(1);
                }}
                className={cn(
                  "rounded-md px-3 py-1.5 text-xs font-medium transition-colors",
                  statusFilter === f
                    ? "bg-primary text-primary-foreground"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {f}
              </button>
            ))}
          </div>

          {/* Filtro de curso (solo cursos reales, sin nombres de estudiantes) */}
          {availableCourses.length > 0 && (
            <div className="flex items-center gap-2">
              <BookOpen className="size-4 text-muted-foreground shrink-0" />
              <select
                value={courseFilter}
                onChange={(e) => {
                  setCourseFilter(e.target.value);
                  setPage(1);
                }}
                className="h-9 rounded-lg border border-input bg-muted/40 px-3 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
              >
                <option value="Todos">Todos los cursos ({availableCourses.length})</option>
                {availableCourses.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </div>
          )}

          {/* Filtro de asesor */}
          {availableAdvisorNames.length > 0 && (
            <div className="flex items-center gap-2">
              <UserCheck className="size-4 text-muted-foreground shrink-0" />
              <select
                value={advisorFilter}
                onChange={(e) => {
                  setAdvisorFilter(e.target.value);
                  setPage(1);
                }}
                className="h-9 rounded-lg border border-input bg-muted/40 px-3 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
              >
                <option value="Todos">Todos los asesores ({availableAdvisorNames.length})</option>
                {availableAdvisorNames.map((a) => (
                  <option key={a} value={a}>
                    {a}
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>

        {/* Resumen financiero sincronizado de los pedidos filtrados */}
        <div className="flex flex-wrap items-center gap-4 border-b border-border bg-muted/20 px-4 py-2.5 text-xs">
          <div className="flex items-center gap-1.5">
            <span className="text-muted-foreground">Recaudado (Abono):</span>
            <span className="font-bold text-emerald-600 dark:text-emerald-400">
              ${filteredTotals.totalRecaudado.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
            </span>
          </div>
          <div className="h-3 w-px bg-border" />
          <div className="flex items-center gap-1.5">
            <span className="text-muted-foreground">Saldo por cobrar:</span>
            <span className="font-bold text-amber-600 dark:text-amber-400">
              ${filteredTotals.totalSaldo.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
            </span>
          </div>
          <div className="h-3 w-px bg-border" />
          <div className="flex items-center gap-1.5">
            <span className="text-muted-foreground">Total proyectado:</span>
            <span className="font-bold text-foreground">
              ${filteredTotals.totalProyectado.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
            </span>
          </div>
        </div>

        {/* Tabla */}
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-border text-left text-xs text-muted-foreground">
                <th className="px-4 py-3 font-medium">Pedido</th>
                <th className="px-4 py-3 font-medium">Cliente</th>
                <th className="px-4 py-3 font-medium">Curso / Programa</th>
                <th className="px-4 py-3 font-medium">Asesor</th>
                <th className="px-4 py-3 font-medium">Fecha</th>
                <th className="px-4 py-3 font-medium">Total</th>
                <th className="px-4 py-3 font-medium">Abono</th>
                <th className="px-4 py-3 font-medium">Saldo</th>
                <th className="px-4 py-3 font-medium">Estado</th>
                <th className="px-4 py-3 font-medium text-center">Acciones</th>
              </tr>
            </thead>
            <tbody>
              {isPending ? (
                <tr>
                  <td
                    colSpan={10}
                    className="px-4 py-16 text-center text-sm text-muted-foreground"
                  >
                    <div className="flex items-center justify-center gap-2">
                      <Loader2 className="size-4 animate-spin" />
                      Cargando pedidos de tu subcuenta...
                    </div>
                  </td>
                </tr>
              ) : (
                <>
                  {pageItems.map((o) => {
                    const rawCourse = ((o as any).course as string | undefined)?.trim();
                    const validCourse = rawCourse && !isStudentName(rawCourse, customerNamesSet) ? rawCourse : null;
                    const orderDeposit = o.deposit !== undefined ? o.deposit : o.amount;
                    const orderSaldo = o.saldo !== undefined ? o.saldo : Math.max(0, o.amount - orderDeposit);
                    const taskCount = o.tasks?.length ?? 0;
                    const appointmentCount = o.appointments?.length ?? 0;

                    return (
                      <tr
                        key={o.id}
                        className="border-b border-border/60 transition-colors hover:bg-muted/30"
                      >
                        <td className="px-4 py-3 font-mono text-xs font-medium text-foreground">
                          {o.id}
                        </td>
                        <td className="px-4 py-3">
                          <p className="font-medium text-foreground">{o.customer}</p>
                          <p className="text-xs text-muted-foreground">{o.email || "—"}</p>
                        </td>
                        <td className="px-4 py-3 text-muted-foreground">
                          {validCourse || <span className="italic opacity-50">—</span>}
                        </td>
                        <td className="px-4 py-3 text-muted-foreground">
                          <span className="inline-flex items-center gap-1 rounded bg-muted/60 px-2 py-0.5 text-xs text-foreground font-medium">
                            {o.advisor || "Sin asignar"}
                          </span>
                        </td>
                        <td className="px-4 py-3 text-muted-foreground">{o.date}</td>
                        <td className="px-4 py-3 font-semibold text-foreground">
                          ${o.amount.toFixed(2)}
                        </td>
                        <td className="px-4 py-3 font-medium text-emerald-600 dark:text-emerald-400">
                          ${orderDeposit.toFixed(2)}
                        </td>
                        <td className="px-4 py-3">
                          <span
                            className={cn(
                              "font-medium",
                              orderSaldo > 0
                                ? "text-amber-600 dark:text-amber-400"
                                : "text-muted-foreground",
                            )}
                          >
                            ${orderSaldo.toFixed(2)}
                          </span>
                        </td>
                        <td className="px-4 py-3">
                          <StatusBadge status={o.status} />
                        </td>
                        <td className="px-4 py-3 text-center">
                          <div className="flex items-center justify-center gap-1.5">
                            <Button
                              variant="outline"
                              size="sm"
                              className="h-7 px-2.5 text-xs gap-1.5 font-medium hover:border-primary/50 hover:bg-primary/10 hover:text-primary transition-all cursor-pointer relative"
                              onClick={() => openEditModal(o)}
                              title="Editar valores, curso, asesor, citas y tareas de este pedido"
                            >
                              <Pencil className="size-3 text-primary" />
                              <span>Editar</span>
                              {(taskCount > 0 || appointmentCount > 0) && (
                                <span className="ml-1 inline-flex items-center justify-center rounded-full bg-primary/20 text-primary text-[10px] px-1.5 font-bold">
                                  {taskCount + appointmentCount}
                                </span>
                              )}
                            </Button>

                            {orderSaldo > 0 && (
                              <Button
                                variant="outline"
                                size="sm"
                                className="h-7 px-2.5 text-xs gap-1.5 font-medium border-amber-500/40 text-amber-600 dark:text-amber-400 hover:border-amber-500 hover:bg-amber-500/10 transition-all cursor-pointer"
                                onClick={() => openReminderModal(o, orderSaldo)}
                                title="Enviar SMS de recordatorio de saldo restante"
                              >
                                <MessageSquare className="size-3" />
                                <span>Recordatorio</span>
                                {(o.remindersCount ?? 0) > 0 && (
                                  <span className="ml-0.5 inline-flex items-center justify-center rounded-full bg-amber-500/20 px-1.5 text-[10px] font-bold">
                                    {o.remindersCount}
                                  </span>
                                )}
                              </Button>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                  {pageItems.length === 0 && (
                    <tr>
                      <td
                        colSpan={10}
                        className="px-4 py-12 text-center text-sm text-muted-foreground"
                      >
                        Ningún pedido coincide con tu búsqueda en este rango de fechas.
                      </td>
                    </tr>
                  )}
                </>
              )}
            </tbody>
          </table>
        </div>

        {/* Paginación */}
        <div className="flex items-center justify-between border-t border-border p-4 text-xs text-muted-foreground">
          <span>
            Página {current} de {totalPages} · {filtered.length} resultados
          </span>
          <div className="flex gap-1">
            <Button
              variant="outline"
              size="icon"
              className="size-8"
              disabled={current <= 1}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
            >
              <ChevronLeft className="size-4" />
            </Button>
            <Button
              variant="outline"
              size="icon"
              className="size-8"
              disabled={current >= totalPages}
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
            >
              <ChevronRight className="size-4" />
            </Button>
          </div>
        </div>
      </div>

      {/* Modal / Diálogo para Editar Detalles del Pedido */}
      <Dialog open={!!editingOrder} onOpenChange={(open) => !open && closeEditModal()}>
        <DialogContent className="sm:max-w-[620px] max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Pencil className="size-5 text-primary" />
              <span>Gestionar y Editar Pedido</span>
            </DialogTitle>
            <DialogDescription>
              Modifica los importes, curso, tareas de seguimiento y agenda de citas para este pedido.
            </DialogDescription>
          </DialogHeader>

          {editingOrder && (
            <form onSubmit={handleSaveOrder} className="space-y-4 py-1">
              {/* Resumen del lead/pedido */}
              <div className="rounded-lg border border-border/80 bg-muted/40 p-3 grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
                <div>
                  <span className="text-muted-foreground block text-[10px] uppercase font-semibold">Pedido</span>
                  <span className="font-mono font-medium text-foreground">{editingOrder.id}</span>
                </div>
                <div>
                  <span className="text-muted-foreground block text-[10px] uppercase font-semibold">Cliente</span>
                  <span className="font-semibold text-foreground truncate block">{editingOrder.customer}</span>
                </div>
                <div>
                  <span className="text-muted-foreground block text-[10px] uppercase font-semibold">Asesor actual</span>
                  <span className="text-foreground truncate block font-medium">{editingOrder.advisor || "Sin asignar"}</span>
                </div>
                <div>
                  <span className="text-muted-foreground block text-[10px] uppercase font-semibold">Fecha</span>
                  <span className="text-foreground">{editingOrder.date}</span>
                </div>
              </div>

              {/* Pestañas de navegación interna en el modal */}
              <div className="flex border-b border-border text-xs font-medium">
                <button
                  type="button"
                  onClick={() => setActiveTab("valores")}
                  className={cn(
                    "flex items-center gap-1.5 px-3 py-2 border-b-2 transition-colors",
                    activeTab === "valores"
                      ? "border-primary text-primary font-semibold"
                      : "border-transparent text-muted-foreground hover:text-foreground",
                  )}
                >
                  <DollarSign className="size-3.5" />
                  <span>Importes, Curso y Asesor</span>
                </button>
                <button
                  type="button"
                  onClick={() => setActiveTab("tareas")}
                  className={cn(
                    "flex items-center gap-1.5 px-3 py-2 border-b-2 transition-colors",
                    activeTab === "tareas"
                      ? "border-primary text-primary font-semibold"
                      : "border-transparent text-muted-foreground hover:text-foreground",
                  )}
                >
                  <CheckSquare className="size-3.5" />
                  <span>Tareas ({tasksList.length})</span>
                </button>
                <button
                  type="button"
                  onClick={() => setActiveTab("citas")}
                  className={cn(
                    "flex items-center gap-1.5 px-3 py-2 border-b-2 transition-colors",
                    activeTab === "citas"
                      ? "border-primary text-primary font-semibold"
                      : "border-transparent text-muted-foreground hover:text-foreground",
                  )}
                >
                  <Calendar className="size-3.5" />
                  <span>Citas ({appointmentsList.length})</span>
                </button>
              </div>

              {/* Tab 1: Importes, Curso y Asesor */}
              {activeTab === "valores" && (
                <div className="space-y-4 pt-1">
                  {/* Selector / Asignación de Asesor */}
                  <div className="space-y-1.5">
                    <label className="text-xs font-semibold text-foreground flex items-center gap-1.5">
                      <UserCheck className="size-3.5 text-primary" />
                      <span>Asesor Responsable</span>
                    </label>
                    <select
                      value={selectedAdvisorId || (selectedAdvisorName ? `name:${selectedAdvisorName}` : "")}
                      onChange={(e) => {
                        const val = e.target.value;
                        if (!val) {
                          setSelectedAdvisorId("");
                          setSelectedAdvisorName("");
                          return;
                        }
                        if (val.startsWith("name:")) {
                          const n = val.slice(5);
                          setSelectedAdvisorName(n);
                          setSelectedAdvisorId("");
                          return;
                        }
                        const adv = (advisors ?? []).find((a) => a.id === val);
                        if (adv) {
                          setSelectedAdvisorId(adv.id);
                          setSelectedAdvisorName(adv.name);
                        } else {
                          setSelectedAdvisorId(val);
                        }
                      }}
                      className="h-9 w-full rounded-lg border border-input bg-background px-3 text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
                    >
                      <option value="">Sin asignar / Seleccionar asesor...</option>
                      {(advisors ?? []).map((a) => (
                        <option key={a.id} value={a.id}>
                          {a.name} ({a.email || "Asesor"})
                        </option>
                      ))}
                    </select>
                    <input
                      type="text"
                      value={selectedAdvisorName}
                      onChange={(e) => {
                        setSelectedAdvisorName(e.target.value);
                        const match = (advisors ?? []).find(
                          (a) => a.name.toLowerCase().trim() === e.target.value.toLowerCase().trim(),
                        );
                        if (match) setSelectedAdvisorId(match.id);
                        else setSelectedAdvisorId("");
                      }}
                      placeholder="O escribe el nombre de un asesor personalizado"
                      className="h-8 w-full rounded-md border border-input/60 bg-muted/20 px-3 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring"
                    />
                  </div>

                  {/* Selector / Edición del Curso */}
                  <div className="space-y-1.5">
                    <label className="text-xs font-semibold text-foreground flex items-center gap-1.5">
                      <BookOpen className="size-3.5 text-primary" />
                      <span>Curso / Programa Asignado</span>
                    </label>
                    <div className="flex gap-2">
                      <select
                        value={selectedCourse}
                        onChange={(e) => setSelectedCourse(e.target.value)}
                        className="h-9 w-full rounded-lg border border-input bg-background px-3 text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
                      >
                        <option value="">Selecciona o escribe un curso...</option>
                        {availableCourses.map((c) => (
                          <option key={c} value={c}>
                            {c}
                          </option>
                        ))}
                      </select>
                    </div>
                    <input
                      type="text"
                      value={selectedCourse}
                      onChange={(e) => setSelectedCourse(e.target.value)}
                      placeholder="O escribe un nombre personalizado de curso / taller"
                      className="h-8 w-full rounded-md border border-input/60 bg-muted/20 px-3 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring"
                    />
                  </div>

                  {/* Los 3 Campos Financieros: Total, Abono y Saldo Automático */}
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 rounded-lg border border-border/80 bg-muted/20 p-3">
                    {/* Campo 1: Valor Total */}
                    <div className="space-y-1.5">
                      <label className="text-xs font-semibold text-foreground">
                        Valor Total ($ USD)
                      </label>
                      <div className="relative">
                        <span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-xs font-bold text-muted-foreground">
                          $
                        </span>
                        <input
                          type="number"
                          step="0.01"
                          min="0"
                          required
                          value={totalAmountInput}
                          onChange={(e) => setTotalAmountInput(e.target.value)}
                          placeholder="0.00"
                          className="h-9 w-full rounded-md border border-input bg-background pl-6 pr-2 text-xs font-semibold text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring"
                        />
                      </div>
                      <p className="text-[10px] text-muted-foreground">Precio pactado</p>
                    </div>

                    {/* Campo 2: Abono */}
                    <div className="space-y-1.5">
                      <label className="text-xs font-semibold text-foreground">
                        Abono ($ USD)
                      </label>
                      <div className="relative">
                        <span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-xs font-bold text-muted-foreground">
                          $
                        </span>
                        <input
                          type="number"
                          step="0.01"
                          min="0"
                          required
                          value={depositInput}
                          onChange={(e) => setDepositInput(e.target.value)}
                          placeholder="0.00"
                          className="h-9 w-full rounded-md border border-input bg-background pl-6 pr-2 text-xs font-semibold text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring"
                        />
                      </div>
                      <p className="text-[10px] text-muted-foreground">Monto ya pagado</p>
                    </div>

                    {/* Campo 3: Saldo (Automático) */}
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between">
                        <label className="text-xs font-semibold text-foreground">
                          Saldo Restante
                        </label>
                        <span className="text-[9px] uppercase font-bold text-primary bg-primary/10 px-1 rounded">
                          Automático
                        </span>
                      </div>
                      <div className="relative">
                        <span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-xs font-bold text-muted-foreground">
                          $
                        </span>
                        <input
                          type="text"
                          readOnly
                          value={calculatedSaldo.toFixed(2)}
                          className={cn(
                            "h-9 w-full rounded-md border border-input/60 bg-muted/50 pl-6 pr-2 text-xs font-bold select-none cursor-not-allowed",
                            calculatedSaldo > 0
                              ? "text-amber-600 dark:text-amber-400"
                              : "text-emerald-600 dark:text-emerald-400",
                          )}
                        />
                      </div>
                      <p className="text-[10px] text-muted-foreground">
                        {calculatedSaldo === 0 ? "Completamente pagado" : "Pendiente de cobro"}
                      </p>
                    </div>
                  </div>
                </div>
              )}

              {/* Tab 2: Tareas */}
              {activeTab === "tareas" && (
                <div className="space-y-3 pt-1">
                  {/* Formulario rápido para nueva tarea */}
                  <div className="rounded-lg border border-border/80 bg-muted/20 p-3 space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <p className="text-xs font-semibold text-foreground">Agregar nueva tarea</p>
                      <div className="flex items-center gap-2">
                        {(activityQuery.isFetching || isSyncingActivity) && (
                          <span className="text-[10px] text-primary flex items-center gap-1">
                            <Loader2 className="size-3 animate-spin" />
                            Sincronizando...
                          </span>
                        )}
                        <button
                          type="button"
                          onClick={() => activityQuery.refetch()}
                          disabled={activityQuery.isFetching || isSyncingActivity}
                          className="text-[11px] text-muted-foreground hover:text-foreground inline-flex items-center gap-1 disabled:opacity-50"
                          title="Actualizar tareas desde GoHighLevel"
                        >
                          <RefreshCw className={cn("size-3", activityQuery.isFetching && "animate-spin")} />
                          <span>Sincronizar</span>
                        </button>
                      </div>
                    </div>
                    <div className="flex flex-col sm:flex-row gap-2">
                      <input
                        type="text"
                        value={newTaskTitle}
                        onChange={(e) => setNewTaskTitle(e.target.value)}
                        disabled={isSyncingActivity}
                        placeholder="Ej: Enviar enlace de acceso a clases"
                        className="h-8 flex-1 rounded-md border border-input bg-background px-2.5 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring disabled:opacity-60"
                      />
                      <input
                        type="date"
                        value={newTaskDueDate}
                        onChange={(e) => setNewTaskDueDate(e.target.value)}
                        disabled={isSyncingActivity}
                        className="h-8 rounded-md border border-input bg-background px-2 text-xs text-foreground focus:outline-none focus:ring-1 focus:ring-ring disabled:opacity-60"
                      />
                      <Button
                        type="button"
                        size="sm"
                        onClick={handleAddTask}
                        disabled={isSyncingActivity}
                        className="h-8 text-xs gap-1"
                      >
                        {isSyncingActivity ? (
                          <Loader2 className="size-3.5 animate-spin" />
                        ) : (
                          <Plus className="size-3.5" />
                        )}
                        <span>Añadir</span>
                      </Button>
                    </div>
                  </div>

                  {/* Lista de tareas */}
                  <div className="space-y-1.5 max-h-[220px] overflow-y-auto">
                    {activityQuery.isLoading && tasksList.length === 0 ? (
                      <p className="text-xs text-center py-6 text-muted-foreground flex items-center justify-center gap-1.5">
                        <Loader2 className="size-3.5 animate-spin" />
                        Cargando tareas desde GoHighLevel...
                      </p>
                    ) : tasksList.length === 0 ? (
                      <p className="text-xs text-center py-6 text-muted-foreground italic">
                        No hay tareas pendientes registradas para este pedido.
                      </p>
                    ) : (
                      tasksList.map((t) => (
                        <div
                          key={t.id}
                          className="flex items-center justify-between gap-2 rounded-md border border-border/60 bg-card p-2 text-xs transition-colors hover:bg-muted/30"
                        >
                          <div className="flex items-center gap-2 flex-1 min-w-0">
                            <input
                              type="checkbox"
                              checked={!!t.completed}
                              disabled={isSyncingActivity}
                              onChange={() => handleToggleTask(t.id)}
                              className="size-4 rounded border-input text-primary focus:ring-primary cursor-pointer disabled:opacity-50"
                            />
                            <span
                              className={cn(
                                "truncate",
                                t.completed && "line-through text-muted-foreground",
                              )}
                            >
                              {t.title}
                            </span>
                            {t.ghlId && (
                              <span className="text-[9px] font-semibold uppercase tracking-wide px-1.5 py-0.5 rounded bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 shrink-0">
                                GHL
                              </span>
                            )}
                          </div>
                          {t.dueDate && (
                            <span className="text-[10px] text-muted-foreground shrink-0 bg-muted px-1.5 py-0.5 rounded flex items-center gap-1">
                              <Clock className="size-2.5" />
                              {t.dueDate}
                            </span>
                          )}
                          <button
                            type="button"
                            disabled={isSyncingActivity}
                            onClick={() => handleRemoveTask(t.id)}
                            className="text-muted-foreground hover:text-destructive transition-colors p-1 disabled:opacity-50"
                            title="Eliminar tarea"
                          >
                            <Trash2 className="size-3.5" />
                          </button>
                        </div>
                      ))
                    )}
                  </div>
                </div>
              )}

              {/* Tab 3: Citas */}
              {activeTab === "citas" && (
                <div className="space-y-3 pt-1">
                  {/* Formulario para nueva cita */}
                  <div className="rounded-lg border border-border/80 bg-muted/20 p-3 space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <p className="text-xs font-semibold text-foreground">Programar nueva cita</p>
                      <div className="flex items-center gap-2">
                        {(activityQuery.isFetching || isSyncingActivity) && (
                          <span className="text-[10px] text-primary flex items-center gap-1">
                            <Loader2 className="size-3 animate-spin" />
                            Sincronizando...
                          </span>
                        )}
                        <button
                          type="button"
                          onClick={() => activityQuery.refetch()}
                          disabled={activityQuery.isFetching || isSyncingActivity}
                          className="text-[11px] text-muted-foreground hover:text-foreground inline-flex items-center gap-1 disabled:opacity-50"
                          title="Actualizar citas desde GoHighLevel"
                        >
                          <RefreshCw className={cn("size-3", activityQuery.isFetching && "animate-spin")} />
                          <span>Sincronizar</span>
                        </button>
                      </div>
                    </div>
                    {calendars.length > 0 && (
                      <div className="space-y-1">
                        <label className="text-[11px] text-muted-foreground font-medium block">
                          Calendario de GoHighLevel
                        </label>
                        <select
                          value={newAppCalendarId}
                          onChange={(e) => setNewAppCalendarId(e.target.value)}
                          disabled={isSyncingActivity}
                          className="h-8 w-full rounded-md border border-input bg-background px-2 text-xs text-foreground focus:outline-none focus:ring-1 focus:ring-ring disabled:opacity-60"
                        >
                          {calendars.map((cal) => (
                            <option key={cal.id} value={cal.id}>
                              {cal.name}
                            </option>
                          ))}
                        </select>
                      </div>
                    )}
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                      <input
                        type="text"
                        value={newAppTitle}
                        onChange={(e) => setNewAppTitle(e.target.value)}
                        disabled={isSyncingActivity}
                        placeholder="Ej: Llamada de inducción"
                        className="h-8 col-span-1 sm:col-span-3 rounded-md border border-input bg-background px-2.5 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring disabled:opacity-60"
                      />
                      <input
                        type="date"
                        value={newAppDate}
                        onChange={(e) => setNewAppDate(e.target.value)}
                        disabled={isSyncingActivity}
                        className="h-8 rounded-md border border-input bg-background px-2 text-xs text-foreground focus:outline-none focus:ring-1 focus:ring-ring disabled:opacity-60"
                      />
                      <input
                        type="time"
                        value={newAppTime}
                        onChange={(e) => setNewAppTime(e.target.value)}
                        disabled={isSyncingActivity}
                        className="h-8 rounded-md border border-input bg-background px-2 text-xs text-foreground focus:outline-none focus:ring-1 focus:ring-ring disabled:opacity-60"
                      />
                      <Button
                        type="button"
                        size="sm"
                        onClick={handleAddAppointment}
                        disabled={isSyncingActivity}
                        className="h-8 text-xs gap-1"
                      >
                        {isSyncingActivity ? (
                          <Loader2 className="size-3.5 animate-spin" />
                        ) : (
                          <Plus className="size-3.5" />
                        )}
                        <span>Añadir cita</span>
                      </Button>
                    </div>
                    <input
                      type="text"
                      value={newAppNotes}
                      onChange={(e) => setNewAppNotes(e.target.value)}
                      disabled={isSyncingActivity}
                      placeholder="Notas adicionales (opcional): Zoom, temario, etc."
                      className="h-7 w-full rounded-md border border-input/60 bg-muted/20 px-2.5 text-[11px] text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring disabled:opacity-60"
                    />
                  </div>

                  {/* Lista de citas */}
                  <div className="space-y-1.5 max-h-[220px] overflow-y-auto">
                    {activityQuery.isLoading && appointmentsList.length === 0 ? (
                      <p className="text-xs text-center py-6 text-muted-foreground flex items-center justify-center gap-1.5">
                        <Loader2 className="size-3.5 animate-spin" />
                        Cargando citas desde GoHighLevel...
                      </p>
                    ) : appointmentsList.length === 0 ? (
                      <p className="text-xs text-center py-6 text-muted-foreground italic">
                        No hay citas programadas para este cliente.
                      </p>
                    ) : (
                      appointmentsList.map((a) => (
                        <div
                          key={a.id}
                          className="flex items-start justify-between gap-2 rounded-md border border-border/60 bg-card p-2.5 text-xs transition-colors hover:bg-muted/30"
                        >
                          <div className="space-y-0.5 flex-1 min-w-0">
                            <p className="font-semibold text-foreground flex items-center gap-1.5">
                              <Calendar className="size-3 text-primary shrink-0" />
                              <span className="truncate">{a.title}</span>
                              {a.ghlId && (
                                <span className="text-[9px] font-semibold uppercase tracking-wide px-1.5 py-0.5 rounded bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 shrink-0">
                                  GHL
                                </span>
                              )}
                              {a.status && (
                                <span className="text-[9px] font-medium px-1.5 py-0.5 rounded bg-muted text-muted-foreground shrink-0">
                                  {a.status}
                                </span>
                              )}
                            </p>
                            <p className="text-[11px] text-muted-foreground flex items-center gap-2">
                              <span>📅 {a.date}</span>
                              {a.time && <span>⏰ {a.time}</span>}
                            </p>
                            {a.notes && (
                              <p className="text-[11px] text-muted-foreground/80 italic mt-0.5">
                                {a.notes}
                              </p>
                            )}
                          </div>
                          <button
                            type="button"
                            disabled={isSyncingActivity}
                            onClick={() => handleRemoveAppointment(a.id)}
                            className="text-muted-foreground hover:text-destructive transition-colors p-1 disabled:opacity-50"
                            title="Eliminar cita"
                          >
                            <Trash2 className="size-3.5" />
                          </button>
                        </div>
                      ))
                    )}
                  </div>
                </div>
              )}

              <DialogFooter className="pt-2">
                <Button
                  type="button"
                  variant="outline"
                  onClick={closeEditModal}
                  disabled={isSavingDetails}
                >
                  Cancelar
                </Button>
                <Button
                  type="submit"
                  disabled={isSavingDetails}
                  className="gap-1.5"
                >
                  {isSavingDetails ? (
                    <Loader2 className="size-4 animate-spin" />
                  ) : (
                    <Check className="size-4" />
                  )}
                  {isSavingDetails ? "Guardando..." : "Guardar cambios"}
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>

      {/* Modal / Diálogo para Enviar Recordatorio SMS */}
      <Dialog open={!!reminderOrder} onOpenChange={(open) => !open && closeReminderModal()}>
        <DialogContent className="sm:max-w-[500px]">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <MessageSquare className="size-5 text-amber-500" />
              <span>Enviar Recordatorio de Pago (SMS)</span>
            </DialogTitle>
            <DialogDescription>
              Envía un SMS directo al cliente recordándole cancelar el saldo pendiente de su matrícula.
            </DialogDescription>
          </DialogHeader>

          {reminderOrder && (() => {
            const remDeposit = reminderOrder.deposit ?? reminderOrder.amount;
            const remSaldo =
              reminderOrder.saldo !== undefined
                ? reminderOrder.saldo
                : Math.max(0, reminderOrder.amount - remDeposit);

            return (
              <form onSubmit={handleSendReminder} className="space-y-4 py-1">
                <div className="rounded-lg border border-border/80 bg-muted/40 p-3 space-y-2 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-muted-foreground">Cliente:</span>
                    <span className="font-semibold text-foreground">{reminderOrder.customer}</span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-muted-foreground flex items-center gap-1">
                      <Phone className="size-3" /> Teléfono SMS:
                    </span>
                    {reminderOrder.phone ? (
                      <span className="font-mono font-medium text-foreground">{reminderOrder.phone}</span>
                    ) : (
                      <span className="inline-flex items-center gap-1 font-medium text-destructive">
                        <AlertCircle className="size-3" /> Sin teléfono registrado
                      </span>
                    )}
                  </div>
                  {reminderOrder.course && (
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-muted-foreground">Curso:</span>
                      <span className="text-foreground font-medium">{reminderOrder.course}</span>
                    </div>
                  )}
                  <div className="grid grid-cols-3 gap-2 border-t border-border/60 pt-2 mt-2 text-center">
                    <div>
                      <span className="block text-[10px] text-muted-foreground uppercase">Total</span>
                      <span className="font-semibold text-foreground">${reminderOrder.amount.toFixed(2)}</span>
                    </div>
                    <div>
                      <span className="block text-[10px] text-muted-foreground uppercase">Abonado</span>
                      <span className="font-semibold text-emerald-600 dark:text-emerald-400">
                        ${remDeposit.toFixed(2)}
                      </span>
                    </div>
                    <div>
                      <span className="block text-[10px] text-muted-foreground uppercase">Saldo restante</span>
                      <span className="font-bold text-amber-600 dark:text-amber-400">
                        ${remSaldo.toFixed(2)}
                      </span>
                    </div>
                  </div>
                  {(reminderOrder.remindersCount ?? 0) > 0 && reminderOrder.lastReminderAt && (
                    <div className="border-t border-border/60 pt-1.5 text-[11px] text-muted-foreground flex items-center justify-between">
                      <span>Recordatorios enviados: {reminderOrder.remindersCount}</span>
                      <span>
                        Último: {new Date(reminderOrder.lastReminderAt).toLocaleDateString("es-ES")}
                      </span>
                    </div>
                  )}
                </div>

                <div className="space-y-1.5">
                  <label htmlFor="sms-reminder-msg" className="text-xs font-semibold text-foreground">
                    Mensaje SMS
                  </label>
                  <textarea
                    id="sms-reminder-msg"
                    rows={4}
                    required
                    value={reminderMessage}
                    onChange={(e) => setReminderMessage(e.target.value)}
                    placeholder="Escribe el mensaje SMS de recordatorio..."
                    className="w-full rounded-lg border border-input bg-background p-3 text-xs leading-relaxed text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring"
                  />
                  <p className="text-[11px] text-muted-foreground">
                    Puedes personalizar el texto antes de enviarlo por GoHighLevel al número del estudiante.
                  </p>
                </div>

                <DialogFooter className="pt-1">
                  <Button
                    type="button"
                    variant="outline"
                    onClick={closeReminderModal}
                    disabled={isSendingReminder}
                  >
                    Cancelar
                  </Button>
                  <Button
                    type="submit"
                    disabled={isSendingReminder || (!reminderOrder.phone && !!reminderOrder.contactId)}
                    className="gap-1.5 bg-amber-600 hover:bg-amber-700 text-white"
                  >
                    {isSendingReminder ? (
                      <Loader2 className="size-4 animate-spin" />
                    ) : (
                      <Send className="size-4" />
                    )}
                    {isSendingReminder ? "Enviando SMS..." : "Enviar SMS"}
                  </Button>
                </DialogFooter>
              </form>
            );
          })()}
        </DialogContent>
      </Dialog>
    </div>
  );
}
