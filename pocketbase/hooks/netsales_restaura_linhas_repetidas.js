// POST /backend/v1/netsales/restaura_linhas_repetidas
//
// TEMPORARIO (22/12/2026). Conserta os grupos (nota, item) em que o UPSERT do
// netsales_gravar.js (chave chave_documento + codigo_item) sobrescreveu a linha
// repetida: as duas linhas ficaram com os valores da ultima, e quantidade,
// total_linha, total_nf_sem_frete, total_nf_novo, valor_liquido e custo_total
// do grupo ficaram errados.
//
// O body traz, por grupo, os valores de CADA linha (tirados da planilha
// NetSales 2026) — o hook grava em `vendas` (chave numero_sap) e `netsales`
// (chave chave_documento) e re-reparte os imp_* pelo peso de
// total_nf_sem_frete (a ultima linha fecha a soma).
//
// Body:
// {"grupos":[{"chave":"95916","item":"ESL3-4MG",
//   "linhas":[{"linha":1,"quantidade":1,"preco_unitario":575.32,
//     "mercadoria":575.32,"total_linha":575.32,"sem_frete":679.89,
//     "nf_novo":679.89,"liquido":459.45,"custo":264.19}, ...]}]}
routerAdd('POST', '/backend/v1/netsales/restaura_linhas_repetidas', (e) => {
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

  let body = {}
  try {
    body = e.requestInfo().body || {}
  } catch (_) {}
  const grupos = Array.isArray(body.grupos) ? body.grupos : []
  const aplicar = body.aplicar === true || body.aplicar === 'true'
  if (!grupos.length) return e.json(400, { success: false, error: 'grupos vazio' })

  const COD = [
    'imp_10',
    'imp_13',
    'imp_16',
    'imp_19',
    'imp_21',
    'imp_24',
    'imp_25',
    'imp_26',
    'imp_27',
    'imp_28',
    'imp_29',
    'imp_30',
    'imp_39',
    'imp_40',
    'imp_41',
    'imp_42',
  ]
  const resumo = []

  for (let g = 0; g < grupos.length; g++) {
    const chave = String(grupos[g].chave || '')
    const item = String(grupos[g].item || '')
    const linhas = Array.isArray(grupos[g].linhas) ? grupos[g].linhas : []
    if (!chave || !item || !linhas.length) continue

    for (let c = 0; c < 2; c++) {
      const coll = c === 0 ? 'vendas' : 'netsales'
      const chaveCampo = c === 0 ? 'numero_sap' : 'chave_documento'

      const rows = arrayOf(new DynamicModel({ id: '', linha: '' }))
      try {
        $app
          .db()
          .newQuery(
            'SELECT id AS id, numero_linha AS linha FROM ' +
              coll +
              ' WHERE ' +
              chaveCampo +
              ' = {:ch} AND codigo_item = {:it}',
          )
          .bind({ ch: chave, it: item })
          .all(rows)
      } catch (err) {
        resumo.push({ chave: chave, item: item, coll: coll, erro: String(err) })
        continue
      }
      if (rows.length < 2) {
        resumo.push({ chave: chave, item: item, coll: coll, linhas: rows.length })
        continue
      }

      // total de cada imp_* do grupo = soma das linhas (hoje e o total correto)
      const tot = []
      for (let k = 0; k < COD.length; k++) {
        const r2 = arrayOf(new DynamicModel({ s: '' }))
        try {
          $app
            .db()
            .newQuery(
              'SELECT COALESCE(SUM(COALESCE(' +
                COD[k] +
                ',0)),0) AS s FROM ' +
                coll +
                ' WHERE ' +
                chaveCampo +
                ' = {:ch} AND codigo_item = {:it}',
            )
            .bind({ ch: chave, it: item })
            .all(r2)
        } catch (_) {}
        tot.push(Math.round((parseFloat(r2.length ? r2[0].s : 0) || 0) * 100))
      }

      let somaSf = 0
      for (let i = 0; i < linhas.length; i++) somaSf += parseFloat(linhas[i].sem_frete) || 0

      if (!aplicar) {
        resumo.push({ chave: chave, item: item, coll: coll, linhas: rows.length, tot: tot })
        continue
      }

      const acc = []
      for (let k = 0; k < COD.length; k++) acc.push(0)

      try {
        $app.runInTransaction((tx) => {
          for (let i = 0; i < linhas.length; i++) {
            const L = linhas[i]
            const sf = parseFloat(L.sem_frete) || 0
            const peso = somaSf > 0 ? sf / somaSf : 1 / linhas.length
            const sets = [
              'quantidade = {:q}',
              'preco_unitario = {:pu}',
              'total_nf_sem_frete = {:sf}',
              'total_nf_novo = {:nfn}',
              'valor_liquido = {:liq}',
              'custo_total = {:cu}',
            ]
            const params = {
              q: parseFloat(L.quantidade) || 0,
              pu: parseFloat(L.preco_unitario) || 0,
              sf: sf,
              nfn: parseFloat(L.nf_novo) || 0,
              liq: parseFloat(L.liquido) || 0,
              cu: parseFloat(L.custo) || 0,
              ch: chave,
              it: item,
              li: parseInt(L.linha, 10) || 0,
            }
            if (coll === 'vendas') {
              sets.push('total_linha = {:tl}')
              params.tl = parseFloat(L.total_linha) || 0
            } else {
              sets.push('valor_mercadoria = {:me}')
              params.me = parseFloat(L.mercadoria) || 0
            }
            for (let k = 0; k < COD.length; k++) {
              let v
              if (i === linhas.length - 1) {
                v = tot[k] - acc[k]
              } else {
                v = Math.round(tot[k] * peso)
                acc[k] += v
              }
              sets.push(COD[k] + ' = {:v' + k + '}')
              params['v' + k] = v / 100
            }
            tx.db()
              .newQuery(
                'UPDATE ' +
                  coll +
                  ' SET ' +
                  sets.join(', ') +
                  ' WHERE ' +
                  chaveCampo +
                  ' = {:ch} AND codigo_item = {:it}' +
                  ' AND numero_linha = {:li}',
              )
              .bind(params)
              .execute()
          }
        })
        resumo.push({ chave: chave, item: item, coll: coll, ok: true, linhas: linhas.length })
      } catch (err) {
        resumo.push({ chave: chave, item: item, coll: coll, erro: String(err) })
      }
    }
  }

  return e.json(200, { success: true, aplicar: aplicar, resumo: resumo })
})
