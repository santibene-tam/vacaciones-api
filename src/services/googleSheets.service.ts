import { google } from 'googleapis';
import config from '../config';
import logger from '../utils/logger';
import {
  EmployeeHoliday,
  HolidayRequest,
  ApprovalStatus,
  RequestStatus,
  LeaveRequest,
  LeaveStatus,
  LeaveType,
  LeaveUnit,
} from '../types';

class GoogleSheetsService {
  private sheets;

  constructor() {
    // Authenticate using service account with read/write access
    const auth = new google.auth.GoogleAuth({
      keyFile: config.googleServiceAccountKeyPath,
      scopes: [
        'https://www.googleapis.com/auth/spreadsheets',
        'https://www.googleapis.com/auth/calendar.events',
      ],
    });

    this.sheets = google.sheets({ version: 'v4', auth });
  }

  /**
   * Fetch all employee holiday data from the Google Sheet
   */
  async getEmployeesData(): Promise<EmployeeHoliday[]> {
    try {
      const range = `${config.googleSheetsTabName}!A2:O`; // Skip header row, columns A-O

      const response = await this.sheets.spreadsheets.values.get({
        spreadsheetId: config.googleSheetsId,
        range,
      });

      const rows = response.data.values;

      if (!rows || rows.length === 0) {
        logger.warn('No data found in Google Sheets');
        return [];
      }

      const employees: EmployeeHoliday[] = rows.map((row) => ({
        email: row[0] || '',
        emailRaw: row[1] || '',
        lastName: row[2] || '',
        firstName: row[3] || '',
        startDate: row[4] || '',
        carriedOverDays: parseFloat(row[5]) || 0,
        correspondingDays: parseFloat(row[6]) || 0,
        daysTaken: parseFloat(row[7]) || 0,
        daysRemaining: parseFloat(row[8]) || 0,
        correspondingDaysNextPeriod: parseFloat(row[9]) || 0,
        daysTakenNextPeriod: parseFloat(row[10]) || 0,
        daysRemainingNextPeriod: parseFloat(row[11]) || 0,
        approver1: row[12] || '',
        approver2: row[13] || '',
        approver3: row[14] || '',
      }));

      logger.info({ count: employees.length }, 'Fetched employee data from Google Sheets');
      return employees;
    } catch (error) {
      logger.error({ error }, 'Error fetching data from Google Sheets');
      throw error;
    }
  }

  /**
   * Get holiday data for a specific employee by email
   */
  async getEmployeeByEmail(email: string): Promise<EmployeeHoliday | null> {
    const employees = await this.getEmployeesData();
    const employee = employees.find((emp) => emp.email.toLowerCase() === email.toLowerCase());

    return employee || null;
  }

  /**
   * Get employees that a user is authorized to approve for
   */
  async getEmployeesForApprover(approverEmail: string): Promise<EmployeeHoliday[]> {
    const employees = await this.getEmployeesData();
    const approverEmailLower = approverEmail.toLowerCase();

    return employees.filter(
      (emp) =>
        emp.approver1.toLowerCase() === approverEmailLower ||
        emp.approver2.toLowerCase() === approverEmailLower ||
        emp.approver3.toLowerCase() === approverEmailLower
    );
  }

  /**
   * Check if a user is RRHH (approver3 === 'RRHH' in any row)
   */
  async isRRHH(email: string): Promise<boolean> {
    // Fuente canónica: env var HR_APPROVER_EMAILS. Es la misma lista que usan
    // los endpoints de licencias, así que todo el admin surface queda alineado
    // a una sola config.
    const normalized = email.trim().toLowerCase();
    if (config.hrApproverEmails.includes(normalized)) return true;

    // Legacy: algunos deployments marcan RR. HH. en la pestaña Empleados con
    // approver3 === "RRHH" literal. Lo preservamos para no romper esos sheets.
    const employee = await this.getEmployeeByEmail(email);
    if (!employee) return false;
    return employee.approver3?.toUpperCase() === 'RRHH';
  }

  // ==================== HOLIDAY REQUESTS METHODS ====================

  /**
   * Parse a row from the Solicitudes sheet into a HolidayRequest object.
   *
   * Columnas (A–Z):
   *  - V/W (21/22): cancelledAt / cancelledBy — soft-cancel (ya existente).
   *  - X/Y (23/24): editedAt / editedBy — nullable.
   *  - Z   (25):    calendarEventId — ID del evento en Google Calendar
   *                 creado al aprobarse. Filas viejas sin esta columna
   *                 quedan con undefined.
   */
  private parseRequestRow(row: string[]): HolidayRequest {
    return {
      id: row[0] || '',
      employeeEmail: row[1] || '',
      employeeName: row[2] || '',
      startDate: row[3] || '',
      endDate: row[4] || '',
      totalDays: parseFloat(row[5]) || 0,
      currentPeriodDays: parseFloat(row[6]) || 0,
      nextPeriodDays: parseFloat(row[7]) || 0,
      status: (row[8] || 'PENDING') as RequestStatus,
      currentApprover: row[9] || '',
      approver1: {
        email: row[10] || '',
        status: (row[11] || 'PENDING') as ApprovalStatus,
        date: row[12] || '',
      },
      approver2: {
        email: row[13] || '',
        status: (row[14] || 'NOT_REQUIRED') as ApprovalStatus,
        date: row[15] || '',
      },
      approver3: {
        email: row[16] || '',
        status: (row[17] || 'NOT_REQUIRED') as ApprovalStatus,
        date: row[18] || '',
      },
      createdAt: row[19] || '',
      updatedAt: row[20] || '',
      cancelledAt: row[21] || undefined,
      cancelledBy: row[22] || undefined,
      editedAt: row[23] || undefined,
      editedBy: row[24] || undefined,
      calendarEventId: row[25] || undefined,
    };
  }

  /**
   * Convert a HolidayRequest object to a row array for the sheet (A–Z).
   */
  private requestToRow(request: HolidayRequest): (string | number)[] {
    return [
      request.id,
      request.employeeEmail,
      request.employeeName,
      request.startDate,
      request.endDate,
      request.totalDays,
      request.currentPeriodDays,
      request.nextPeriodDays,
      request.status,
      request.currentApprover,
      request.approver1.email,
      request.approver1.status,
      request.approver1.date,
      request.approver2.email,
      request.approver2.status,
      request.approver2.date,
      request.approver3.email,
      request.approver3.status,
      request.approver3.date,
      request.createdAt,
      request.updatedAt,
      request.cancelledAt || '',
      request.cancelledBy || '',
      request.editedAt || '',
      request.editedBy || '',
      request.calendarEventId || '',
    ];
  }

  /**
   * Fetch all holiday requests from the Solicitudes sheet
   */
  async getAllRequests(): Promise<HolidayRequest[]> {
    try {
      const range = `${config.googleRequestsTabName}!A2:Z`; // Skip header; A–Z incluye calendarEventId

      const response = await this.sheets.spreadsheets.values.get({
        spreadsheetId: config.googleSheetsId,
        range,
      });

      const rows = response.data.values;

      if (!rows || rows.length === 0) {
        logger.info('No requests found in Google Sheets');
        return [];
      }

      const requests = rows.map((row) => this.parseRequestRow(row));
      logger.info({ count: requests.length }, 'Fetched holiday requests from Google Sheets');
      return requests;
    } catch (error) {
      logger.error({ error }, 'Error fetching requests from Google Sheets');
      throw error;
    }
  }

  /**
   * Get a specific request by ID
   */
  async getRequestById(requestId: string): Promise<HolidayRequest | null> {
    const requests = await this.getAllRequests();
    return requests.find((req) => req.id === requestId) || null;
  }

  /**
   * Get all requests for a specific employee
   */
  async getRequestsByEmployee(employeeEmail: string): Promise<HolidayRequest[]> {
    const requests = await this.getAllRequests();
    return requests.filter(
      (req) => req.employeeEmail.toLowerCase() === employeeEmail.toLowerCase()
    );
  }

  /**
   * Get pending requests where the user is the current approver
   */
  async getPendingRequestsForApprover(approverEmail: string): Promise<HolidayRequest[]> {
    const requests = await this.getAllRequests();
    return requests.filter(
      (req) =>
        req.status === RequestStatus.PENDING &&
        req.currentApprover.toLowerCase() === approverEmail.toLowerCase()
    );
  }

  /**
   * Create a new holiday request
   */
  async createRequest(request: HolidayRequest): Promise<HolidayRequest> {
    try {
      const range = `${config.googleRequestsTabName}!A:Z`;
      const row = this.requestToRow(request);

      await this.sheets.spreadsheets.values.append({
        spreadsheetId: config.googleSheetsId,
        range,
        valueInputOption: 'RAW',
        requestBody: {
          values: [row],
        },
      });

      logger.info(
        { requestId: request.id, employee: request.employeeEmail },
        'Created new holiday request'
      );
      return request;
    } catch (error) {
      logger.error({ error, requestId: request.id }, 'Error creating holiday request');
      throw error;
    }
  }

  /**
   * Update an existing holiday request
   */
  async updateRequest(requestId: string, updatedRequest: HolidayRequest): Promise<HolidayRequest> {
    try {
      // First, find the row number of the request
      const requests = await this.getAllRequests();
      const rowIndex = requests.findIndex((req) => req.id === requestId);

      if (rowIndex === -1) {
        throw new Error(`Request with ID ${requestId} not found`);
      }

      // Row index + 2 (1 for header, 1 for 0-based to 1-based)
      const rowNumber = rowIndex + 2;
      const range = `${config.googleRequestsTabName}!A${rowNumber}:Z${rowNumber}`;
      const row = this.requestToRow(updatedRequest);

      await this.sheets.spreadsheets.values.update({
        spreadsheetId: config.googleSheetsId,
        range,
        valueInputOption: 'RAW',
        requestBody: {
          values: [row],
        },
      });

      logger.info({ requestId, rowNumber }, 'Updated holiday request');
      return updatedRequest;
    } catch (error) {
      logger.error({ error, requestId }, 'Error updating holiday request');
      throw error;
    }
  }

  /**
   * Update employee's days taken after a request is approved OR edited.
   *
   * Los deltas pueden ser **negativos** cuando se edita una solicitud APPROVED
   * y baja la cantidad de días (p.ej. 10 → 5 días descuenta −5 del daysTaken
   * y suma 5 al daysRemaining). No se hace clamping a 0: el llamador debe
   * haber validado el saldo (via self-exclude) antes de invocar esto.
   *
   * @param employeeEmail - Employee's email
   * @param currentPeriodDays - Delta a sumar al período actual (puede ser < 0)
   * @param nextPeriodDays - Delta a sumar al período siguiente (puede ser < 0)
   */
  async updateEmployeeDaysTaken(
    employeeEmail: string,
    currentPeriodDays: number,
    nextPeriodDays: number
  ): Promise<void> {
    try {
      const employees = await this.getEmployeesData();
      const employeeIndex = employees.findIndex(
        (emp) => emp.email.toLowerCase() === employeeEmail.toLowerCase()
      );

      if (employeeIndex === -1) {
        throw new Error(`Employee with email ${employeeEmail} not found`);
      }

      const employee = employees[employeeIndex];

      // Calculate new values for current period
      const newDaysTaken = employee.daysTaken + currentPeriodDays;
      const newDaysRemaining = employee.daysRemaining - currentPeriodDays;

      // Calculate new values for next period
      const newDaysTakenNextPeriod = employee.daysTakenNextPeriod + nextPeriodDays;
      const newDaysRemainingNextPeriod = employee.daysRemainingNextPeriod - nextPeriodDays;

      // Defensivo: si algún saldo quedaría negativo, logueamos. No bloqueamos
      // (el caller es responsable de validar el saldo con self-exclude antes
      // de invocar esto); esto permite que RR. HH. corrija manualmente.
      if (
        newDaysTaken < 0 ||
        newDaysRemaining < 0 ||
        newDaysTakenNextPeriod < 0 ||
        newDaysRemainingNextPeriod < 0
      ) {
        logger.warn(
          {
            employeeEmail,
            currentPeriodDays,
            nextPeriodDays,
            newDaysTaken,
            newDaysRemaining,
            newDaysTakenNextPeriod,
            newDaysRemainingNextPeriod,
          },
          'updateEmployeeDaysTaken produjo un saldo negativo — revisar invariantes del caller'
        );
      }

      // Row number (+ 2 for header and 0-based index)
      const rowNumber = employeeIndex + 2;

      // Update columns H-I (current period: daysTaken, daysRemaining)
      // and K-L (next period: daysTakenNextPeriod, daysRemainingNextPeriod)
      // Note: We skip column J (correspondingDaysNextPeriod) as it should not change
      const updates = [
        {
          range: `${config.googleSheetsTabName}!H${rowNumber}:I${rowNumber}`,
          values: [[newDaysTaken, newDaysRemaining]],
        },
        {
          range: `${config.googleSheetsTabName}!K${rowNumber}:L${rowNumber}`,
          values: [[newDaysTakenNextPeriod, newDaysRemainingNextPeriod]],
        },
      ];

      await this.sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: config.googleSheetsId,
        requestBody: {
          data: updates,
          valueInputOption: 'RAW',
        },
      });

      logger.info(
        {
          employeeEmail,
          currentPeriodDays,
          nextPeriodDays,
          newDaysTaken,
          newDaysRemaining,
          newDaysTakenNextPeriod,
          newDaysRemainingNextPeriod,
        },
        'Updated employee days taken for both periods'
      );
    } catch (error) {
      logger.error(
        { error, employeeEmail, currentPeriodDays, nextPeriodDays },
        'Error updating employee days'
      );
      throw error;
    }
  }

  /**
   * Soft-cancel a holiday request: updates status, timestamps and cancellation fields
   * on the existing row (no row deletion). Keeps approver1/2/3 history intact for audit.
   */
  async markRequestAsCancelled(
    requestId: string,
    cancelledBy: string,
    cancelledAt: string
  ): Promise<HolidayRequest> {
    const existing = await this.getRequestById(requestId);
    if (!existing) {
      throw new Error(`Request with ID ${requestId} not found`);
    }

    const updated: HolidayRequest = {
      ...existing,
      status: RequestStatus.CANCELLED,
      currentApprover: '',
      updatedAt: cancelledAt,
      cancelledAt,
      cancelledBy,
    };

    return this.updateRequest(requestId, updated);
  }

  // ==================== FERIADOS METHODS ====================

  /**
   * Fetch feriados (festive days) for a specific year
   * Reads from a sheet tab named "Feriados {year}"
   * Expected format:
   * - Column A: Date (YYYY-MM-DD)
   * - Column B: Description
   */
  async getFeriadosForYear(year: number): Promise<Array<{ year: number; date: string; description: string }>> {
    try {
      const tabName = `Feriados ${year}`;
      const range = `${tabName}!A2:B`; // Skip header row

      const response = await this.sheets.spreadsheets.values.get({
        spreadsheetId: config.googleSheetsId,
        range,
      });

      const rows = response.data.values;

      if (!rows || rows.length === 0) {
        logger.warn({ year }, `No feriados found for year ${year}`);
        return [];
      }

      const feriados = rows
        .filter((row) => row[0]) // Filter out empty rows
        .map((row) => ({
          year,
          date: row[0] || '',
          description: row[1] || '',
        }));

      logger.info({ year, count: feriados.length }, `Fetched feriados for year ${year}`);
      return feriados;
    } catch (error) {
      // If sheet doesn't exist, log a warning instead of error and return empty array
      const errorCode = (error as any).code || (error as any).status;
      const errorMessage = (error as any).message || '';

      // Handle common errors for missing sheet tabs
      if (
        errorCode === 400 ||
        errorCode === 404 ||
        errorMessage.includes('Unable to parse range') ||
        errorMessage.includes('not found')
      ) {
        logger.warn({ year }, `Feriados sheet for year ${year} not found - skipping`);
        return [];
      }

      // For other errors, log but don't throw to prevent server startup failure
      logger.error({ error, year }, `Error fetching feriados for year ${year} - skipping this year`);
      return [];
    }
  }

  /**
   * Fetch feriados for multiple years
   * @param yearRange - Number of years before and after current year to fetch
   * @returns Array of feriados from all requested years
   */
  async getAllFeriados(yearRange: number = 2): Promise<Array<{ year: number; date: string; description: string }>> {
    const currentYear = new Date().getFullYear();
    const years: number[] = [];

    // Generate array of years to fetch
    for (let i = -yearRange; i <= yearRange; i++) {
      years.push(currentYear + i);
    }

    // Fetch feriados for all years in parallel
    // Use Promise.allSettled to continue even if some years fail
    const feriadosPromises = years.map((year) => this.getFeriadosForYear(year));
    const results = await Promise.allSettled(feriadosPromises);

    // Extract successful results
    const allFeriados = results
      .filter((result) => result.status === 'fulfilled')
      .flatMap((result) => (result as PromiseFulfilledResult<Array<{ year: number; date: string; description: string }>>).value);

    const successCount = results.filter((r) => r.status === 'fulfilled').length;
    const failureCount = results.filter((r) => r.status === 'rejected').length;

    logger.info(
      { yearRange, totalCount: allFeriados.length, years, successCount, failureCount },
      'Fetched all feriados'
    );

    return allFeriados;
  }

  // ==================== LEAVES METHODS ====================

  /**
   * Parsea una fila de la pestaña Solicitudes_Licencias (columnas A–Y).
   *
   * - Columna S (createdBy): fallback al employeeEmail en registros viejos sin
   *   esa columna, para que las licencias previas al feature sigan mostrándose
   *   como "pedida por el empleado".
   * - Columnas T/U/V (startTime/endTime/hours): solo para ausencias por horas
   *   (unit === 'horas'). En registros por día quedan vacíos; aquí se omiten
   *   del objeto para no poblar campos opcionales con strings vacíos.
   * - Columnas W/X (editedAt/editedBy): nullable.
   * - Columna Y (calendarEventId): ID del evento publicado en Google Calendar
   *   al pasar a APPROVED. Undefined en filas viejas o licencias no APPROVED.
   */
  private parseLeaveRow(row: string[]): LeaveRequest {
    const employeeEmail = row[2] || '';
    const unit = (row[8] || 'corridos') as LeaveUnit;
    const startTimeCell = row[19] || '';
    const endTimeCell = row[20] || '';
    const hoursCell = row[21];

    const isHours = unit === 'horas';
    const hoursValue =
      hoursCell !== undefined && hoursCell !== ''
        ? parseFloat(hoursCell)
        : undefined;

    return {
      id: row[0] || '',
      createdAt: row[1] || '',
      employeeEmail,
      employeeName: row[3] || '',
      leaveType: (row[4] || '') as LeaveType,
      startDate: row[5] || '',
      endDate: row[6] || '',
      days: parseFloat(row[7]) || 0,
      unit,
      reason: row[9] || undefined,
      certificateUrl: row[10] || undefined,
      status: (row[11] || 'PENDING') as LeaveStatus,
      hrApproverEmail: row[12] || undefined,
      decidedAt: row[13] || undefined,
      rejectionReason: row[14] || undefined,
      cancelledAt: row[15] || undefined,
      cancelledBy: row[16] || undefined,
      source: ((row[17] || 'api') as LeaveRequest['source']),
      createdBy: row[18] || employeeEmail,
      ...(isHours && {
        startTime: startTimeCell || undefined,
        endTime: endTimeCell || undefined,
        hours: !isNaN(hoursValue ?? NaN) ? hoursValue : undefined,
      }),
      editedAt: row[22] || undefined,
      editedBy: row[23] || undefined,
      calendarEventId: row[24] || undefined,
    };
  }

  /**
   * Serializa un LeaveRequest a fila de la hoja (A–Y).
   */
  private leaveToRow(leave: LeaveRequest): (string | number)[] {
    return [
      leave.id,
      leave.createdAt,
      leave.employeeEmail,
      leave.employeeName,
      leave.leaveType,
      leave.startDate,
      leave.endDate,
      leave.days,
      leave.unit,
      leave.reason || '',
      leave.certificateUrl || '',
      leave.status,
      leave.hrApproverEmail || '',
      leave.decidedAt || '',
      leave.rejectionReason || '',
      leave.cancelledAt || '',
      leave.cancelledBy || '',
      leave.source,
      leave.createdBy || leave.employeeEmail,
      leave.startTime || '',
      leave.endTime || '',
      leave.hours !== undefined ? leave.hours : '',
      leave.editedAt || '',
      leave.editedBy || '',
      leave.calendarEventId || '',
    ];
  }

  async getAllLeaveRequests(): Promise<LeaveRequest[]> {
    try {
      const range = `${config.googleLeavesTabName}!A2:Y`;
      const response = await this.sheets.spreadsheets.values.get({
        spreadsheetId: config.googleSheetsId,
        range,
      });
      const rows = response.data.values;
      if (!rows || rows.length === 0) {
        return [];
      }
      const leaves = rows.map((row) => this.parseLeaveRow(row));
      logger.info({ count: leaves.length }, 'Fetched leave requests from Google Sheets');
      return leaves;
    } catch (error: any) {
      // Si la pestaña no existe todavía, devolver vacío y loguear warning.
      const errorCode = error?.code || error?.status;
      const errorMessage = error?.message || '';
      if (
        errorCode === 400 ||
        errorCode === 404 ||
        errorMessage.includes('Unable to parse range') ||
        errorMessage.includes('not found')
      ) {
        logger.warn(
          { tab: config.googleLeavesTabName },
          'Leaves tab not found — creála en la planilla; devuelvo vacío'
        );
        return [];
      }
      logger.error({ error }, 'Error fetching leaves from Google Sheets');
      throw error;
    }
  }

  async getLeaveRequestById(id: string): Promise<LeaveRequest | null> {
    const all = await this.getAllLeaveRequests();
    return all.find((l) => l.id === id) || null;
  }

  async getLeaveRequestsByEmployee(employeeEmail: string): Promise<LeaveRequest[]> {
    const all = await this.getAllLeaveRequests();
    return all.filter((l) => l.employeeEmail.toLowerCase() === employeeEmail.toLowerCase());
  }

  async createLeaveRequest(leave: LeaveRequest): Promise<LeaveRequest> {
    try {
      const range = `${config.googleLeavesTabName}!A:Y`;
      const row = this.leaveToRow(leave);
      await this.sheets.spreadsheets.values.append({
        spreadsheetId: config.googleSheetsId,
        range,
        valueInputOption: 'RAW',
        requestBody: { values: [row] },
      });
      logger.info({ leaveId: leave.id, employee: leave.employeeEmail }, 'Leave request created');
      return leave;
    } catch (error) {
      logger.error({ error, leaveId: leave.id }, 'Error creating leave request');
      throw error;
    }
  }

  async updateLeaveRequest(id: string, updated: LeaveRequest): Promise<LeaveRequest> {
    try {
      const all = await this.getAllLeaveRequests();
      const rowIndex = all.findIndex((l) => l.id === id);
      if (rowIndex === -1) {
        throw new Error(`Leave request ${id} not found`);
      }
      const rowNumber = rowIndex + 2;
      const range = `${config.googleLeavesTabName}!A${rowNumber}:Y${rowNumber}`;
      const row = this.leaveToRow(updated);
      await this.sheets.spreadsheets.values.update({
        spreadsheetId: config.googleSheetsId,
        range,
        valueInputOption: 'RAW',
        requestBody: { values: [row] },
      });
      logger.info({ leaveId: id, rowNumber }, 'Updated leave request');
      return updated;
    } catch (error) {
      logger.error({ error, leaveId: id }, 'Error updating leave request');
      throw error;
    }
  }
}

export default new GoogleSheetsService();
