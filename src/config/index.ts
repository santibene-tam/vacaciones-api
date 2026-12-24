import dotenv from 'dotenv';
import path from 'path';

dotenv.config();

interface Config {
  nodeEnv: string;
  port: number;
  // Slack incoming webhook URL for notifications
  slackWebhookUrl: string;
  // Optional Slack bot token for sending DMs via Slack Web API
  slackBotToken: string;
  // Frontend URL for linking to vacaciones website
  frontendUrl: string;
  googleClientId: string;
  googleSheetsId: string;
  googleSheetsTabName: string;
  googleRequestsTabName: string;
  googleLeavesTabName: string;
  googleServiceAccountKeyPath: string;
  // ID del calendario compartido donde se publican vacaciones, licencias y
  // ausencias. Debe estar compartido con la Service Account con permiso
  // "Hacer cambios en los eventos". Si queda vacío, los services del calendario
  // operan en modo no-op (loggean warning y no crean/borran eventos).
  googleCalendarId: string;
  allowedOrigins: string[];
  logLevel: string;
  // API keys for AI agents (comma-separated)
  apiKeys: string[];
  // Emails de RR. HH. que aprueban licencias (coma-separados)
  hrApproverEmails: string[];
  // Fecha de corte del período de vacaciones, formato DD/MM (default 31/12)
  vacationPeriodCutoff: string;
}

const config: Config = {
  nodeEnv: process.env.NODE_ENV || 'development',
  port: parseInt(process.env.PORT || '3000', 10),
  slackWebhookUrl: process.env.SLACK_WEBHOOK_URL || '',
  slackBotToken: process.env.SLACK_BOT_TOKEN || '',
  frontendUrl: process.env.FRONTEND_URL || 'http://localhost:3000',
  googleClientId: process.env.GOOGLE_CLIENT_ID || '',
  googleSheetsId: process.env.GOOGLE_SHEETS_ID || '',
  googleSheetsTabName: process.env.GOOGLE_SHEETS_TAB_NAME || 'Empleados',
  googleRequestsTabName: process.env.GOOGLE_REQUESTS_TAB_NAME || 'Solicitudes',
  googleLeavesTabName: process.env.GOOGLE_LEAVES_TAB_NAME || 'Solicitudes_Licencias',
  googleServiceAccountKeyPath:
    process.env.GOOGLE_SERVICE_ACCOUNT_KEY_PATH ||
    path.join(__dirname, '../../service-account-key.json'),
  googleCalendarId: process.env.GOOGLE_CALENDAR_ID || '',
  allowedOrigins: process.env.ALLOWED_ORIGINS
    ? process.env.ALLOWED_ORIGINS.split(',')
    : ['http://localhost:3000'],
  logLevel: process.env.LOG_LEVEL || 'info',
  apiKeys: process.env.API_KEYS ? process.env.API_KEYS.split(',').map((key) => key.trim()) : [],
  hrApproverEmails: process.env.HR_APPROVER_EMAILS
    ? process.env.HR_APPROVER_EMAILS.split(',')
        .map((e) => e.trim().toLowerCase())
        .filter(Boolean)
    : [],
  vacationPeriodCutoff: process.env.VACATION_PERIOD_CUTOFF || '31/12',
};

export default config;
