// TEMPORÁRIO — auto-remove na próxima rodada. Prova E2E da ROTA de import via
// HTTP ($http.send) + LIMPEZA dos registros de teste (TESTE*/ZZPROBE), deixando
// a coleção pendencia_cadastro vazia. Loga tag [validar-0512].
cronAdd('validar_import_0512', '*/2 * * * *', () => {
  const HOST = ($os.getenv('PB_INSTANCE_URL') || '').replace(/\/+$/, '')
  const AUTH = $os.getenv('PB_SUPERUSER_TOKEN') || ''
  if (!HOST || !AUTH) {
    console.error('[validar-0512] sem PB_INSTANCE_URL/PB_SUPERUSER_TOKEN — nada feito')
    return
  }
  const call = (tag, payload) => {
    try {
      const r = $http.send({
        url: HOST + '/api/backend/v1/meu-cadastro/fila-pendencias/import',
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: AUTH },
        body: JSON.stringify(payload),
        timeout: 60,
      })
      console.log(
        '[validar-0512] ' +
          tag +
          ': HTTP ' +
          r.statusCode +
          ' — ' +
          String(r.raw || JSON.stringify(r)).slice(0, 500),
      )
      return r.statusCode
    } catch (err) {
      console.log('[validar-0512] ' + tag + ': HTTP-ERRO: ' + String(err))
      return -1
    }
  }

  // 1) dryRun — valida e conta SEM gravar
  call('DRYRUN', {
    rows: [
      {
        card_code: 'TESTE0001',
        nome_cliente: 'TESTE A',
        area: 'ATA',
        email: 'a@b.com',
        celular: '27999881111',
      },
      {
        card_code: 'TESTE0002',
        nome_cliente: 'TESTE B',
        area: 'REVENDA',
        email: 'c@d.com',
        celular: '27999882222',
      },
      {
        card_code: 'TESTE0003',
        nome_cliente: 'TESTE C',
        area: 'FINANCEIRO',
        email: 'e@f.com',
        celular: '27999883333',
      },
    ],
    dryRun: true,
  })

  // 2) lote real — grava pendente/0/vazio/nula (upsert por card_code)
  call('REAL', {
    rows: [
      {
        card_code: 'TESTE0001',
        nome_cliente: 'TESTE A',
        area: 'ATA',
        email: 'a@b.com',
        celular: '27999881111',
      },
      {
        card_code: 'TESTE0002',
        nome_cliente: 'TESTE B',
        area: 'REVENDA',
        email: 'c@d.com',
        celular: '27999882222',
      },
      {
        card_code: 'TESTE0003',
        nome_cliente: 'TESTE C',
        area: 'FINANCEIRO',
        email: 'e@f.com',
        celular: '27999883333',
      },
    ],
  })

  // 3) upsert sobre registro 'solicitado' — NÃO sobrescreve (conta ignorados)
  call('UPSERT-SOLICITADO', {
    rows: [
      {
        card_code: 'TESTE0002',
        nome_cliente: 'TESTE B2',
        area: 'REVENDA',
        email: 'c@d.com',
        celular: '27999882222',
      },
    ],
  })

  // 4) 501 linhas — rejeita
  const grandes = []
  for (let i = 0; i < 501; i++) grandes.push({ card_code: 'X' + i, area: 'ATA' })
  call('LOTE-501', { rows: grandes })

  // 5) área inválida — cai em erros
  call('AREA-INVALIDA', { rows: [{ card_code: 'TESTE0009', area: 'FANTASIA' }] })

  // 6) LIMPEZA — remove registros de teste, coleção fica vazia
  try {
    const res = new DynamicModel({ deleted: '' })
    $app
      .db()
      .newQuery(
        "DELETE FROM pendencia_cadastro WHERE card_code LIKE 'TESTE%' OR card_code LIKE 'ZZPROBE%' OR card_code LIKE 'X%'",
      )
      .execute(res)
    console.log(
      '[validar-0512] LIMPEZA: registros de teste removidos (' + String(res.deleted || '') + ')',
    )
    const conta = arrayOf(new DynamicModel({ total: '' }))
    $app.db().newQuery('SELECT COUNT(*) AS total FROM pendencia_cadastro').all(conta)
    console.log(
      '[validar-0512] POS-LIMPEZA: total na coleção = ' +
        String(conta.length > 0 ? conta[0].total : '?'),
    )
  } catch (errDel) {
    console.error('[validar-0512] LIMPEZA-ERRO: ' + String(errDel))
  }
})
