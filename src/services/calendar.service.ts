import { google, calendar_v3 } from 'googleapis';
import config from '../config';
import logger from '../utils/logger';
import { parseDate } from '../utils/dateUtils';

/**
 * Publica eventos de vacaciones y licencias en el calendario compartido del
 * equipo (`config.googleCalendarId`). El calendario debe estar compartido con
 * la Service Account del backend con permiso "Hacer cambios en los eventos".
 *
 * Diseño fail-open: si la publicación falla (calendar deshabilitado, token
 * inválido, red caída), se loguea y se devuelve `null`. NUNCA se re-tira la
 * excepción — una aprobación nunca debe quedar rota porque Google Calendar
 * hipó. El `eventId` se guarda en la fila de Sheets; si vino `null`, el
 * evento quedará sin reflejar y se puede re-crear manualmente.
 *
 * Todos los eventos se crean como **all-day**. Google Calendar usa end
 * exclusivo para all-day: para cubrir del 15 al 20 inclusive, `end.date` es
 * el 21. `toAllDayEnd` se encarga de la suma.
 */

interface CreateEventInput {
  /** Título del evento, p.ej. "Vacaciones Luis Argañaraz". */
  summary: string;
  /** Fecha de inicio en DD/MM/YYYY (formato interno del sistema). */
  startDate: string;
  /** Fecha de fin en DD/MM/YYYY, inclusive. */
  endDate: string;
  /** Descripción opcional (requestId, aprobadores, etc.). */
  description?: string;
}

interface UpdateEventInput {
  summary?: string;
  startDate?: string;
  endDate?: string;
  description?: string;
}

class CalendarService {
  private calendar: calendar_v3.Calendar;

  constructor() {
    const auth = new google.auth.GoogleAuth({
      keyFile: config.googleServiceAccountKeyPath,
      scopes: ['https://www.googleapis.com/auth/calendar.events'],
    });
    this.calendar = google.calendar({ version: 'v3', auth });
  }

  private isEnabled(): boolean {
    return !!config.googleCalendarId;
  }

  /** DD/MM/YYYY → YYYY-MM-DD. */
  private toISODate(ddmmyyyy: string): string {
    const d = parseDate(ddmmyyyy);
    const year = d.getFullYear();
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }

  /** end inclusivo DD/MM/YYYY → end exclusivo YYYY-MM-DD (día siguiente). */
  private toAllDayEnd(ddmmyyyy: string): string {
    const d = parseDate(ddmmyyyy);
    d.setDate(d.getDate() + 1);
    const year = d.getFullYear();
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }

  /**
   * Crea un evento all-day. Devuelve el `eventId` o `null` si está
   * deshabilitado o si la llamada falló.
   */
  async createEvent(input: CreateEventInput): Promise<string | null> {
    if (!this.isEnabled()) {
      logger.warn({ summary: input.summary }, 'Calendar deshabilitado (GOOGLE_CALENDAR_ID vacío) — no se publica evento');
      return null;
    }

    try {
      const res = await this.calendar.events.insert({
        calendarId: config.googleCalendarId,
        requestBody: {
          summary: input.summary,
          description: input.description,
          start: { date: this.toISODate(input.startDate) },
          end: { date: this.toAllDayEnd(input.endDate) },
        },
      });

      const eventId = res.data.id || null;
      logger.info(
        { eventId, summary: input.summary, start: input.startDate, end: input.endDate },
        'Evento creado en Google Calendar'
      );
      return eventId;
    } catch (error) {
      logger.error(
        { error, summary: input.summary },
        'Error creando evento en Google Calendar — se continúa sin bloquear el flujo'
      );
      return null;
    }
  }

  /**
   * Actualiza campos de un evento existente. No-op si falta eventId.
   * Fail-open igual que createEvent.
   */
  async updateEvent(eventId: string | undefined, patch: UpdateEventInput): Promise<void> {
    if (!this.isEnabled() || !eventId) return;

    try {
      const body: calendar_v3.Schema$Event = {};
      if (patch.summary !== undefined) body.summary = patch.summary;
      if (patch.description !== undefined) body.description = patch.description;
      if (patch.startDate) body.start = { date: this.toISODate(patch.startDate) };
      if (patch.endDate) body.end = { date: this.toAllDayEnd(patch.endDate) };

      await this.calendar.events.patch({
        calendarId: config.googleCalendarId,
        eventId,
        requestBody: body,
      });

      logger.info({ eventId }, 'Evento actualizado en Google Calendar');
    } catch (error) {
      logger.error({ error, eventId }, 'Error actualizando evento en Google Calendar');
    }
  }

  /**
   * Borra un evento. No-op si falta eventId. Fail-open.
   * Si Google devuelve 404/410 (ya borrado), se traga el error silenciosamente.
   */
  async deleteEvent(eventId: string | undefined): Promise<void> {
    if (!this.isEnabled() || !eventId) return;

    try {
      await this.calendar.events.delete({
        calendarId: config.googleCalendarId,
        eventId,
      });
      logger.info({ eventId }, 'Evento borrado en Google Calendar');
    } catch (error: any) {
      const code = error?.code || error?.response?.status;
      if (code === 404 || code === 410) {
        logger.warn({ eventId }, 'Evento ya no existe en Google Calendar — se ignora');
        return;
      }
      logger.error({ error, eventId }, 'Error borrando evento en Google Calendar');
    }
  }
}

export default new CalendarService();
