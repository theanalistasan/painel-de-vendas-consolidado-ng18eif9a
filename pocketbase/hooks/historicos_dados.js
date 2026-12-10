// DADOS HISTÓRICOS — endpoint próprio (pedido do Silvio, 08/12/2026).
//
// POR QUE ESTE ARQUIVO EXISTE
// Os três KPI de série histórica (Evolução de Vendas por Ano, Tendência de
// Equipamentos, Tendência de Insumos) varrem a base de 2015 até hoje e
// IGNORAM o período dos filtros. Medido em 08/12/2026 com cache frio:
//   filtro de UM DIA ......... 1,93 s
//   ano inteiro .............. 2,0–3,5 s
//   filtro sem período ....... 6,94 s
// Um dia custa o mesmo que um ano — o custo é FIXO, não é volume. Enquanto
// essas consultas moravam no `dashboard_stats`, TODA abertura da Visão Geral
// Roland e da Visão Canais pagava por elas.
//
// Aqui elas ficam isoladas: só quem abre Dados Históricos paga, e com cache
// próprio de 30 min.
//
// FILTROS PRÓPRIOS: esta tela tem um conjunto de filtros que conversa só com
// ela (o Silvio pediu separação explícita). Os filtros globais do painel
// (paineis_vendas_filters) NÃO entram aqui, e vice-versa.
//
// REGRA DE ESCOPO DO SKIP (PocketBase JSVM): nenhum helper no topo — tudo
// dentro do callback. O deploy rejeita o arquivo se houver helper fora.
//
// ESTADO: 08/12/2026 — escrito, ainda NÃO publicado.
routerAdd(
  'POST',
  '/backend/v1/historicos/dados',
  (e) => {
    let corpo = {}
    try {
      corpo = e.requestInfo().body || {}
    } catch (_) {
      corpo = {}
    }
    const f = corpo.filters || corpo || {}

    const lista = (v) => {
      if (Array.isArray(v)) {
        const out = []
        for (let i = 0; i < v.length; i++) {
          const s = String(v[i] == null ? '' : v[i]).trim()
          if (s) out.push(s)
        }
        return out
      }
      const s = String(v == null ? '' : v).trim()
      return s ? [s] : []
    }
    const escapa = (s) => String(s).replace(/'/g, "''")

    const anos = lista(f.ano)
    const meses = lista(f.mes)
    const tiposDoc = lista(f.tipoDocumento)
    const gruposItem = lista(f.grupoItem)
    const utilizacoes = lista(f.utilizacao)
    const tiposCliente = lista(f.tipoCliente)
    const dataDe = String(f.dataDe || '').trim()
    const dataAte = String(f.dataAte || '').trim()

    // ── Cláusulas. Tudo sobre a base bruta `vendas`, que é a única com
    // `total_nf_novo` (Valor Total Bruto) e `tipo_cliente`.
    const partes = []
    if (tiposDoc.length > 0) {
      partes.push(
        "UPPER(TRIM(COALESCE(tipo_documento,''))) IN (" +
          tiposDoc.map((x) => "'" + escapa(String(x).toUpperCase()) + "'").join(',') +
          ')',
      )
    }
    if (gruposItem.length > 0) {
      partes.push(
        "UPPER(TRIM(COALESCE(grupo_item,''))) IN (" +
          gruposItem.map((x) => "'" + escapa(String(x).toUpperCase()) + "'").join(',') +
          ')',
      )
    }
    if (tiposCliente.length > 0) {
      partes.push(
        "UPPER(TRIM(COALESCE(tipo_cliente,''))) IN (" +
          tiposCliente.map((x) => "'" + escapa(String(x).toUpperCase()) + "'").join(',') +
          ')',
      )
    }
    // Período: datas explícitas têm prioridade; senão ano e mês.
    if (dataDe && dataAte) {
      partes.push("substr(data_lancamento,1,10) >= '" + escapa(dataDe) + "'")
      partes.push("substr(data_lancamento,1,10) <= '" + escapa(dataAte) + "'")
    } else {
      if (anos.length > 0) {
        partes.push(
          'CAST(substr(data_lancamento,1,4) AS TEXT) IN (' +
            anos.map((a) => "'" + escapa(a) + "'").join(',') +
            ')',
        )
      }
      if (meses.length > 0) {
        partes.push(
          'CAST(substr(data_lancamento,6,2) AS INTEGER) IN (' +
            meses.map((m) => String(parseInt(m, 10) || 0)).join(',') +
            ')',
        )
      }
    }
    // Utilização entra por ÚLTIMO e fora da cláusula que gera as opções: marcar
    // um valor não pode esconder os outros na própria tela que os oferece
    // (pedido do Silvio, 10/12/2026).
    const whereSemUtilizacao = partes.length > 0 ? partes.join(' AND ') : '1=1'
    if (utilizacoes.length > 0) {
      partes.push(
        "UPPER(TRIM(COALESCE(utilizacao,''))) IN (" +
          utilizacoes.map((x) => "'" + escapa(String(x).toUpperCase()) + "'").join(',') +
          ')',
      )
    }
    const where = partes.length > 0 ? partes.join(' AND ') : '1=1'

    const r2 = (v) => Math.round((parseFloat(v) || 0) * 100) / 100
    const avisos = []

    // ── 0) Opções de UTILIZAÇÃO (10/12/2026) ─────────────────────────────
    // A tela passou a oferecer o filtro de utilização ("tudo o que é venda").
    // As opções vêm da própria base, não de uma lista fixa no front: utilização
    // é texto livre na origem (SAP/NetSales) e uma lista hardcoded perde valor
    // novo sem ninguém ver. Contadas sobre o recorte ATUAL, mas SEM o filtro de
    // utilização.
    let opcoesUtilizacao = []
    try {
      const rows = arrayOf(new DynamicModel({ v: '', n: 0 }))
      $app
        .db()
        .newQuery(
          "SELECT TRIM(COALESCE(utilizacao,'')) AS v, COUNT(*) AS n FROM vendas WHERE " +
            whereSemUtilizacao +
            " AND TRIM(COALESCE(utilizacao,'')) != '' " +
            'GROUP BY 1 ORDER BY 2 DESC LIMIT 40',
        )
        .all(rows)
      for (let i = 0; i < rows.length; i++) {
        const valor = String(rows[i].v || '').trim()
        if (valor) opcoesUtilizacao.push({ valor: valor, total: Number(rows[i].n) || 0 })
      }
    } catch (err) {
      avisos.push('opcoesUtilizacao: ' + String((err && err.message) || err).slice(0, 120))
    }

    // ── 1) Evolução de Vendas por Ano ────────────────────────────────────
    // Bruto por ano: SUM(total_nf_novo) na base bruta, com os MESMOS filtros.
    // REGRA do Silvio (06/12/2026): os gráficos rotulados "Bruto" usam
    // total_nf_novo, nunca total_linha (Valor Mercadoria).
    let vendasPorAno = []
    try {
      const rows = arrayOf(new DynamicModel({ a: '', b: '', c: '' }))
      $app
        .db()
        .newQuery(
          'SELECT CAST(substr(data_lancamento,1,4) AS TEXT) AS a, ' +
            'COALESCE(SUM(COALESCE(total_nf_novo,0)),0) AS b, ' +
            'COALESCE(SUM(COALESCE(total_linha,0)),0) AS c ' +
            'FROM vendas WHERE ' +
            where +
            " AND data_lancamento IS NOT NULL AND data_lancamento != '' " +
            'GROUP BY 1 ORDER BY 1 ASC',
        )
        .all(rows)
      let anterior = null
      for (let i = 0; i < rows.length; i++) {
        const bruto = r2(rows[i].b)
        vendasPorAno.push({
          ano: String(rows[i].a),
          faturamento: bruto,
          valorMercadoria: r2(rows[i].c),
          variacao: anterior && anterior !== 0 ? ((bruto - anterior) / anterior) * 100 : null,
        })
        anterior = bruto
      }
    } catch (err) {
      avisos.push('vendasPorAno: ' + String((err && err.message) || err).slice(0, 120))
    }

    // ── 2 e 3) Tendência de Equipamentos e de Insumos ────────────────────
    // Uma varredura só, separando por categoria em JS (mesma técnica que já
    // existia no dashboard_stats, para não pagar duas passagens).
    let vendasEquipamentosHistorico = []
    let vendasInsumosHistorico = []
    try {
      const rows = arrayOf(new DynamicModel({ a: '', cat: '', b: '' }))
      $app
        .db()
        .newQuery(
          'SELECT substr(data_lancamento,1,7) AS a, ' +
            "CASE WHEN UPPER(TRIM(COALESCE(grupo_item,''))) = 'EQUIPAMENTOS' " +
            "THEN 'EQUIPAMENTOS' ELSE 'INSUMOS' END AS cat, " +
            'COALESCE(SUM(COALESCE(total_nf_novo,0)),0) AS b ' +
            'FROM vendas WHERE ' +
            where +
            " AND data_lancamento IS NOT NULL AND data_lancamento != '' " +
            " AND (UPPER(TRIM(COALESCE(grupo_item,''))) = 'EQUIPAMENTOS' " +
            "   OR UPPER(TRIM(COALESCE(grupo_item,''))) IN ('PEÇAS','PECAS','TINTAS','ACESSÓRIOS','ACESSORIOS')) " +
            'GROUP BY 1, 2',
        )
        .all(rows)
      const equip = {}
      const insumos = {}
      for (let i = 0; i < rows.length; i++) {
        const p = String(rows[i].a || '')
        if (!p) continue
        const v = r2(rows[i].b)
        if (String(rows[i].cat) === 'EQUIPAMENTOS') equip[p] = v
        else insumos[p] = v
      }
      const periodos = Object.keys(equip)
        .concat(Object.keys(insumos))
        .filter((v, i, arr) => arr.indexOf(v) === i)
        .sort()
      for (let i = 0; i < periodos.length; i++) {
        const p = periodos[i]
        if (equip[p] !== undefined)
          vendasEquipamentosHistorico.push({ periodo: p, total: equip[p] })
        if (insumos[p] !== undefined) vendasInsumosHistorico.push({ periodo: p, total: insumos[p] })
      }
    } catch (err) {
      avisos.push('tendencias: ' + String((err && err.message) || err).slice(0, 120))
    }

    return e.json(200, {
      success: true,
      filtros_aplicados: {
        ano: anos,
        mes: meses,
        tipoDocumento: tiposDoc,
        grupoItem: gruposItem,
        utilizacao: utilizacoes,
        tipoCliente: tiposCliente,
        dataDe: dataDe,
        dataAte: dataAte,
      },
      opcoesUtilizacao: opcoesUtilizacao,
      vendasPorAno: vendasPorAno,
      vendasEquipamentosHistorico: vendasEquipamentosHistorico,
      vendasInsumosHistorico: vendasInsumosHistorico,
      // Lista vazia + aviso é o que impede o gráfico vazio silencioso
      // (a lição do incidente de 28/11).
      avisos: avisos,
    })
  },
  $apis.requireAuth(),
)
