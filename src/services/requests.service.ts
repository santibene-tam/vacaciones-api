import googleSheetsService from './googleSheets.service';
import calendarService from './calendar.service';
import logger from '../utils/logger';
import {
  HolidayRequest,
  CreateHolidayRequestInput,
  UpdateHolidayRequestInput,
  ApprovalAction,
  RequestStatus,
  ApprovalStatus,
  ApproverInfo,
  CancelErrorCode,
  CancelRequestError,
  EditRequestError,
  EditRequestErrorCode,
} from '../types';
import {
  calculateBusinessDays,
  isValidDateRange,
  formatTimestamp,
  parseDate,
  splitDateRangeByPeriod,
  isDateAfterTodayInBuenosAires,
} from '../utils/dateUtils';

const normalizeEmail = (email: string | undefined | null): string =>
  (email ?? '').trim().toLowerCase();

class RequestsService {
  /**
   * Generate a unique request ID
   */
  private generateRequestId(): string {
    const timestamp = Date.now();
    const random = Math.floor(Math.random() * 1000);
    return `REQ-${timestamp}-${random}`;
  }

  /**
   * Create a new holiday request for an employee
   */
  async createRequest(
    employeeEmail: string,
    input: CreateHolidayRequestInput
  ): Promise<HolidayRequest> {
    // Validate date format and range
    if (!isValidDateRange(input.startDate, input.endDate)) {
      throw new Error(
        'Invalid date range. Ensure dates are in DD/MM/YYYY format and end date is after start date'
      );
    }

    // Validate dates are not in the past
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const startDate = parseDate(input.startDate);

    if (startDate < today) {
      throw new Error('Cannot request holidays in the past');
    }

    // Calculate business days (excluding weekends and holidays)
    const totalDays = calculateBusinessDays(input.startDate, input.endDate);

    if (totalDays <= 0) {
      throw new Error('Request must include at least one business day');
    }

    // Split the request across current and next periods
    const periodSplit = splitDateRangeByPeriod(input.startDate, input.endDate);

    // Check if request spans periods outside current/next
    if (periodSplit.otherPeriodDays > 0) {
      throw new Error(
        'Request contains days outside the current and next holiday periods. Please adjust your request.'
      );
    }

    // Get employee data to fetch approvers and validate available days
    const employee = await googleSheetsService.getEmployeeByEmail(employeeEmail);
    if (!employee) {
      throw new Error('Employee not found');
    }

    // Validate available days for current period
    if (periodSplit.currentPeriodDays > employee.daysRemaining) {
      throw new Error(
        `Insufficient holiday days for current period. Requested: ${periodSplit.currentPeriodDays}, Available: ${employee.daysRemaining}`
      );
    }

    // Validate available days for next period
    if (periodSplit.nextPeriodDays > employee.daysRemainingNextPeriod) {
      throw new Error(
        `Insufficient holiday days for next period. Requested: ${periodSplit.nextPeriodDays}, Available: ${employee.daysRemainingNextPeriod}`
      );
    }

    // Check for overlapping requests
    const existingRequests = await googleSheetsService.getRequestsByEmployee(employeeEmail);
    const hasOverlap = this.checkDateOverlap(input.startDate, input.endDate, existingRequests);

    if (hasOverlap) {
      throw new Error('Request overlaps with an existing request');
    }

    // Build approver chain
    const approvers = this.buildApproverChain(employee);

    if (approvers.length === 0) {
      throw new Error('No approvers configured for this employee');
    }

    // Create the request object
    const now = new Date();
    const request: HolidayRequest = {
      id: this.generateRequestId(),
      employeeEmail: employee.email,
      employeeName: `${employee.firstName} ${employee.lastName}`,
      startDate: input.startDate,
      endDate: input.endDate,
      totalDays,
      currentPeriodDays: periodSplit.currentPeriodDays,
      nextPeriodDays: periodSplit.nextPeriodDays,
      status: RequestStatus.PENDING,
      currentApprover: approvers[0].email, // Start with first approver
      approver1: approvers[0] || { email: '', status: ApprovalStatus.NOT_REQUIRED, date: '' },
      approver2: approvers[1] || { email: '', status: ApprovalStatus.NOT_REQUIRED, date: '' },
      approver3: approvers[2] || { email: '', status: ApprovalStatus.NOT_REQUIRED, date: '' },
      createdAt: formatTimestamp(now),
      updatedAt: formatTimestamp(now),
    };

    // Save to Google Sheets
    const createdRequest = await googleSheetsService.createRequest(request);

    logger.info(
      {
        requestId: request.id,
        employee: employeeEmail,
        totalDays,
        currentPeriodDays: periodSplit.currentPeriodDays,
        nextPeriodDays: periodSplit.nextPeriodDays,
        approvers: approvers.map((a) => a.email),
      },
      'Holiday request created'
    );

    return createdRequest;
  }

  /**
   * Build the approver chain from employee data
   */
  private buildApproverChain(employee: {
    approver1?: string;
    approver2?: string;
    approver3?: string;
  }): ApproverInfo[] {
    const approvers: ApproverInfo[] = [];

    if (employee.approver1) {
      approvers.push({
        email: employee.approver1,
        status: ApprovalStatus.PENDING,
        date: '',
      });
    }

    if (employee.approver2) {
      approvers.push({
        email: employee.approver2,
        status: ApprovalStatus.PENDING,
        date: '',
      });
    }

    if (employee.approver3) {
      approvers.push({
        email: employee.approver3,
        status: ApprovalStatus.PENDING,
        date: '',
      });
    }

    return approvers;
  }

  /**
   * Check if a date range overlaps with existing pending/approved requests
   */
  private checkDateOverlap(
    startDateStr: string,
    endDateStr: string,
    existingRequests: HolidayRequest[]
  ): boolean {
    const requestStart = parseDate(startDateStr);
    const requestEnd = parseDate(endDateStr);

    return existingRequests.some((existing) => {
      // Only check against pending or approved requests.
      // Rejected and Cancelled requests do not block a new one.
      if (
        existing.status === RequestStatus.REJECTED ||
        existing.status === RequestStatus.CANCELLED
      ) {
        return false;
      }

      const existingStart = parseDate(existing.startDate);
      const existingEnd = parseDate(existing.endDate);

      // Check if ranges overlap
      return requestStart <= existingEnd && requestEnd >= existingStart;
    });
  }

  /**
   * Process approval or rejection of a request
   */
  async processApproval(
    requestId: string,
    approverEmail: string,
    action: ApprovalAction
  ): Promise<HolidayRequest> {
    // Get the request
    const request = await googleSheetsService.getRequestById(requestId);
    if (!request) {
      throw new Error('Request not found');
    }

    // Check if request is still pending
    if (request.status !== RequestStatus.PENDING) {
      throw new Error(`Request is already ${request.status.toLowerCase()}`);
    }

    // Verify the user is the current approver
    if (request.currentApprover.toLowerCase() !== approverEmail.toLowerCase()) {
      throw new Error('You are not authorized to approve this request at this stage');
    }

    const now = formatTimestamp(new Date());

    // Handle rejection
    if (action === ApprovalAction.REJECT) {
      request.status = RequestStatus.REJECTED;
      request.currentApprover = '';
      request.updatedAt = now;

      // Update the specific approver's status
      this.updateApproverStatus(request, approverEmail, ApprovalStatus.REJECTED, now);

      await googleSheetsService.updateRequest(requestId, request);

      logger.info({ requestId, approver: approverEmail, action }, 'Holiday request rejected');

      return request;
    }

    // Handle approval
    this.updateApproverStatus(request, approverEmail, ApprovalStatus.APPROVED, now);

    // Determine next approver
    const nextApprover = this.getNextApprover(request, approverEmail);

    if (nextApprover) {
      // Move to next approver
      request.currentApprover = nextApprover;
      request.updatedAt = now;

      await googleSheetsService.updateRequest(requestId, request);

      logger.info(
        { requestId, approver: approverEmail, nextApprover },
        'Request approved, moved to next approver'
      );
    } else {
      // All approvals complete
      request.status = RequestStatus.APPROVED;
      request.currentApprover = '';
      request.updatedAt = now;

      // Publicar en Google Calendar. Fail-open: si no se puede crear el evento
      // (calendar deshabilitado, red caída, etc.) el service devuelve null y
      // la aprobación sigue adelante sin eventId. No bloquea al empleado.
      const eventId = await calendarService.createEvent({
        summary: `Vacaciones ${request.employeeName}`,
        startDate: request.startDate,
        endDate: request.endDate,
        description: `Solicitud ${request.id}\nEmpleado: ${request.employeeEmail}`,
      });
      if (eventId) {
        request.calendarEventId = eventId;
      }

      await googleSheetsService.updateRequest(requestId, request);

      // Update employee's days taken for both periods
      await googleSheetsService.updateEmployeeDaysTaken(
        request.employeeEmail,
        request.currentPeriodDays,
        request.nextPeriodDays
      );

      logger.info(
        {
          requestId,
          approver: approverEmail,
          totalDays: request.totalDays,
          currentPeriodDays: request.currentPeriodDays,
          nextPeriodDays: request.nextPeriodDays,
          calendarEventId: eventId,
        },
        'Request fully approved, employee days updated'
      );
    }

    return request;
  }

  /**
   * Update the status of a specific approver in the request
   */
  private updateApproverStatus(
    request: HolidayRequest,
    approverEmail: string,
    status: ApprovalStatus,
    date: string
  ): void {
    const approverEmailLower = approverEmail.toLowerCase();

    if (request.approver1.email.toLowerCase() === approverEmailLower) {
      request.approver1.status = status;
      request.approver1.date = date;
    } else if (request.approver2.email.toLowerCase() === approverEmailLower) {
      request.approver2.status = status;
      request.approver2.date = date;
    } else if (request.approver3.email.toLowerCase() === approverEmailLower) {
      request.approver3.status = status;
      request.approver3.date = date;
    }
  }

  /**
   * Get the next approver in the chain
   */
  private getNextApprover(request: HolidayRequest, currentApprover: string): string | null {
    const currentApproverLower = currentApprover.toLowerCase();

    // If current approver is approver1, move to approver2 (if exists)
    if (
      request.approver1.email.toLowerCase() === currentApproverLower &&
      request.approver2.email &&
      request.approver2.status === ApprovalStatus.PENDING
    ) {
      return request.approver2.email;
    }

    // If current approver is approver2, move to approver3 (if exists)
    if (
      request.approver2.email.toLowerCase() === currentApproverLower &&
      request.approver3.email &&
      request.approver3.status === ApprovalStatus.PENDING
    ) {
      return request.approver3.email;
    }

    // No more approvers
    return null;
  }

  /**
   * Get all requests (for RRHH)
   */
  async getAllRequests(): Promise<HolidayRequest[]> {
    return googleSheetsService.getAllRequests();
  }

  /**
   * Get requests for a specific employee
   */
  async getRequestsByEmployee(employeeEmail: string): Promise<HolidayRequest[]> {
    return googleSheetsService.getRequestsByEmployee(employeeEmail);
  }

  /**
   * Get pending requests for an approver
   */
  async getPendingRequestsForApprover(approverEmail: string): Promise<HolidayRequest[]> {
    return googleSheetsService.getPendingRequestsForApprover(approverEmail);
  }

  /**
   * Get a specific request by ID
   */
  async getRequestById(requestId: string): Promise<HolidayRequest | null> {
    return googleSheetsService.getRequestById(requestId);
  }

  /**
   * Check if a user can view a specific request
   */
  async canUserViewRequest(userEmail: string, request: HolidayRequest): Promise<boolean> {
    const userEmailLower = userEmail.toLowerCase();

    // Employee can view their own requests
    if (request.employeeEmail.toLowerCase() === userEmailLower) {
      return true;
    }

    // RRHH can view all
    const isRRHH = await googleSheetsService.isRRHH(userEmail);
    if (isRRHH) {
      return true;
    }

    // Approvers can view requests they approve
    const isApprover =
      request.approver1.email.toLowerCase() === userEmailLower ||
      request.approver2.email.toLowerCase() === userEmailLower ||
      request.approver3.email.toLowerCase() === userEmailLower;

    return isApprover;
  }

  /**
   * Returns true if any of the three approver slots has already approved.
   * Used to block the owner from cancelling once someone acted on the chain.
   */
  hasPartialApproval(request: HolidayRequest): boolean {
    return (
      request.approver1.status === ApprovalStatus.APPROVED ||
      request.approver2.status === ApprovalStatus.APPROVED ||
      request.approver3.status === ApprovalStatus.APPROVED
    );
  }

  /**
   * Cancel a holiday request (soft-delete).
   *
   * Rules (evaluated top-down, first failure wins):
   *   1. Request must exist -> NOT_FOUND
   *   2. status must be PENDING -> NOT_PENDING
   *   3. startDate must be strictly in the future in America/Argentina/Buenos_Aires -> ALREADY_STARTED
   *   4. Actor is either the owner, RRHH, or neither:
   *        - RRHH: always allowed (override), even with partial approvals
   *        - Owner without partial approval: allowed
   *        - Owner with partial approval -> HAS_PARTIAL_APPROVAL
   *        - Anyone else -> NOT_OWNER
   *
   * Returns the updated request (status CANCELLED, with cancelledAt/cancelledBy set).
   * Does NOT notify — the controller fires notifications after a successful return.
   */
  async cancelRequest(
    requestId: string,
    actorEmail: string
  ): Promise<HolidayRequest> {
    const request = await googleSheetsService.getRequestById(requestId);

    if (!request) {
      throw new CancelRequestError(CancelErrorCode.NOT_FOUND, 'La solicitud no existe');
    }

    if (request.status !== RequestStatus.PENDING) {
      throw new CancelRequestError(
        CancelErrorCode.NOT_PENDING,
        `La solicitud no está pendiente, su estado es ${request.status}`
      );
    }

    if (!isDateAfterTodayInBuenosAires(request.startDate)) {
      throw new CancelRequestError(
        CancelErrorCode.ALREADY_STARTED,
        'La solicitud ya comenzó; contactá a RRHH'
      );
    }

    const actor = normalizeEmail(actorEmail);
    const owner = normalizeEmail(request.employeeEmail);
    const isOwner = actor === owner;
    const isRRHH = await googleSheetsService.isRRHH(actorEmail);

    if (!isRRHH) {
      if (!isOwner) {
        throw new CancelRequestError(
          CancelErrorCode.NOT_OWNER,
          'No podés cancelar una solicitud que no es tuya'
        );
      }
      if (this.hasPartialApproval(request)) {
        throw new CancelRequestError(
          CancelErrorCode.HAS_PARTIAL_APPROVAL,
          'Un aprobador ya actuó; contactá a RRHH para cancelar'
        );
      }
    }

    const now = formatTimestamp(new Date());
    const cancelled = await googleSheetsService.markRequestAsCancelled(
      requestId,
      actorEmail,
      now
    );

    logger.info(
      {
        requestId,
        actor: actorEmail,
        owner: request.employeeEmail,
        viaRRHH: isRRHH && !isOwner,
      },
      'Holiday request cancelled'
    );

    return cancelled;
  }

  /**
   * Edita una solicitud de vacaciones existente (merge + re-validación completa).
   *
   * Reglas (ver spec `spec-vacaciones-edit.md` §1):
   *  - REJECTED | CANCELLED → `NOT_EDITABLE`.
   *  - APPROVED → solo RR. HH. (`APPROVED_NEEDS_HR` si no).
   *  - PENDING con aprobación parcial → solo RR. HH. (`PARTIAL_APPROVAL_NEEDS_HR`).
   *  - Cualquier otro caso: dueño o RR. HH.
   *  - Dueño bloqueado si la solicitud ya comenzó; RR. HH. bypassa.
   *  - El `status` nunca cambia como efecto directo del edit.
   *  - Si RR. HH. edita una PENDING con aprobación parcial, la cadena se
   *    resetea: approver1/2/3 vuelven a PENDING con date vacía, y
   *    `currentApprover` vuelve al approver1 (snapshot histórico; no re-fetch).
   *  - Validación completa re-corrida sobre el merge (formato, rango, días
   *    hábiles > 0, períodos current/next, saldo con self-exclude, overlap
   *    con self-exclude).
   *  - Si la solicitud era APPROVED y el edit cambia los días, ajusta el
   *    saldo del empleado (delta posiblemente negativo). Si la actualización
   *    del saldo falla, se hace rollback a la fila original.
   */
  async editRequest(
    id: string,
    patch: UpdateHolidayRequestInput,
    actorEmail: string
  ): Promise<HolidayRequest> {
    const request = await googleSheetsService.getRequestById(id);
    if (!request) {
      throw new EditRequestError(
        EditRequestErrorCode.NOT_FOUND,
        'Solicitud no encontrada'
      );
    }

    if (
      request.status === RequestStatus.REJECTED ||
      request.status === RequestStatus.CANCELLED
    ) {
      throw new EditRequestError(
        EditRequestErrorCode.NOT_EDITABLE,
        `No se puede editar una solicitud ${request.status.toLowerCase()}`
      );
    }

    const actor = normalizeEmail(actorEmail);
    const owner = normalizeEmail(request.employeeEmail);
    const isOwner = actor === owner;
    const isRRHH = await googleSheetsService.isRRHH(actorEmail);

    // APPROVED → solo RR. HH.
    if (request.status === RequestStatus.APPROVED && !isRRHH) {
      throw new EditRequestError(
        EditRequestErrorCode.APPROVED_NEEDS_HR,
        'Las vacaciones aprobadas solo las puede editar RR. HH.'
      );
    }
    // PENDING con aprobación parcial → solo RR. HH.
    if (
      request.status === RequestStatus.PENDING &&
      this.hasPartialApproval(request) &&
      !isRRHH
    ) {
      throw new EditRequestError(
        EditRequestErrorCode.PARTIAL_APPROVAL_NEEDS_HR,
        'Un aprobador ya actuó; contactá a RR. HH. para editar'
      );
    }
    if (!isOwner && !isRRHH) {
      throw new EditRequestError(
        EditRequestErrorCode.NOT_OWNER,
        'No podés editar una solicitud que no es tuya'
      );
    }
    // Dueño no puede editar una ya iniciada; RR. HH. sí.
    if (!isRRHH && !isDateAfterTodayInBuenosAires(request.startDate)) {
      throw new EditRequestError(
        EditRequestErrorCode.ALREADY_STARTED,
        'La solicitud ya comenzó; contactá a RR. HH.'
      );
    }

    // --- Merge ---
    const nextStart = patch.startDate ?? request.startDate;
    const nextEnd = patch.endDate ?? request.endDate;

    // --- Validación estructural ---
    if (!isValidDateRange(nextStart, nextEnd)) {
      throw new EditRequestError(
        EditRequestErrorCode.INVALID_DATE_RANGE,
        'Fechas en DD/MM/YYYY; endDate >= startDate'
      );
    }

    // Solo el dueño está sujeto a "no en el pasado" sobre el nuevo rango.
    // RR. HH. puede cargar fechas en el pasado (correcciones retroactivas).
    if (!isRRHH) {
      const today = new Date();
      today.setHours(0, 0, 0, 0);
      if (parseDate(nextStart) < today) {
        throw new EditRequestError(
          EditRequestErrorCode.INVALID_DATE_RANGE,
          'No podés mover la solicitud al pasado'
        );
      }
    }

    const totalDays = calculateBusinessDays(nextStart, nextEnd);
    if (totalDays <= 0) {
      throw new EditRequestError(
        EditRequestErrorCode.INVALID_DATE_RANGE,
        'La solicitud debe incluir al menos un día hábil'
      );
    }

    const split = splitDateRangeByPeriod(nextStart, nextEnd);
    if (split.otherPeriodDays > 0) {
      throw new EditRequestError(
        EditRequestErrorCode.OUT_OF_PERIODS,
        'Las fechas caen fuera del período actual y el próximo'
      );
    }

    // --- Saldo del empleado con self-exclude ---
    const employee = await googleSheetsService.getEmployeeByEmail(request.employeeEmail);
    if (!employee) {
      throw new Error('Employee not found');
    }

    // Si esta misma solicitud está APPROVED, sus días ya están sumados a
    // daysTaken. Para evaluar disponibilidad, los "liberamos" temporalmente.
    const liberatedCurrent =
      request.status === RequestStatus.APPROVED ? request.currentPeriodDays : 0;
    const liberatedNext =
      request.status === RequestStatus.APPROVED ? request.nextPeriodDays : 0;
    const availableCurrent = employee.daysRemaining + liberatedCurrent;
    const availableNext = employee.daysRemainingNextPeriod + liberatedNext;

    if (split.currentPeriodDays > availableCurrent) {
      throw new EditRequestError(
        EditRequestErrorCode.INSUFFICIENT_DAYS_CURRENT,
        `Días insuficientes en período actual. Solicitado: ${split.currentPeriodDays}, disponible: ${availableCurrent}`
      );
    }
    if (split.nextPeriodDays > availableNext) {
      throw new EditRequestError(
        EditRequestErrorCode.INSUFFICIENT_DAYS_NEXT,
        `Días insuficientes en próximo período. Solicitado: ${split.nextPeriodDays}, disponible: ${availableNext}`
      );
    }

    // --- Overlap con self-exclude ---
    const existing = await googleSheetsService.getRequestsByEmployee(request.employeeEmail);
    const others = existing.filter((r) => r.id !== id);
    if (this.checkDateOverlap(nextStart, nextEnd, others)) {
      throw new EditRequestError(
        EditRequestErrorCode.OVERLAP,
        'La solicitud se solapa con otra pendiente o aprobada'
      );
    }

    // --- Detectar cambios reales ---
    const didChange =
      nextStart !== request.startDate ||
      nextEnd !== request.endDate ||
      totalDays !== request.totalDays ||
      split.currentPeriodDays !== request.currentPeriodDays ||
      split.nextPeriodDays !== request.nextPeriodDays;

    if (!didChange) {
      throw new EditRequestError(
        EditRequestErrorCode.NO_FIELDS_TO_UPDATE,
        'No hay cambios para aplicar'
      );
    }

    const now = formatTimestamp(new Date());

    // --- Reset de cadena si RR. HH. editó una PENDING con aprobación parcial ---
    const needsChainReset =
      request.status === RequestStatus.PENDING &&
      this.hasPartialApproval(request) &&
      isRRHH;

    const nextApprover1: ApproverInfo = needsChainReset
      ? { ...request.approver1, status: ApprovalStatus.PENDING, date: '' }
      : request.approver1;
    const nextApprover2: ApproverInfo = needsChainReset
      ? {
          ...request.approver2,
          status: request.approver2.email
            ? ApprovalStatus.PENDING
            : ApprovalStatus.NOT_REQUIRED,
          date: '',
        }
      : request.approver2;
    const nextApprover3: ApproverInfo = needsChainReset
      ? {
          ...request.approver3,
          status: request.approver3.email
            ? ApprovalStatus.PENDING
            : ApprovalStatus.NOT_REQUIRED,
          date: '',
        }
      : request.approver3;
    const nextCurrentApprover = needsChainReset
      ? nextApprover1.email
      : request.currentApprover;

    const updated: HolidayRequest = {
      ...request,
      startDate: nextStart,
      endDate: nextEnd,
      totalDays,
      currentPeriodDays: split.currentPeriodDays,
      nextPeriodDays: split.nextPeriodDays,
      currentApprover: nextCurrentApprover,
      approver1: nextApprover1,
      approver2: nextApprover2,
      approver3: nextApprover3,
      updatedAt: now,
      editedAt: now,
      editedBy: actor,
    };

    // --- Escritura atómica (snapshot + rollback on balance failure) ---
    // Orden: 1) escribir la fila con nuevas fechas, 2) ajustar saldo si APPROVED.
    // Si el saldo falla, restaurar la fila vieja y propagar el error.
    // `request` ya es el snapshot previo; lo usamos como fallback.
    const saved = await googleSheetsService.updateRequest(id, updated);

    if (request.status === RequestStatus.APPROVED) {
      const deltaCurrent = split.currentPeriodDays - request.currentPeriodDays;
      const deltaNext = split.nextPeriodDays - request.nextPeriodDays;
      if (deltaCurrent !== 0 || deltaNext !== 0) {
        try {
          await googleSheetsService.updateEmployeeDaysTaken(
            request.employeeEmail,
            deltaCurrent,
            deltaNext
          );
        } catch (balanceError) {
          // Rollback: volver a escribir la fila original.
          try {
            await googleSheetsService.updateRequest(id, request);
            logger.warn(
              { requestId: id, actor, balanceError },
              'Edit rolled back: balance update failed, request row restored'
            );
          } catch (rollbackError) {
            logger.error(
              { requestId: id, actor, balanceError, rollbackError },
              'CRITICAL: edit applied but balance failed AND rollback failed. Sheet is inconsistent.'
            );
          }
          throw balanceError;
        }
      }

      // Sincronizar el evento del calendario con las nuevas fechas.
      // Fail-open: si falla, se loguea y sigue. La fila de Sheets ya está
      // consistente; el evento puede quedar desactualizado puntualmente.
      await calendarService.updateEvent(request.calendarEventId, {
        startDate: nextStart,
        endDate: nextEnd,
      });
    }

    logger.info(
      {
        requestId: id,
        actor,
        role: isRRHH ? 'rrhh' : 'owner',
        prevStatus: request.status,
        resetChain: needsChainReset,
        wasApproved: request.status === RequestStatus.APPROVED,
      },
      'Holiday request edited'
    );

    return saved;
  }
}

export default new RequestsService();
