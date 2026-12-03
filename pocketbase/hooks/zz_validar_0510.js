// TEMPORÁRIO (validação 0.0.510 — remover antes do commit)
// Top-level (roda uma vez no boot do deploy): valida o provisionamento e as
// guardas SEM HTTP (hosts *.internal.goskip.dev inalcançáveis in-process).
const tag = '[validar-0510]'
const r = { role_select_values: 'N/A', svc_user: null, guardas: 'ok', audit: null, cas: null }

try {
  const users = $app.findCollectionByNameOrId('_pb_users_auth_')
  const roleField = users.fields.getByName('role')
  r.role_select_values = roleField && roleField.values ? roleField.values.join(',') : 'N/A'

  // 1) svc-consolidador provisionado com role 'servico'?
  try {
    const svc = $app.findAuthRecordByEmail('_pb_users_auth_', 'svc-consolidador@painel.interno')
    r.svc_user = svc ? `role=${svc.getString('role')} active=${svc.getBool('active')}` : 'AUSENTE'
  } catch (e) {
    r.svc_user = 'erro: ' + (e && e.message ? e.message : String(e))
  }

  // 2) Guardas do consolidar_guards.js registradas?
  r.guardas =
    typeof requireRoleRoute === 'function' && typeof requireAuthRoute === 'function'
      ? 'requireAuthRoute/requireRoleRoute presentes'
      : 'guardas NÃO exportadas'

  // 3) Audit_logs tem campos ip/user_agent (consolidação grava IP+UA)?
  try {
    const aud = $app.findCollectionByNameOrId('audit_logs')
    const campos = (aud.fields.listAll() || []).map((f) => f.name).join(',')
    r.audit = campos
  } catch (e) {
    r.audit = 'erro: ' + (e && e.message ? e.message : String(e))
  }

  // 4) Lock CAS: estado atual do consolidar_status
  try {
    const statusCol = $app.findCollectionByNameOrId('consolidar_status')
    let lock = null
    try {
      lock = $app.findFirstRecordByFilter(statusCol, "id != ''")
    } catch (_) {}
    if (lock) {
      const st = lock.getString('status')
      r.cas = st === 'running' ? 'status=running (2º POST seria 409)' : `status=${st} (livre)`
    } else {
      r.cas = 'sem registro de status'
    }
  } catch (e) {
    r.cas = 'col consolidar_status: ' + (e && e.message ? e.message : String(e))
  }

  console.log(tag, 'RESULTADO: ' + JSON.stringify(r))
} catch (e) {
  console.log(tag, 'RESULTADO: erro fatal: ' + (e && e.message ? e.message : String(e)))
}
