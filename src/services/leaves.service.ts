import googleSheetsService from './googleSheets.service';
import calendarService from './calendar.service';
import logger from '../utils/logger';
import config from '../config';
import { getLeaveRule, LEAVE_RULES } from '../config/leaveRules';
import {
  LeaveRequest,
  CreateLeaveRequestInput,
  CreateLeaveByAdminInput,
  UpdateLeaveInput,
  LeaveStatus,
  LeaveError,
  LeaveErrorCode,
  LeaveRule,
  RequestStatus,
  HolidayRequest,
} from '../types';
import {
  calculateBusinessDays,
  isValidDateFormat,
  isValidDateRange,
  isBusinessDay,
  isDateAfterTodayInBuenosAires,
  isDateTodayOrAfterInBuenosAires,
  parseDate,
  formatTimestamp,
} from '../utils/dateUtils';

const normalizeEmail = (email: string | undefined | null): string =>
  (email ?? '').trim().toLowerCase();

const generateLeaveId = (): string =>
  `LEAVE-${Date.now()}-${Math.floor(Math.random() * 1000)}`;

/**
 * Formato HH:MM 24h, 00:00–23:59. Permite minutos sueltos (no exige múltiplo
 * de 15); el frontend es quien ofrece la granularidad.
 */
function isValidTimeFormat(value: string | undefined | null): value is string {
  if (!value || typeof value !== 'string') return false;
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
}

function parseTimeToMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

/**
 * Horas entre dos HH:MM (end > start garantizado por el llamador).
 * Devuelve decimal con hasta 2 lugares (ej: 2.5, 1.75).
 */
function hoursBetween(startHHMM: string, endHHMM: string): number {
  const mins = parseTimeToMinutes(endHHMM) - parseTimeToMinutes(startHHMM);
  return Math.round((mins / 60) * 100) / 100;
}

/**
 * Dos rangos horarios [aStart, aEnd) [bStart, bEnd) en minutos se solapan
 * si aStart < bEnd y bStart < aEnd.
 */
function timeRangesOverlap(
  aStart: string,
  aEnd: string,
  bStart: string,
  bEnd: string
): boolean {
  const as = parseTimeToMinutes(aStart);
  const ae = parseTimeToMinutes(aEnd);
  const bs = parseTimeToMinutes(bStart);
  const be = parseTimeToMinutes(bEnd);
  return as < be && bs < ae;
}

/**
 * ¿La fecha DD/MM/YYYY cae dentro del backfill permitido (hoy - N días)?
 * Usa la fecha local del servidor; aceptable para una API que vive en BA.
 */
function isWithinBackfill(startDateStr: string, backfillDays: number): boolean {
  const start = parseDate(startDateStr);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const diffMs = today.getTime() - start.getTime();
  const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));
  // startDate puede ser hoy (diff=0), futura (diff<0), o hasta backfillDays
  // hacia atrás (diff<=backfillDays).
  return diffDays <= backfillDays;
}

/**
 * Título del evento para una licencia. Usa el nombre legible de la regla
 * ("Nacimiento de hijo", "Matrimonio", etc.) + nombre del empleado.
 * Si el tipo no tiene regla cargada, cae al código crudo.
 */
function buildLeaveEventSummary(leave: LeaveRequest): string {
  const rule = getLeaveRule(leave.leaveType);
  const typeLabel = rule?.name || leave.leaveType;
  return `Licencia ${typeLabel} — ${leave.employeeName}`;
}

/**
 * Cuenta días corridos entre dos fechas DD/MM/YYYY, inclusive.
 */
function countCalendarDays(startDateStr: string, endDateStr: string): number {
  const start = parseDate(startDateStr);
  const end = parseDate(endDateStr);
  const ms = end.getTime() - start.getTime();
  return Math.round(ms / (1000 * 60 * 60 * 24)) + 1;
}

/**
 * ¿El rango incluye al menos un día hábil?
 */
function rangeHasBusinessDay(startDateStr: string, endDateStr: string): boolean {
  const cursor = parseDate(startDateStr);
  const end = parseDate(endDateStr);
  while (cursor <= end) {
    if (isBusinessDay(cursor)) return true;
    cursor.setDate(cursor.getDate() + 1);
  }
  return false;
}

/**
 * Normaliza `rule.days` → número efectivo según el rango. Si la regla define
 * `days = número`, devuelve ese número. Si define rango [min, max], devuelve el
 * número de días del rango si cae adentro. Si es 'variable', devuelve el conteo.
 */
function expectedDays(rule: LeaveRule, counted: number): { ok: boolean; expected?: string } {
  if (rule.days === 'variable') {
    return { ok: counted > 0 };
  }
  if (typeof rule.days === 'number') {
    return rule.days === counted
      ? { ok: true }
      : { ok: false, expected: `${rule.days} ${rule.unit}` };
  }
  const [min, max] = rule.days;
  return counted >= min && counted <= max
    ? { ok: true }
    : { ok: false, expected: `entre ${min} y ${max} ${rule.unit}` };
}

class LeavesService {
  listTypes(): LeaveRule[] {
    return LEAVE_RULES;
  }

  isHRApprover(email: string): boolean {
    const target = normalizeEmail(email);
    if (!target) return false;
    return config.hrApproverEmails.includes(target);
  }

  getHRApprovers(): string[] {
    return config.hrApproverEmails;
  }

  async getAll(): Promise<LeaveRequest[]> {
    return googleSheetsService.getAllLeaveRequests();
  }

  async getMy(employeeEmail: string): Promise<LeaveRequest[]> {
    const mine = await googleSheetsService.getLeaveRequestsByEmployee(employeeEmail);
    return mine.sort((a, b) => (+new Date(b.createdAt) || 0) - (+new Date(a.createdAt) || 0));
  }

  async getPendingForHR(): Promise<LeaveRequest[]> {
    const all = await this.getAll();
    return all.filter((l) => l.status === LeaveStatus.PENDING);
  }

  async getById(id: string): Promise<LeaveRequest | null> {
    return googleSheetsService.getLeaveRequestById(id);
  }

  /**
   * Crea una solicitud de licencia después de validar reglas de negocio.
   */
  async createLeave(
    employeeEmail: string,
    input: CreateLeaveRequestInput
  ): Promise<LeaveRequest> {
    // 1) Tipo válido
    const rule = getLeaveRule(input.leaveType);
    if (!rule) {
      throw new LeaveError(LeaveErrorCode.INVALID_TYPE, `Tipo de licencia inválido: ${input.leaveType}`);
    }

    // 2) Formato de fechas
    if (!input.startDate || !input.endDate) {
      throw new LeaveError(LeaveErrorCode.INVALID_DATE_RANGE, 'startDate y endDate son obligatorios');
    }
    if (!isValidDateFormat(input.startDate) || !isValidDateFormat(input.endDate)) {
      throw new LeaveError(
        LeaveErrorCode.INVALID_DATE_RANGE,
        'Fechas en formato DD/MM/YYYY'
      );
    }
    if (!isValidDateRange(input.startDate, input.endDate)) {
      throw new LeaveError(
        LeaveErrorCode.INVALID_DATE_RANGE,
        'endDate debe ser igual o posterior a startDate'
      );
    }

    // 3) ¿Pedido por horas? Si trae startTime/endTime, aplica la rama horaria.
    const isHoursRequest =
      input.startTime !== undefined || input.endTime !== undefined;

    if (isHoursRequest) {
      if (!rule.acceptsHours?.enabled) {
        throw new LeaveError(
          LeaveErrorCode.INVALID_TYPE,
          `${rule.name} no acepta pedidos por horas`
        );
      }
      if (!isValidTimeFormat(input.startTime) || !isValidTimeFormat(input.endTime)) {
        throw new LeaveError(
          LeaveErrorCode.INVALID_DATE_RANGE,
          'startTime y endTime en formato HH:MM 24h'
        );
      }
      if (input.startDate !== input.endDate) {
        throw new LeaveError(
          LeaveErrorCode.INVALID_DATE_RANGE,
          'Una licencia por horas debe ser de un solo día (startDate === endDate)'
        );
      }
      if (parseTimeToMinutes(input.startTime) >= parseTimeToMinutes(input.endTime)) {
        throw new LeaveError(
          LeaveErrorCode.INVALID_DATE_RANGE,
          'endTime debe ser posterior a startTime'
        );
      }

      // Backfill: hoy o hasta N días atrás (la decisión 1.3 del spec).
      const backfill = rule.acceptsHours.backfillDays;
      if (!isWithinBackfill(input.startDate, backfill)) {
        throw new LeaveError(
          LeaveErrorCode.INVALID_DATE_RANGE,
          `La licencia por horas no puede ser de hace más de ${backfill} días`
        );
      }
    } else {
      // Rama clásica: fecha hoy o futuro.
      if (!isDateTodayOrAfterInBuenosAires(input.startDate)) {
        throw new LeaveError(
          LeaveErrorCode.INVALID_DATE_RANGE,
          'La licencia no puede ser en el pasado'
        );
      }
    }

    // 4) Métricas: días para pedidos por día, horas para pedidos por hora.
    let days: number;
    let hours: number | undefined;

    if (isHoursRequest) {
      // En pedidos por horas, days se mantiene en 0 — la métrica real es hours.
      // Esto evita falsos positivos en topes anuales por días (cuentan solo
      // pedidos cuyos days > 0).
      days = 0;
      hours = hoursBetween(input.startTime as string, input.endTime as string);
    } else {
      days =
        rule.unit === 'habiles'
          ? calculateBusinessDays(input.startDate, input.endDate)
          : countCalendarDays(input.startDate, input.endDate);

      const expected = expectedDays(rule, days);
      if (!expected.ok) {
        throw new LeaveError(
          LeaveErrorCode.INVALID_DAYS,
          `Esta licencia requiere ${expected.expected}. Enviaste ${days} ${rule.unit}.`
        );
      }
    }

    // 5) [Removido] Certificado: RR. HH. lo carga manualmente después vía
    //    PUT /api/leaves/:id/certificate. El campo rule.requiresCertificate
    //    sigue siendo metadata que el frontend consume para mostrar el hint.

    // 6) Art. 160: debe incluir al menos un día hábil (no aplica a pedidos
    // por horas: son por definición un día puntual).
    if (
      !isHoursRequest &&
      rule.mustIncludeBusinessDay &&
      !rangeHasBusinessDay(input.startDate, input.endDate)
    ) {
      throw new LeaveError(
        LeaveErrorCode.MISSING_BUSINESS_DAY,
        'La licencia cae íntegra en días no laborables; debe incluir al menos un día hábil (art. 160 LCT)'
      );
    }

    // 7) Empleado existe
    const employee = await googleSheetsService.getEmployeeByEmail(employeeEmail);
    if (!employee) {
      throw new LeaveError(LeaveErrorCode.EMPLOYEE_NOT_FOUND, 'Empleado no encontrado');
    }

    // 8) Topes anuales y solapamientos.
    //    Para pedidos por horas, el tope anual se calcula sobre días
    //    completos — no cuenta. (Los tipos con acceptsHours hoy son solo
    //    ENFERMEDAD, que no tiene annualCap.)
    const existingLeaves = await googleSheetsService.getLeaveRequestsByEmployee(employeeEmail);
    const activeLeaves = existingLeaves.filter(
      (l) => l.status === LeaveStatus.PENDING || l.status === LeaveStatus.APPROVED
    );

    if (!isHoursRequest) {
      this.validateAnnualCap(rule, input.startDate, days, activeLeaves);
    }

    const newStart = parseDate(input.startDate);
    const newEnd = parseDate(input.endDate);

    // Solapamientos con otras licencias activas.
    // Para "por horas", dos pedidos en el mismo día conviven si los rangos
    // horarios no se pisan. Si la otra es día completo, siempre bloquea.
    const leaveOverlap = activeLeaves.some((l) => {
      const s = parseDate(l.startDate);
      const e = parseDate(l.endDate);
      const dayOverlap = newStart <= e && newEnd >= s;
      if (!dayOverlap) return false;

      // Mismo día + ambas por horas → comparar rangos horarios.
      const bothHours =
        isHoursRequest &&
        l.unit === 'horas' &&
        l.startTime &&
        l.endTime &&
        input.startDate === l.startDate;
      if (bothHours) {
        return timeRangesOverlap(
          input.startTime as string,
          input.endTime as string,
          l.startTime as string,
          l.endTime as string
        );
      }
      return true;
    });
    if (leaveOverlap) {
      throw new LeaveError(
        LeaveErrorCode.OVERLAP,
        isHoursRequest
          ? 'El rango horario se solapa con otra licencia tuya ese día'
          : 'La licencia se solapa con otra licencia tuya pendiente o aprobada'
      );
    }

    // Solapamientos con vacaciones activas. Una vacación cubre día completo;
    // si cae en el mismo día de una licencia por horas, bloquea igual.
    const holidays = await googleSheetsService.getRequestsByEmployee(employeeEmail);
    const holidayOverlap = holidays.some((h: HolidayRequest) => {
      if (h.status !== RequestStatus.PENDING && h.status !== RequestStatus.APPROVED) {
        return false;
      }
      const s = parseDate(h.startDate);
      const e = parseDate(h.endDate);
      return newStart <= e && newEnd >= s;
    });
    if (holidayOverlap) {
      throw new LeaveError(
        LeaveErrorCode.OVERLAP,
        'La licencia se solapa con una solicitud de vacaciones pendiente o aprobada'
      );
    }

    // 9) Crear
    const now = new Date();
    const leave: LeaveRequest = {
      id: generateLeaveId(),
      createdAt: formatTimestamp(now),
      employeeEmail: employee.email,
      employeeName: `${employee.firstName} ${employee.lastName}`.trim(),
      leaveType: rule.code,
      startDate: input.startDate,
      endDate: input.endDate,
      days,
      unit: isHoursRequest ? 'horas' : rule.unit,
      reason: input.reason,
      certificateUrl: input.certificateUrl,
      status: LeaveStatus.PENDING,
      source: input.source || 'api',
      createdBy: employee.email,
      ...(isHoursRequest && {
        startTime: input.startTime,
        endTime: input.endTime,
        hours,
      }),
    };

    const created = await googleSheetsService.createLeaveRequest(leave);

    logger.info(
      {
        leaveId: created.id,
        employee: employeeEmail,
        type: rule.code,
        ...(isHoursRequest ? { hours } : { days }),
      },
      'Licencia creada'
    );

    return created;
  }

  /**
   * RR. HH. carga una licencia en nombre de otro empleado. Nace APPROVED
   * directo y bypassa la restricción de "no en el pasado" (el caso típico es
   * registrar algo que el empleado avisó por fuera, posiblemente ya ocurrido).
   *
   * Las validaciones estructurales se mantienen: tipo válido, formato de
   * fechas, rango válido, cantidad de días coincide con la regla, art. 160,
   * tope anual, sin solapamientos.
   */
  async createLeaveByAdmin(
    input: CreateLeaveByAdminInput,
    hrEmail: string
  ): Promise<LeaveRequest> {
    if (!this.isHRApprover(hrEmail)) {
      throw new LeaveError(
        LeaveErrorCode.NOT_HR,
        'Solo RR. HH. puede cargar licencias en nombre de otros empleados'
      );
    }

    const rule = getLeaveRule(input.leaveType);
    if (!rule) {
      throw new LeaveError(
        LeaveErrorCode.INVALID_TYPE,
        `Tipo de licencia inválido: ${input.leaveType}`
      );
    }

    if (!input.startDate || !input.endDate) {
      throw new LeaveError(
        LeaveErrorCode.INVALID_DATE_RANGE,
        'startDate y endDate son obligatorios'
      );
    }
    if (!isValidDateFormat(input.startDate) || !isValidDateFormat(input.endDate)) {
      throw new LeaveError(
        LeaveErrorCode.INVALID_DATE_RANGE,
        'Fechas en formato DD/MM/YYYY'
      );
    }
    if (!isValidDateRange(input.startDate, input.endDate)) {
      throw new LeaveError(
        LeaveErrorCode.INVALID_DATE_RANGE,
        'endDate debe ser igual o posterior a startDate'
      );
    }

    // ¿Es un pedido por horas? Admin también puede cargarlos, sin backfill cap.
    const isHoursRequest =
      input.startTime !== undefined || input.endTime !== undefined;

    if (isHoursRequest) {
      if (!rule.acceptsHours?.enabled) {
        throw new LeaveError(
          LeaveErrorCode.INVALID_TYPE,
          `${rule.name} no acepta pedidos por horas`
        );
      }
      if (!isValidTimeFormat(input.startTime) || !isValidTimeFormat(input.endTime)) {
        throw new LeaveError(
          LeaveErrorCode.INVALID_DATE_RANGE,
          'startTime y endTime en formato HH:MM 24h'
        );
      }
      if (input.startDate !== input.endDate) {
        throw new LeaveError(
          LeaveErrorCode.INVALID_DATE_RANGE,
          'Una licencia por horas debe ser de un solo día'
        );
      }
      if (parseTimeToMinutes(input.startTime) >= parseTimeToMinutes(input.endTime)) {
        throw new LeaveError(
          LeaveErrorCode.INVALID_DATE_RANGE,
          'endTime debe ser posterior a startTime'
        );
      }
      // No se aplica backfill: RR. HH. puede registrar cualquier fecha.
    }

    // Métricas: días o horas según modalidad.
    let days: number;
    let hours: number | undefined;
    if (isHoursRequest) {
      days = 0;
      hours = hoursBetween(input.startTime as string, input.endTime as string);
    } else {
      days =
        rule.unit === 'habiles'
          ? calculateBusinessDays(input.startDate, input.endDate)
          : countCalendarDays(input.startDate, input.endDate);

      const expected = expectedDays(rule, days);
      if (!expected.ok) {
        throw new LeaveError(
          LeaveErrorCode.INVALID_DAYS,
          `Esta licencia requiere ${expected.expected}. Enviaste ${days} ${rule.unit}.`
        );
      }
    }

    if (
      !isHoursRequest &&
      rule.mustIncludeBusinessDay &&
      !rangeHasBusinessDay(input.startDate, input.endDate)
    ) {
      throw new LeaveError(
        LeaveErrorCode.MISSING_BUSINESS_DAY,
        'La licencia cae íntegra en días no laborables; debe incluir al menos un día hábil (art. 160 LCT)'
      );
    }

    const employee = await googleSheetsService.getEmployeeByEmail(input.employeeEmail);
    if (!employee) {
      throw new LeaveError(LeaveErrorCode.EMPLOYEE_NOT_FOUND, 'Empleado no encontrado');
    }

    const existingLeaves = await googleSheetsService.getLeaveRequestsByEmployee(
      input.employeeEmail
    );
    const activeLeaves = existingLeaves.filter(
      (l) => l.status === LeaveStatus.PENDING || l.status === LeaveStatus.APPROVED
    );

    if (!isHoursRequest) {
      this.validateAnnualCap(rule, input.startDate, days, activeLeaves);
    }

    const newStart = parseDate(input.startDate);
    const newEnd = parseDate(input.endDate);

    const leaveOverlap = activeLeaves.some((l) => {
      const s = parseDate(l.startDate);
      const e = parseDate(l.endDate);
      const dayOverlap = newStart <= e && newEnd >= s;
      if (!dayOverlap) return false;

      const bothHours =
        isHoursRequest &&
        l.unit === 'horas' &&
        l.startTime &&
        l.endTime &&
        input.startDate === l.startDate;
      if (bothHours) {
        return timeRangesOverlap(
          input.startTime as string,
          input.endTime as string,
          l.startTime as string,
          l.endTime as string
        );
      }
      return true;
    });
    if (leaveOverlap) {
      throw new LeaveError(
        LeaveErrorCode.OVERLAP,
        isHoursRequest
          ? 'El rango horario se solapa con otra licencia del empleado ese día'
          : 'La licencia se solapa con otra licencia del empleado pendiente o aprobada'
      );
    }

    const holidays = await googleSheetsService.getRequestsByEmployee(input.employeeEmail);
    const holidayOverlap = holidays.some((h: HolidayRequest) => {
      if (h.status !== RequestStatus.PENDING && h.status !== RequestStatus.APPROVED) {
        return false;
      }
      const s = parseDate(h.startDate);
      const e = parseDate(h.endDate);
      return newStart <= e && newEnd >= s;
    });
    if (holidayOverlap) {
      throw new LeaveError(
        LeaveErrorCode.OVERLAP,
        'La licencia se solapa con una solicitud de vacaciones pendiente o aprobada del empleado'
      );
    }

    // Nace APPROVED directo: RR. HH. ya decidió al cargarla.
    const now = new Date();
    const nowStr = formatTimestamp(now);
    const hrEmailNormalized = normalizeEmail(hrEmail);

    const leave: LeaveRequest = {
      id: generateLeaveId(),
      createdAt: nowStr,
      employeeEmail: employee.email,
      employeeName: `${employee.firstName} ${employee.lastName}`.trim(),
      leaveType: rule.code,
      startDate: input.startDate,
      endDate: input.endDate,
      days,
      unit: isHoursRequest ? 'horas' : rule.unit,
      reason: input.reason,
      status: LeaveStatus.APPROVED,
      hrApproverEmail: hrEmailNormalized,
      decidedAt: nowStr,
      source: 'web',
      createdBy: hrEmailNormalized,
      ...(isHoursRequest && {
        startTime: input.startTime,
        endTime: input.endTime,
        hours,
      }),
    };

    const created = await googleSheetsService.createLeaveRequest(leave);

    // Publicar en el calendario (nace APPROVED). Fail-open: si no se puede,
    // la licencia queda creada igual y el evento se puede re-crear después.
    const eventId = await calendarService.createEvent({
      summary: buildLeaveEventSummary(created),
      startDate: created.startDate,
      endDate: created.endDate,
      description: `Licencia ${created.id}\nEmpleado: ${created.employeeEmail}\nCargada por RR. HH.: ${hrEmailNormalized}`,
    });
    if (eventId) {
      created.calendarEventId = eventId;
      await googleSheetsService.updateLeaveRequest(created.id, created);
    }

    logger.info(
      {
        leaveId: created.id,
        employee: input.employeeEmail,
        type: rule.code,
        createdBy: hrEmailNormalized,
        calendarEventId: eventId,
        ...(isHoursRequest ? { hours } : { days }),
      },
      'Licencia creada por RR. HH. en nombre de empleado'
    );

    return created;
  }

  /**
   * Valida el tope anual (sea en días o en eventos) para el tipo dado.
   * Cuenta sobre las licencias activas del año de startDate.
   */
  private validateAnnualCap(
    rule: LeaveRule,
    startDateStr: string,
    requestedDays: number,
    activeLeaves: LeaveRequest[]
  ): void {
    if (!rule.annualCap) return;

    const year = parseDate(startDateStr).getFullYear();
    const sameTypeThisYear = activeLeaves.filter((l) => {
      if (l.leaveType !== rule.code) return false;
      const y = parseDate(l.startDate).getFullYear();
      return y === year;
    });

    if (rule.annualCap.events !== undefined) {
      if (sameTypeThisYear.length >= rule.annualCap.events) {
        throw new LeaveError(
          LeaveErrorCode.ANNUAL_CAP_EXCEEDED,
          `Ya usaste ${rule.annualCap.events} evento${rule.annualCap.events === 1 ? '' : 's'} de ${rule.name} este año`
        );
      }
    }

    if (rule.annualCap.days !== undefined) {
      const used = sameTypeThisYear.reduce((acc, l) => acc + l.days, 0);
      if (used + requestedDays > rule.annualCap.days) {
        throw new LeaveError(
          LeaveErrorCode.ANNUAL_CAP_EXCEEDED,
          `El tope anual de ${rule.name} es ${rule.annualCap.days} ${rule.unit}. Usaste ${used}; pedís ${requestedDays}.`
        );
      }
    }
  }

  async approveLeave(id: string, hrEmail: string): Promise<LeaveRequest> {
    if (!this.isHRApprover(hrEmail)) {
      throw new LeaveError(LeaveErrorCode.NOT_HR, 'Solo RR. HH. puede aprobar licencias');
    }
    const leave = await this.getById(id);
    if (!leave) {
      throw new LeaveError(LeaveErrorCode.NOT_FOUND, 'Licencia no encontrada');
    }
    if (leave.status !== LeaveStatus.PENDING) {
      throw new LeaveError(
        LeaveErrorCode.NOT_PENDING,
        `La licencia no está pendiente, su estado es ${leave.status}`
      );
    }

    const now = formatTimestamp(new Date());
    const hrNormalized = normalizeEmail(hrEmail);
    const updated: LeaveRequest = {
      ...leave,
      status: LeaveStatus.APPROVED,
      hrApproverEmail: hrNormalized,
      decidedAt: now,
    };

    // Publicar en el calendario al pasar a APPROVED. Fail-open.
    const eventId = await calendarService.createEvent({
      summary: buildLeaveEventSummary(updated),
      startDate: updated.startDate,
      endDate: updated.endDate,
      description: `Licencia ${updated.id}\nEmpleado: ${updated.employeeEmail}\nAprobada por: ${hrNormalized}`,
    });
    if (eventId) {
      updated.calendarEventId = eventId;
    }

    return googleSheetsService.updateLeaveRequest(id, updated);
  }

  async rejectLeave(id: string, hrEmail: string, reason: string): Promise<LeaveRequest> {
    if (!this.isHRApprover(hrEmail)) {
      throw new LeaveError(LeaveErrorCode.NOT_HR, 'Solo RR. HH. puede rechazar licencias');
    }
    if (!reason || !reason.trim()) {
      throw new LeaveError(
        LeaveErrorCode.MISSING_REJECTION_REASON,
        'El rechazo requiere un motivo'
      );
    }
    const leave = await this.getById(id);
    if (!leave) {
      throw new LeaveError(LeaveErrorCode.NOT_FOUND, 'Licencia no encontrada');
    }
    if (leave.status !== LeaveStatus.PENDING) {
      throw new LeaveError(
        LeaveErrorCode.NOT_PENDING,
        `La licencia no está pendiente, su estado es ${leave.status}`
      );
    }

    const now = formatTimestamp(new Date());
    const updated: LeaveRequest = {
      ...leave,
      status: LeaveStatus.REJECTED,
      hrApproverEmail: normalizeEmail(hrEmail),
      decidedAt: now,
      rejectionReason: reason.trim(),
    };
    return googleSheetsService.updateLeaveRequest(id, updated);
  }

  /**
   * Cancela una licencia (soft-delete).
   *
   * Reglas:
   *  - Debe existir y estar PENDING o APPROVED
   *  - startDate debe ser futura
   *  - PENDING: cancela dueño o RR. HH.
   *  - APPROVED: solo RR. HH. (el dueño debe derivar a RR. HH.)
   */
  async cancelLeave(id: string, actorEmail: string): Promise<LeaveRequest> {
    const leave = await this.getById(id);
    if (!leave) {
      throw new LeaveError(LeaveErrorCode.NOT_FOUND, 'Licencia no encontrada');
    }
    if (leave.status !== LeaveStatus.PENDING && leave.status !== LeaveStatus.APPROVED) {
      throw new LeaveError(
        LeaveErrorCode.NOT_PENDING,
        `No se puede cancelar una licencia en estado ${leave.status}`
      );
    }
    if (!isDateAfterTodayInBuenosAires(leave.startDate)) {
      throw new LeaveError(
        LeaveErrorCode.ALREADY_STARTED,
        'La licencia ya comenzó; contactá a RR. HH.'
      );
    }

    const actor = normalizeEmail(actorEmail);
    const owner = normalizeEmail(leave.employeeEmail);
    const isOwner = actor === owner;
    const isHR = this.isHRApprover(actorEmail);

    // APPROVED solo lo cancela RR. HH.
    if (leave.status === LeaveStatus.APPROVED && !isHR) {
      throw new LeaveError(
        LeaveErrorCode.APPROVED_LEAVE_NEEDS_HR,
        'Las licencias ya aprobadas solo las puede cancelar RR. HH.'
      );
    }

    if (!isOwner && !isHR) {
      throw new LeaveError(
        LeaveErrorCode.NOT_OWNER,
        'No podés cancelar una licencia que no es tuya'
      );
    }

    const now = formatTimestamp(new Date());
    const updated: LeaveRequest = {
      ...leave,
      status: LeaveStatus.CANCELLED,
      cancelledAt: now,
      cancelledBy: actor,
    };

    // Borrar el evento del calendario si existía (solo las que estaban
    // APPROVED tienen eventId). Fail-open: el delete no bloquea la cancelación.
    await calendarService.deleteEvent(leave.calendarEventId);

    return googleSheetsService.updateLeaveRequest(id, updated);
  }

  /**
   * Edita una licencia existente (merge + re-validación).
   *
   * Reglas:
   *  - Debe existir y estar PENDING o APPROVED (REJECTED/CANCELLED son dead-letter).
   *  - PENDING: edita dueño o RR. HH.; APPROVED: solo RR. HH.
   *  - Dueño bloqueado si la licencia ya empezó. RR. HH. bypassa.
   *  - El status no cambia nunca por efecto del edit.
   *  - Re-corre validaciones completas sobre el resultado del merge,
   *    excluyendo esta misma licencia de topes y overlap.
   *  - Si el merge no cambia nada → NO_FIELDS_TO_UPDATE.
   */
  async editLeave(
    id: string,
    input: UpdateLeaveInput,
    actorEmail: string
  ): Promise<LeaveRequest> {
    const leave = await this.getById(id);
    if (!leave) {
      throw new LeaveError(LeaveErrorCode.NOT_FOUND, 'Licencia no encontrada');
    }
    if (leave.status !== LeaveStatus.PENDING && leave.status !== LeaveStatus.APPROVED) {
      throw new LeaveError(
        LeaveErrorCode.NOT_PENDING,
        `No se puede editar una licencia en estado ${leave.status}`
      );
    }

    const actor = normalizeEmail(actorEmail);
    const owner = normalizeEmail(leave.employeeEmail);
    const isOwner = actor === owner;
    const isHR = this.isHRApprover(actorEmail);

    if (leave.status === LeaveStatus.APPROVED && !isHR) {
      throw new LeaveError(
        LeaveErrorCode.APPROVED_LEAVE_NEEDS_HR,
        'Las licencias ya aprobadas solo las puede editar RR. HH.'
      );
    }
    if (!isOwner && !isHR) {
      throw new LeaveError(
        LeaveErrorCode.NOT_OWNER,
        'No podés editar una licencia que no es tuya'
      );
    }
    // Dueño no puede editar una licencia ya iniciada; RR. HH. sí.
    if (!isHR && !isDateAfterTodayInBuenosAires(leave.startDate)) {
      throw new LeaveError(
        LeaveErrorCode.ALREADY_STARTED,
        'La licencia ya comenzó; contactá a RR. HH.'
      );
    }

    // --- Merge patch sobre el estado existente ---------------------------
    // Convenio de "limpiar" un campo string: mandar string vacío.
    const cleanString = (v: string | undefined): string | undefined =>
      v !== undefined && v.trim() === '' ? undefined : v;

    const patchedType = input.leaveType ?? leave.leaveType;
    const patchedStartDate = input.startDate ?? leave.startDate;
    const patchedEndDate = input.endDate ?? leave.endDate;
    const patchedReason =
      input.reason !== undefined ? cleanString(input.reason) : leave.reason;

    const finalStartTime =
      input.startTime !== undefined ? cleanString(input.startTime) : leave.startTime;
    const finalEndTime =
      input.endTime !== undefined ? cleanString(input.endTime) : leave.endTime;
    const isHoursResult = !!finalStartTime && !!finalEndTime;

    // --- Validaciones estructurales --------------------------------------
    const rule = getLeaveRule(patchedType);
    if (!rule) {
      throw new LeaveError(
        LeaveErrorCode.INVALID_TYPE,
        `Tipo de licencia inválido: ${patchedType}`
      );
    }
    if (!isValidDateFormat(patchedStartDate) || !isValidDateFormat(patchedEndDate)) {
      throw new LeaveError(LeaveErrorCode.INVALID_DATE_RANGE, 'Fechas en formato DD/MM/YYYY');
    }
    if (!isValidDateRange(patchedStartDate, patchedEndDate)) {
      throw new LeaveError(
        LeaveErrorCode.INVALID_DATE_RANGE,
        'endDate debe ser igual o posterior a startDate'
      );
    }

    if (isHoursResult) {
      if (!rule.acceptsHours?.enabled) {
        throw new LeaveError(
          LeaveErrorCode.INVALID_TYPE,
          `${rule.name} no acepta pedidos por horas`
        );
      }
      if (!isValidTimeFormat(finalStartTime) || !isValidTimeFormat(finalEndTime)) {
        throw new LeaveError(
          LeaveErrorCode.INVALID_DATE_RANGE,
          'startTime y endTime en formato HH:MM 24h'
        );
      }
      if (patchedStartDate !== patchedEndDate) {
        throw new LeaveError(
          LeaveErrorCode.INVALID_DATE_RANGE,
          'Una licencia por horas debe ser de un solo día'
        );
      }
      if (parseTimeToMinutes(finalStartTime) >= parseTimeToMinutes(finalEndTime)) {
        throw new LeaveError(
          LeaveErrorCode.INVALID_DATE_RANGE,
          'endTime debe ser posterior a startTime'
        );
      }
      // Backfill solo aplica al dueño editando; RR. HH. no tiene cap.
      if (!isHR) {
        const backfill = rule.acceptsHours.backfillDays;
        if (!isWithinBackfill(patchedStartDate, backfill)) {
          throw new LeaveError(
            LeaveErrorCode.INVALID_DATE_RANGE,
            `La licencia por horas no puede ser de hace más de ${backfill} días`
          );
        }
      }
    }

    // --- Métricas ---------------------------------------------------------
    let days: number;
    let hours: number | undefined;
    if (isHoursResult) {
      days = 0;
      hours = hoursBetween(finalStartTime as string, finalEndTime as string);
    } else {
      days =
        rule.unit === 'habiles'
          ? calculateBusinessDays(patchedStartDate, patchedEndDate)
          : countCalendarDays(patchedStartDate, patchedEndDate);
      const expected = expectedDays(rule, days);
      if (!expected.ok) {
        throw new LeaveError(
          LeaveErrorCode.INVALID_DAYS,
          `Esta licencia requiere ${expected.expected}. Enviaste ${days} ${rule.unit}.`
        );
      }
    }

    // Art. 160
    if (
      !isHoursResult &&
      rule.mustIncludeBusinessDay &&
      !rangeHasBusinessDay(patchedStartDate, patchedEndDate)
    ) {
      throw new LeaveError(
        LeaveErrorCode.MISSING_BUSINESS_DAY,
        'La licencia cae íntegra en días no laborables; debe incluir al menos un día hábil (art. 160 LCT)'
      );
    }

    // --- Topes y overlap (self-exclude via filtro por id) ----------------
    const existingLeaves = await googleSheetsService.getLeaveRequestsByEmployee(
      leave.employeeEmail
    );
    const activeLeaves = existingLeaves.filter(
      (l) =>
        l.id !== id &&
        (l.status === LeaveStatus.PENDING || l.status === LeaveStatus.APPROVED)
    );

    if (!isHoursResult) {
      this.validateAnnualCap(rule, patchedStartDate, days, activeLeaves);
    }

    const newStart = parseDate(patchedStartDate);
    const newEnd = parseDate(patchedEndDate);

    const leaveOverlap = activeLeaves.some((l) => {
      const s = parseDate(l.startDate);
      const e = parseDate(l.endDate);
      const dayOverlap = newStart <= e && newEnd >= s;
      if (!dayOverlap) return false;
      const bothHours =
        isHoursResult &&
        l.unit === 'horas' &&
        l.startTime &&
        l.endTime &&
        patchedStartDate === l.startDate;
      if (bothHours) {
        return timeRangesOverlap(
          finalStartTime as string,
          finalEndTime as string,
          l.startTime as string,
          l.endTime as string
        );
      }
      return true;
    });
    if (leaveOverlap) {
      throw new LeaveError(
        LeaveErrorCode.OVERLAP,
        isHoursResult
          ? 'El rango horario se solapa con otra licencia ese día'
          : 'La licencia se solapa con otra licencia pendiente o aprobada'
      );
    }

    const holidays = await googleSheetsService.getRequestsByEmployee(leave.employeeEmail);
    const holidayOverlap = holidays.some((h: HolidayRequest) => {
      if (h.status !== RequestStatus.PENDING && h.status !== RequestStatus.APPROVED) {
        return false;
      }
      const s = parseDate(h.startDate);
      const e = parseDate(h.endDate);
      return newStart <= e && newEnd >= s;
    });
    if (holidayOverlap) {
      throw new LeaveError(
        LeaveErrorCode.OVERLAP,
        'La licencia se solapa con una solicitud de vacaciones pendiente o aprobada'
      );
    }

    // --- Detectar cambios reales -----------------------------------------
    const nextUnit: 'corridos' | 'habiles' | 'horas' = isHoursResult ? 'horas' : rule.unit;
    const didChange =
      rule.code !== leave.leaveType ||
      patchedStartDate !== leave.startDate ||
      patchedEndDate !== leave.endDate ||
      days !== leave.days ||
      nextUnit !== leave.unit ||
      (patchedReason || '') !== (leave.reason || '') ||
      (finalStartTime || '') !== (leave.startTime || '') ||
      (finalEndTime || '') !== (leave.endTime || '') ||
      (hours ?? 0) !== (leave.hours ?? 0);

    if (!didChange) {
      throw new LeaveError(
        LeaveErrorCode.NO_FIELDS_TO_UPDATE,
        'No hay cambios para aplicar'
      );
    }

    const now = formatTimestamp(new Date());
    const updated: LeaveRequest = {
      ...leave,
      leaveType: rule.code,
      startDate: patchedStartDate,
      endDate: patchedEndDate,
      days,
      unit: nextUnit,
      reason: patchedReason,
      startTime: isHoursResult ? finalStartTime : undefined,
      endTime: isHoursResult ? finalEndTime : undefined,
      hours: isHoursResult ? hours : undefined,
      editedAt: now,
      editedBy: actor,
    };

    const saved = await googleSheetsService.updateLeaveRequest(id, updated);

    // Si la licencia estaba APPROVED, sincronizar el evento del calendario.
    // Status no cambia por el edit (invariante del service), así que si tenía
    // eventId sigue siendo válido actualizar en lugar de recrear.
    if (leave.status === LeaveStatus.APPROVED) {
      await calendarService.updateEvent(leave.calendarEventId, {
        summary: buildLeaveEventSummary(updated),
        startDate: updated.startDate,
        endDate: updated.endDate,
      });
    }

    logger.info(
      {
        leaveId: id,
        actor,
        role: isHR ? 'hr' : 'owner',
        prevStatus: leave.status,
      },
      'Licencia editada'
    );

    return saved;
  }

  /**
   * Adjunta o reemplaza el link del certificado de una licencia.
   *
   * Solo RR. HH. puede. Permitido en PENDING y APPROVED; rechazado en
   * REJECTED y CANCELLED (ahí la licencia es una dead letter).
   */
  async setCertificate(
    id: string,
    url: string,
    actorEmail: string
  ): Promise<LeaveRequest> {
    if (!this.isHRApprover(actorEmail)) {
      throw new LeaveError(
        LeaveErrorCode.NOT_HR,
        'Solo RR. HH. puede adjuntar certificados'
      );
    }
    const trimmed = (url || '').trim();
    if (!/^https?:\/\/.+/i.test(trimmed)) {
      throw new LeaveError(
        LeaveErrorCode.INVALID_CERTIFICATE_URL,
        'URL de certificado inválida — debe empezar con http:// o https://'
      );
    }

    const leave = await this.getById(id);
    if (!leave) {
      throw new LeaveError(LeaveErrorCode.NOT_FOUND, 'Licencia no encontrada');
    }
    if (
      leave.status === LeaveStatus.CANCELLED ||
      leave.status === LeaveStatus.REJECTED
    ) {
      throw new LeaveError(
        LeaveErrorCode.NOT_PENDING,
        `No se puede adjuntar certificado a una licencia ${leave.status.toLowerCase()}`
      );
    }

    const updated: LeaveRequest = { ...leave, certificateUrl: trimmed };
    return googleSheetsService.updateLeaveRequest(id, updated);
  }
}

export default new LeavesService();
