/**
 * Diagnóstico: recorre todos los emails de approver1/2/3 de la planilla
 * Empleados y verifica contra Slack cuáles se pueden localizar.
 *
 * Usa la MISMA función getSlackUserIdByEmail del notification.service, por lo
 * que valida el fallback automático de dominio. Si un email solo se encuentra
 * via dominio alternativo, aparece en los logs del service con `Slack user
 * encontrado con dominio alternativo`.
 *
 * Ejecutar:
 *   npm run build && node dist/scripts/check-slack-approvers.js
 * O con tsx:
 *   npx tsx scripts/check-slack-approvers.ts
 */
import googleSheetsService from '../src/services/googleSheets.service';
import notificationService from '../src/services/notification.service';

async function main() {
  const employees = await googleSheetsService.getEmployeesData();

  const approverEmails = new Set<string>();
  for (const e of employees) {
    for (const a of [e.approver1, e.approver2, e.approver3]) {
      const trimmed = (a || '').trim();
      if (trimmed && trimmed.toLowerCase() !== 'rrhh') approverEmails.add(trimmed);
    }
  }

  const sorted = Array.from(approverEmails).sort();
  console.log(`\nEmails de aprobadores únicos en la planilla: ${sorted.length}\n`);

  const ok: string[] = [];
  const notFound: string[] = [];

  for (const email of sorted) {
    const id = await notificationService.lookupSlackUserForDiagnostic(email);
    if (id) {
      ok.push(email);
      process.stdout.write(`✅ ${email}  →  ${id}\n`);
    } else {
      notFound.push(email);
      process.stdout.write(`❌ ${email}  →  NO SE ENCUENTRA en Slack\n`);
    }
  }

  console.log(`\n--- Resumen ---`);
  console.log(`✅ Encontrados en Slack: ${ok.length}`);
  console.log(`❌ No encontrados:        ${notFound.length}`);
  if (notFound.length > 0) {
    console.log(`\nAprobadores rotos (empleados que no pueden recibir notificación):`);
    for (const e of notFound) console.log(`   ${e}`);
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
