// POST /backend/v1/netsales/job/rodar — orquestrador chamado pelo cron.
//
// Decide o que fazer a cada execução:
//   - coleta ainda não iniciada ou concluída de um mês anterior -> inicia mês atual
//   - coleta em andamento -> continua (/step)
//   - coleta concluída e gravação pendente -> grava (UPSERT)
//   - tudo concluído -> não faz nada (idempotente)
//
// Assim o job é seguro de rodar quantas vezes quiser: ele sempre retoma.
routerAdd('POST', '/backend/v1/netsales/job/rodar', (e) => {
  let ok = false
  try {
    if (e.hasSuperuserAuth()) ok = true
  } catch (_) {}
  if (!ok && e.auth) {
    const r = String(e.auth.get('role') || '').toLowerCase()
    if (r === 'admin' || r === 'servico') ok = true
  }
  if (!ok) {
    const k = $secrets.get('SAP_SYNC_KEY') || ''
    if (k && (e.request.header.get('X-Sap-Sync-Key') || '') === k) ok = true
  }
  if (!ok) throw new ApiError(401, 'Autenticação obrigatória.')

  const agora = new Date()
  const ano = agora.getFullYear()
  const mes = agora.getMonth() + 1
  const pad2 = (n) => (n < 10 ? '0' + n : String(n))
  const mesAtual = ano + '-' + pad2(mes)

  // Estado da coleta
  const lerColeta = () => {
    const r = arrayOf(new DynamicModel({ status: '', de: '', principal: '', impostos: '' }))
    $app
      .db()
      .newQuery(
        'SELECT status, de, principal_feitos AS principal, impostos_feitos AS impostos ' +
          'FROM netsales_cursor WHERE id = 1',
      )
      .all(r)
    if (!r.length) return { status: 'idle', de: '', principal: 0, impostos: 0 }
    return {
      status: String(r[0].status || 'idle'),
      de: String(r[0].de || ''),
      principal: parseInt(r[0].principal, 10) || 0,
      impostos: parseInt(r[0].impostos, 10) || 0,
    }
  }

  const lerUpsert = () => {
    const r = arrayOf(new DynamicModel({ status: '', ins: '', atu: '' }))
    $app
      .db()
      .newQuery(
        'SELECT status, inseridos AS ins, atualizados AS atu FROM netsales_upsert_cursor WHERE id = 1',
      )
      .all(r)
    if (!r.length) return { status: 'idle', inseridos: 0, atualizados: 0 }
    return {
      status: String(r[0].status || 'idle'),
      inseridos: parseInt(r[0].ins, 10) || 0,
      atualizados: parseInt(r[0].atu, 10) || 0,
    }
  }

  const coleta = lerColeta()
  const upsert = lerUpsert()
  const acoes = []
  const base = 'http://127.0.0.1:8090/backend/v1/netsales'
  const chave = $secrets.get('SAP_SYNC_KEY') || ''

  const chamar = (url, payload, timeout) => {
    try {
      const res = $http.send({
        url: url,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Sap-Sync-Key': chave },
        body: JSON.stringify(payload || {}),
        timeout: timeout || 100,
      })
      let j = null
      try {
        j = JSON.parse(String(res.raw || '{}'))
      } catch (_) {}
      return { status: Number(res.statusCode) || 0, json: j }
    } catch (err) {
      return { status: -1, json: null, erro: String(err.message || err) }
    }
  }

  // 1) A coleta precisa começar? (idle, erro, ou de um mês anterior)
  const mesColeta = coleta.de.slice(0, 7)
  if (
    coleta.status === 'idle' ||
    coleta.status === 'erro' ||
    (coleta.status === 'concluido' && mesColeta !== mesAtual)
  ) {
    const r = chamar(base + '/cursor', { acao: 'iniciar', ano: ano, mes: mes }, 60)
    acoes.push({ passo: 'iniciar_coleta', status: r.status, mes: mesAtual })
    console.log('[netsales_job] coleta iniciada para ' + mesAtual + ' (HTTP ' + r.status + ')')
  }

  // 2) Continuar a coleta (uma chamada por execução do job)
  const c2 = lerColeta()
  if (c2.status === 'coletando') {
    const r = chamar(base + '/cursor', { acao: 'step' }, 110)
    const est = (r.json && r.json.estado) || {}
    acoes.push({
      passo: 'coleta_step',
      status: r.status,
      linhas: est.linhas_lidas,
      principal: est.principal_feitos,
      impostos: est.impostos_feitos,
    })
    console.log(
      '[netsales_job] coleta: ' +
        (est.linhas_lidas || 0) +
        ' linhas, ' +
        'principal=' +
        (est.principal_feitos || 0) +
        ' impostos=' +
        (est.impostos_feitos || 0),
    )
  }

  // 3) Gravar (UPSERT) quando a coleta concluiu
  const c3 = lerColeta()
  if (c3.status === 'concluido' && upsert.status !== 'concluido') {
    const r = chamar(base + '/gravar', { acao: 'gravar' }, 110)
    const j = r.json || {}
    acoes.push({
      passo: 'gravar',
      status: r.status,
      inseridos: j.inseridos,
      atualizados: j.atualizados,
      concluido: j.concluido,
    })
    console.log(
      '[netsales_job] gravar: +' +
        (j.inseridos || 0) +
        ' / ~' +
        (j.atualizados || 0) +
        ' (HTTP ' +
        r.status +
        ')',
    )
  }

  // 4) Se a gravação concluiu, libera a próxima rodada de coleta
  const u2 = lerUpsert()
  if (u2.status === 'concluido' && c3.status === 'concluido') {
    acoes.push({ passo: 'ciclo_completo', inseridos: u2.inseridos, atualizados: u2.atualizados })
  }

  return e.json(200, {
    success: true,
    mes_referencia: mesAtual,
    coleta_antes: coleta,
    upsert_antes: upsert,
    acoes: acoes,
  })
})
