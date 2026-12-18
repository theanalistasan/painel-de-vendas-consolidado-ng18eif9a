// TEMPORÁRIO — auto-remove na próxima rodada. Prova E2E da ROTA de import via
// HTTP ($http.send, caminho SEM prefixo /api — o SDK do frontend não acrescenta
// o prefixo e as rotas batem direto em /backend/v1/...) + LIMPEZA dos registros
// de teste (TESTE*/ZZPROBE/X*), deixando a coleção vazia. Ao final, remove o
// próprio cron (cronRemove) — se indisponível, a guarda de horário limita a
// execução à janela permitida (Silvio: 08:00–20:00 BRT, seg–sáb).
// Loga tag [validar-0513].
cronAdd('validar_import_0513', '* * * * *', () => {
  // Janela permitida (BRT = UTC-3): 08:00–20:00, seg–sáb.
  const agora = new Date()
  const brt = new Date(agora.getTime() - 3 * 3600 * 1000)
  const dia = brt.getUTCDay() // 0 dom, 6 sáb
  const hora = brt.getUTCHours()
  if (dia === 0 || hora < 8 || hora >= 20) return

  const HOST = ($os.getenv('PB_INSTANCE_URL') || '').replace(/\/+$/, '')
  const AUTH = $os.getenv('PB_SUPERUSER_TOKEN') || ''
  if (!HOST || !AUTH) {
    console.error('[validar-0513] sem PB_INSTANCE_URL/PB_SUPERUSER_TOKEN — nada feito')
    return
  }
  const call = (tag, payload) => {
    try {
      const r = $http.send({
        url: HOST + '/backend/v1/meu-cadastro/fila-pendencias/import',
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: AUTH },
        body: JSON.stringify(payload),
        timeout: 60,
      })
      console.log(
        '[validar-0513] ' +
          tag +
          ': HTTP ' +
          r.statusCode +
          ' — ' +
          String(r.raw || JSON.stringify(r)).slice(0, 600),
      )
      return r.statusCode
    } catch (err) {
      console.log('[validar-0513] ' + tag + ': HTTP-ERRO: ' + String(err))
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

  // 3) 501 linhas — rejeita (400)
  const grandes = []
  for (let i = 0; i < 501; i++) grandes.push({ card_code: 'X' + i, area: 'ATA' })
  call('LOTE-501', { rows: grandes })

  // 4) área inválida — cai em erros
  call('AREA-INVALIDA', { rows: [{ card_code: 'TESTE0009', area: 'FANTASIA' }] })

  // 5) LIMPEZA — remove registros de teste, coleção fica vazia
  try {
    const res = new DynamicModel({ deleted: '' })
    $app
      .db()
      .newQuery(
        "DELETE FROM pendencia_cadastro WHERE card_code LIKE 'TESTE%' OR card_code LIKE 'ZZPROBE%' OR card_code LIKE 'X%'",
      )
      .execute(res)
    const conta = arrayOf(new DynamicModel({ total: '' }))
    $app.db().newQuery('SELECT COUNT(*) AS total FROM pendencia_cadastro').all(conta)
    console.log(
      '[validar-0513] LIMPEZA ok — total na coleção agora = ' +
        String(conta.length > 0 ? conta[0].total : '?'),
    )
  } catch (errDel) {
    console.error('[validar-0513] LIMPEZA-ERRO: ' + String(errDel))
  }

  // 6) auto-desarme — remove o próprio cron após a primeira execução completa
  try {
    if (typeof cronRemove === 'function') {
      cronRemove('validar_import_0513')
      console.log('[validar-0513] cron removido (auto-desarme ok)')
    } else {
      console.log(
        '[validar-0513] cronRemove indisponível — cron segue a cada 1 min até a próxima rodada remover o arquivo',
      )
    }
  } catch (errCron) {
    console.error('[validar-0513] AUTO-DESARME-ERRO: ' + String(errCron))
  }
})
