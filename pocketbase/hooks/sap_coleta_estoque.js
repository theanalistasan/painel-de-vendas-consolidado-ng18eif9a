// Coleta de Estoque Real / Estoque Faltante direto do SAP B1 (Service Layer).
// Substitui a importacao manual da planilha "Estoque Real": cada rodada SUBSTITUI a base inteira.
//
// Job: 'sap_coleta_estoque_real' — 45 11,15,19 * * 1-6  (UTC)
//   America/Sao_Paulo (UTC-3): 08:45, 12:45 e 16:45, segunda a sábado.
//
// REGRA PERMANENTE (Silvio): NENHUM job roda entre 20h e 08h BRT (23h–11h UTC)
// de segunda a segunda a SÁBADO. Estes horários já são conformes (11:45/15:45/19:45 UTC =
// 08h45/12h45/16h45 BRT); os dias foram estendidos para seg-sab (1-6) para casar
// com a regra. Todo novo job deve declarar schedule dentro de 11h–22h59 UTC, 1-6.
//
// COMO O SERVICE LAYER REALMENTE FUNCIONA (validado em PRD, SL 1000300):
//   1) POST /SQLQueries NAO executa SQL — CRIA uma consulta salva.
//      Executar e' POST /SQLQueries('<CODIGO>')/List com body {"ParamList":"nome='valor'&..."}.
//   2) Apagar/recriar a consulta a cada pagina custa ~45 s por pagina. Aqui a consulta
//      tem CODIGO FIXO (EST_PAINEL), e' criada uma vez e depois so' atualizada por PATCH
//      (~0,5 s), e a paginacao e' por keyset (ItemCode, WhsCode) com ORDER BY.
//   3) O SL devolve no maximo 20 linhas por execucao -> TOP 19.
//   4) OMGP (nome do grupo de material) e' bloqueada no SQL: o nome vem de GET /MaterialGroups.
//      A expressao IFNULL(a,0)-IFNULL(b,0) e' rejeitada -> estoque_liquido e' calculado aqui.
//   5) A sessao vai no header Cookie: B1SESSION=<SessionId> do /Login (dura 30 min).
//
// Regra de escopo do Skip (PocketBase JSVM): TODA a logica vive DENTRO do callback.
// Nenhum helper, const ou function no topo do arquivo (o deploy rejeita com "Hook scoping error").
cronAdd(
  'sap_coleta_estoque_real',
  '45 11,15,19 * * 1-6',
  () => {
    const startedAt = Date.now()
    const inicioIso = new Date().toISOString()
    console.log('[atualizar-estoque] INICIO ' + inicioIso + ' (cron sap_coleta_estoque_real)')

    // ------------------------------------------------------------------
    // TRAVA DE CONCORRENCIA (04/12).
    //
    // A coleta leva de 54 s a 90 s e a rodada manual pode ser disparada a
    // qualquer momento. Quando duas rodadas se sobrepoem, as duas mexem na
    // MESMA consulta salva EST_PAINEL no SAP (PATCH do SqlText) e no MESMO
    // cursor; a que perde a corrida morre no meio sem gravar NADA — e sem
    // log de desfecho, porque o processo e' interrompido, nao porque caiu
    // numa exception. Foi o que aconteceu em 04/12: 15:45 UTC subiu com
    // 'INICIO' + 'INICIO da coleta' e nunca escreveu OK nem FALHA.
    //
    // A trava usa a tabela estoque_coleta_lock (id=1), criada pela migration
    // 1742900220. NAO usa manutencao_sap de proposito: aquela tabela alimenta
    // GET /backend/v1/manutencao/status, que troca o painel pela tela de aviso
    // para TODO mundo — usa-la aqui faria a coleta bloquear o painel 3x ao dia.
    // O marcador EXPIRA (3 min, renovado a cada 25 paginas) para que uma rodada
    // morta no meio nao bloqueie as seguintes: o lease so' vence se a rodada
    // parar de avancar.
    // ------------------------------------------------------------------
    // LEASE CURTO + HEARTBEAT (04/12, 2a correcao). Com 10 min fixos, uma rodada
    // que MORRE no meio (kill do processo/redeploy — nao exception) deixava a
    // trava presa os 10 min e as seguintes recebiam 409: foi o que aconteceu
    // 17:35Z e 17:46Z. Agora o lease e' de 3 min e a rodada viva o RENOVA a
    // cada 25 paginas (~7 s): rodada viva nunca perde a trava, rodada morta
    // libera em no maximo 3 min. O gateway nao e' o culpado: a rodada manual de
    // 17:59Z durou 70,9 s e voltou 200.
    const TRAVA_MINUTOS = 3
    let travaOk = false
    const soltarTrava = (desfecho) => {
      if (!travaOk) return
      travaOk = false
      try {
        $app
          .db()
          .newQuery(
            'UPDATE estoque_coleta_lock SET ativo = 0, mensagem = {:m}, updated_at = {:u} WHERE id = 1',
          )
          .bind({ m: String(desfecho).slice(0, 200), u: new Date().toISOString() })
          .execute()
      } catch (soltarErr) {
        console.log(
          '[atualizar-estoque] aviso: falha ao soltar a trava — ' +
            String(soltarErr.message || soltarErr),
        )
      }
    }

    // Renova o lease. Chamado no laco de paginas: enquanto a rodada avanca, a
    // trava continua dela; quando ela para de avancar (morreu), expira sozinha.
    const renovarTrava = () => {
      if (!travaOk) return
      try {
        $app
          .db()
          .newQuery(
            'UPDATE estoque_coleta_lock SET expira_em = {:e}, updated_at = {:u} WHERE id = 1',
          )
          .bind({
            e: new Date(Date.now() + TRAVA_MINUTOS * 60 * 1000).toISOString(),
            u: new Date().toISOString(),
          })
          .execute()
      } catch (_) {}
    }

    try {
      const tRows = arrayOf(
        new DynamicModel({ ativo: 0, mensagem: '', iniciado_em: '', expira_em: '' }),
      )
      $app
        .db()
        .newQuery(
          'SELECT ativo, mensagem, iniciado_em, expira_em FROM estoque_coleta_lock WHERE id = 1',
        )
        .all(tRows)
      const t = tRows.length > 0 ? tRows[0] : null
      const agora = new Date()
      let expirou = true
      if (t && Number(t.ativo) === 1 && t.expira_em) {
        const exp = new Date(String(t.expira_em))
        expirou = isNaN(exp.getTime()) ? true : exp.getTime() <= agora.getTime()
      }
      if (t && Number(t.ativo) === 1 && expirou) {
        // Trava VENCIDA ainda marcada como ativa = rodada anterior sem desfecho
        // (processo interrompido, nao exception). Sem este log ela sumia do
        // historico: sobrava um 'INICIO' solto. A rodada seguinte a denuncia.
        console.log(
          '[atualizar-estoque] ORFA: trava vencida de rodada sem desfecho — iniciada em ' +
            String(t.iniciado_em || '?') +
            ' (' +
            String(t.mensagem || '').slice(0, 120) +
            '), expirou em ' +
            String(t.expira_em || '?') +
            '. Liberando e seguindo.',
        )
        $app
          .logger()
          .warn(
            'sap_coleta_estoque: trava vencida liberada',
            'iniciado_em',
            String(t.iniciado_em || ''),
          )
      }
      if (t && Number(t.ativo) === 1 && !expirou) {
        console.log(
          '[atualizar-estoque] IGNORADA: ja existe coleta em andamento desde ' +
            String(t.iniciado_em || '?') +
            ' (' +
            String(t.mensagem || '').slice(0, 120) +
            '). Marcador expira em ' +
            String(t.expira_em || '?') +
            '.',
        )
        $app.logger().warn('sap_coleta_estoque: rodada ignorada, coleta anterior em andamento')
        return { ok: false, ignorada: true, motivo: 'coleta em andamento' }
      }
      const expiraEm = new Date(agora.getTime() + TRAVA_MINUTOS * 60 * 1000).toISOString()
      $app
        .db()
        .newQuery(
          'UPDATE estoque_coleta_lock SET ativo = 1, mensagem = {:m}, iniciado_em = {:i}, ' +
            'expira_em = {:e}, updated_at = {:u} WHERE id = 1',
        )
        .bind({
          m: 'coleta de estoque (cron)',
          i: inicioIso,
          e: expiraEm,
          u: agora.toISOString(),
        })
        .execute()
      travaOk = true
    } catch (travaErr) {
      // Se a trava falhar, NAO bloqueia a coleta: perder a trava e' menos grave
      // que perder a carga do dia. O log registra para investigar depois.
      console.log(
        '[atualizar-estoque] aviso: trava de concorrencia indisponivel — ' +
          String(travaErr.message || travaErr),
      )
    }

    const SQL_CODE = 'EST_PAINEL'
    // O Service Layer devolve no máximo 20 linhas por execução: 20 por página
    // fecha a base de ~5.596 linhas em ~281 páginas (era TOP 19 -> ~295 idas).
    const TOP_N = 20
    const MIN_LINHAS = 1000
    const MAX_PAGINAS = 600
    const DEPOSITOS = "('01','20')"
    const MATGRP = '(1,2,4,5,30)'

    const SQL_ESTOQUE =
      'SELECT TOP ' +
      TOP_N +
      ' T1."ItemCode" AS "codigo_item", T1."ItemName" AS "descricao_item",' +
      ' T1."FrgnName" AS "descricao_ingles", T1."MatGrp" AS "codigo_grupo",' +
      ' T1."ItmsGrpCod" AS "codigo_subgrupo", T2."ItmsGrpNam" AS "nome_subgrupo",' +
      ' T1."SWW" AS "item_code", T0."WhsCode" AS "deposito",' +
      ' T0."OnHand" AS "quantidade_estoque", T0."OnOrder" AS "em_transito",' +
      ' T0."IsCommited" AS "pedido_venda", T0."AvgPrice" AS "custo_item",' +
      ' T1."U_ULTIMAVENDA" AS "ultima_venda"' +
      ' FROM "OITM" T1' +
      ' LEFT JOIN "OITW" T0 ON T1."ItemCode" = T0."ItemCode"' +
      ' LEFT JOIN "OITB" T2 ON T2."ItmsGrpCod" = T1."ItmsGrpCod"' +
      ' WHERE T1."validFor" = \'Y\'' +
      ' AND T0."WhsCode" IN ' +
      DEPOSITOS +
      ' AND T1."MatGrp" IN ' +
      MATGRP +
      ' AND (T1."ItemCode" > :pc OR (T1."ItemCode" = :pc AND T0."WhsCode" > :pw))' +
      ' ORDER BY T1."ItemCode", T0."WhsCode"'

    const logAction = (action, details) => {
      try {
        const aCol = $app.findCollectionByNameOrId('audit_logs')
        const aRec = new Record(aCol)
        aRec.set('user_email', 'sistema@sap-estoque')
        aRec.set('user_name', 'Coleta SAP B1 Estoque')
        aRec.set('action', action)
        aRec.set('details', details)
        $app.save(aRec)
      } catch (logErr) {
        $app.logger().warn('sap_coleta_estoque: falha ao gravar audit_logs', 'err', String(logErr))
      }
    }

    const falhar = (etapa, msg) => {
      const msgTxt = String(msg).slice(0, 800)
      // LOG OBRIGATORIO: console.log vai para o stream 'hooks' dos logs (o
      // console.error do $app.logger() so aparece no stream 'crons'). Nunca
      // terminar uma rodada sem registro visivel em TODOS os desfechos.
      console.log(
        '[atualizar-estoque] FALHA: ' +
          etapa +
          ' em ' +
          inicioIso +
          '. Base NAO alterada. Erro: ' +
          msgTxt,
      )
      $app.logger().error('sap_coleta_estoque: ' + etapa, 'err', msg)
      logAction(
        'sap_coleta_estoque_falha',
        etapa + ' em ' + inicioIso + '. Base de Estoque NAO alterada. Erro: ' + msgTxt,
      )
      soltarTrava('ultima coleta falhou: ' + etapa)
      return { ok: false, etapa: etapa, detalhe: String(msg).slice(0, 400) }
    }

    const SAP_URL = String(
      $secrets.get('SAP_B1_URL') || 'https://roland.ananim.com.br/b1s/v1',
    ).replace(/\/+$/, '')
    const SAP_DB = $secrets.get('SAP_B1_COMPANY') || 'SBO_ROLAND_PRD'
    const SAP_USER = $secrets.get('SAP_B1_USER') || ''
    const SAP_PASS = $secrets.get('SAP_B1_PASSWORD') || ''

    if (!SAP_USER || !SAP_PASS) {
      return falhar('Credenciais', 'Segredos SAP_B1_USER / SAP_B1_PASSWORD nao configurados.')
    }

    let sid = ''

    // Chamada generica ao Service Layer. A sessao SEMPRE vai como Cookie: B1SESSION=<SessionId>.
    const slCall = (method, path, body, timeout) => {
      const headers = { 'Content-Type': 'application/json' }
      if (sid) headers.Cookie = 'B1SESSION=' + sid
      const opts = { url: SAP_URL + path, method: method, headers: headers, timeout: timeout || 90 }
      if (body !== undefined && body !== null) opts.body = JSON.stringify(body)
      const res = $http.send(opts)
      let json = null
      try {
        json = res.json
      } catch (pErr) {
        json = null
      }
      return { status: res.statusCode, json: json, raw: String(res.raw || '') }
    }

    // 1) LOGIN — falha aqui aborta sem tocar a base
    try {
      const loginRes = $http.send({
        url: SAP_URL + '/Login',
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ CompanyDB: SAP_DB, UserName: SAP_USER, Password: SAP_PASS }),
        timeout: 60,
      })
      if (loginRes.statusCode !== 200) {
        throw new Error(
          'HTTP ' + loginRes.statusCode + ' — ' + String(loginRes.raw || '').slice(0, 300),
        )
      }
      sid = loginRes.json && loginRes.json.SessionId ? String(loginRes.json.SessionId) : ''
      if (!sid) throw new Error('resposta sem SessionId no corpo')
    } catch (loginErr) {
      return falhar('Login', String(loginErr.message || loginErr))
    }

    const logout = () => {
      try {
        slCall('POST', '/Logout', null, 30)
      } catch (loErr) {
        /* sessao expira sozinha */
      }
    }

    // LOG DE INICIO (visivel no stream hooks) — toda rodada comeca logada.
    console.log('[atualizar-estoque] INICIO da coleta de Estoque Real em ' + inicioIso)

    try {
      // 2) CONSULTA SALVA DE CODIGO FIXO: cria uma vez, depois so' PATCH quando o SQL muda.
      //    (Recriar por pagina custaria ~45 s por pagina em vez de ~0,5 s.)
      let estadoConsulta = ''
      try {
        const atual = slCall('GET', "/SQLQueries('" + SQL_CODE + "')", null, 60)
        if (atual.status === 200 && atual.json) {
          const textoAtual = String(atual.json.SqlText || '')
            .replace(/\s+/g, ' ')
            .trim()
          const textoNovo = SQL_ESTOQUE.replace(/\s+/g, ' ').trim()
          if (textoAtual === textoNovo) {
            estadoConsulta = 'mantida'
          } else {
            const p = slCall(
              'PATCH',
              "/SQLQueries('" + SQL_CODE + "')",
              { SqlText: SQL_ESTOQUE },
              60,
            )
            if (p.status !== 200 && p.status !== 204) {
              throw new Error('PATCH HTTP ' + p.status + ' — ' + p.raw.slice(0, 300))
            }
            estadoConsulta = 'atualizada'
          }
        } else {
          const c = slCall(
            'POST',
            '/SQLQueries',
            { SqlCode: SQL_CODE, SqlName: SQL_CODE, SqlText: SQL_ESTOQUE },
            60,
          )
          if (c.status !== 200 && c.status !== 201) {
            // corrida: outra rodada criou no meio -> tenta PATCH
            const p2 = slCall(
              'PATCH',
              "/SQLQueries('" + SQL_CODE + "')",
              { SqlText: SQL_ESTOQUE },
              60,
            )
            if (p2.status !== 200 && p2.status !== 204) {
              throw new Error(
                'POST HTTP ' +
                  c.status +
                  ' / PATCH HTTP ' +
                  p2.status +
                  ' — ' +
                  c.raw.slice(0, 200),
              )
            }
            estadoConsulta = 'atualizada'
          } else {
            estadoConsulta = 'criada'
          }
        }
      } catch (qErr) {
        return falhar('Preparo da consulta ' + SQL_CODE, String(qErr.message || qErr))
      }

      // 3) NOME DO GRUPO DE MATERIAL — OMGP e' bloqueada no SQL, vem da entidade REST.
      const grupos = {}
      try {
        let gskip = 0
        for (let gp = 0; gp < 30; gp++) {
          const g = slCall('GET', '/MaterialGroups?$skip=' + gskip, null, 60)
          if (g.status !== 200) throw new Error('HTTP ' + g.status + ' — ' + g.raw.slice(0, 200))
          const vals = (g.json && g.json.value) || []
          if (!vals.length) break
          for (let i = 0; i < vals.length; i++) {
            grupos[String(vals[i].MaterialGroupCode || '').trim()] = String(
              vals[i].Description || '',
            )
          }
          gskip += vals.length
        }
        if (!Object.keys(grupos).length) throw new Error('MaterialGroups devolveu vazio')
      } catch (gErr) {
        return falhar('GET /MaterialGroups', String(gErr.message || gErr))
      }

      // 4) PAGINACAO POR KEYSET — 19 linhas por chamada, 280 paginas na base atual (~150 s)
      const rows = []
      let pagina = 0
      let pc = ''
      let pw = ''
      const tColeta = Date.now()
      try {
        for (pagina = 1; pagina <= MAX_PAGINAS; pagina++) {
          // EST_PAINEL referencia :pc DUAS vezes no SQL (> e =) e :pw uma vez:
          // o Service Layer casa ParamList com as OCORRENCIAS dos placeholders,
          // na ordem. Com 2 pares (pc,pw) a pagina cujo ItemCode tem acento/espaco
          // (ex.: "REMESSA EXPOSICAO") volta 400/704 "Parameter error" — medido em
          // 03/12 na pagina 242. Com 3 pares (pc,pc,pw) a mesma pagina responde
          // 200. Mantemos o formato de 2 pares como segunda tentativa (paginas
          // simples sempre funcionaram assim).
          // CAUSA RAIZ MEDIDA (04/12, testado direto no SAP): o Service Layer
          // RECUSA caractere nao-ASCII no ParamList -- devolve 400/704
          // "Parameter error". Parar aqui na pagina 242 era o ItemCode
          // "REMESSA EXPOSICAO" (com C-cedilha e til), fixo na base: todo ciclo
          // morria no mesmo ponto. Enviando o cursor SEM acento a consulta
          // responde 200 e devolve as MESMAS linhas (o MySQL compara sem
          // diferenciar acentuacao) -- validado: pc='REMESSA EXPOSICAO' retornou
          // os itens "REMESSA EXPOSICAO" com C-cedilha. Nao era a contagem de
          // ocorrencias do placeholder, como se suspeitou antes.
          const semAcento = (s) => {
            const t = String(s)
            try {
              if (typeof t.normalize === 'function') {
                return t.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
              }
            } catch (_) {}
            const mapa = {
              À: 'A',
              Á: 'A',
              Â: 'A',
              Ã: 'A',
              Ä: 'A',
              È: 'E',
              É: 'E',
              Ê: 'E',
              Ë: 'E',
              Ì: 'I',
              Í: 'I',
              Î: 'I',
              Ï: 'I',
              Ò: 'O',
              Ó: 'O',
              Ô: 'O',
              Õ: 'O',
              Ö: 'O',
              Ù: 'U',
              Ú: 'U',
              Û: 'U',
              Ü: 'U',
              Ç: 'C',
              Ñ: 'N',
              à: 'A',
              á: 'A',
              â: 'A',
              ã: 'A',
              ä: 'A',
              è: 'E',
              é: 'E',
              ê: 'E',
              ë: 'E',
              ì: 'I',
              í: 'I',
              î: 'I',
              ï: 'I',
              ò: 'O',
              ó: 'O',
              ô: 'O',
              õ: 'O',
              ö: 'O',
              ù: 'U',
              ú: 'U',
              û: 'U',
              ü: 'U',
              ç: 'C',
              ñ: 'N',
            }
            return t.replace(/[^\x00-\x7F]/g, (ch) => mapa[ch] || ch)
          }
          const escParam = (v) => semAcento(v).replace(/'/g, "''")
          const param =
            "pc='" + escParam(pc) + "'&pc='" + escParam(pc) + "'&pw='" + escParam(pw) + "'"
          const param2 = "pc='" + escParam(pc) + "'&pw='" + escParam(pw) + "'"
          // RETRY TRANSIENTE: uma unica falha 4xx/5xx na fronteira do keyset nao
          // derruba a rodada inteira (241 paginas ja lidas sao descartadas). Uma
          // segunda falha CONSECUTIVA no MESMO cursor encerra a coleta.
          let r = null
          let ultimaFalha = ''
          for (let tent = 1; tent <= 2; tent++) {
            r = slCall(
              'POST',
              "/SQLQueries('" + SQL_CODE + "')/List",
              { ParamList: tent === 1 ? param : param2 },
              90,
            )
            if (r.status === 200) break
            ultimaFalha = 'pagina ' + pagina + ' HTTP ' + r.status + ' — ' + r.raw.slice(0, 300)
            console.log(
              '[atualizar-estoque] pagina ' +
                pagina +
                ' falhou (tentativa ' +
                tent +
                '): HTTP ' +
                r.status +
                '. Cursor: pc=' +
                JSON.stringify(pc) +
                ' pw=' +
                JSON.stringify(pw) +
                '. Repetindo imediatamente.',
            )
            r = null
          }
          if (r === null) throw new Error(ultimaFalha)
          const vals = (r.json && r.json.value) || (Array.isArray(r.json) ? r.json : [])
          if (!vals.length) break
          for (let i = 0; i < vals.length; i++) rows.push(vals[i])
          const ult = vals[vals.length - 1]
          pc = String(ult.codigo_item || '')
          pw = String(ult.deposito || '')
          if (pagina % 25 === 0) renovarTrava()
          if (vals.length < TOP_N) break
        }
        if (pagina > MAX_PAGINAS) {
          throw new Error(
            'limite de ' + MAX_PAGINAS + ' paginas atingido (possivel loop de keyset)',
          )
        }
      } catch (lErr) {
        logout()
        return falhar('Execucao da consulta ' + SQL_CODE, String(lErr.message || lErr))
      }
      const duracaoColeta = Date.now() - tColeta

      // 5) GUARDA anti-base-vazia / consulta parcial
      if (!rows.length || rows.length < MIN_LINHAS) {
        logout()
        $app
          .logger()
          .warn('sap_coleta_estoque: retorno suspeito, base preservada', 'linhas', rows.length)
        return falhar(
          'Retorno vazio/parcial',
          'SAP retornou ' + rows.length + ' linha(s). Base NAO alterada.',
        )
      }

      // 6) MAPEAMENTO para a colecao estoque_sap
      const num = (v) => {
        const n = Number(v)
        return isFinite(n) ? n : 0
      }
      const dataCurta = (v) => {
        const s = String(v || '').trim()
        if (!/^\d{4}-\d{2}-\d{2}/.test(s)) return ''
        return s.slice(0, 10) + ' 00:00:00.000Z'
      }
      const depositoNorm = (v) => {
        const s = String(v || '').trim()
        const n = parseInt(s, 10)
        return isFinite(n) ? String(n) : s
      }

      const registros = []
      const vistos = {}
      const codigosVistos = {}
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i]
        const codigo = String(r.codigo_item || '').trim()
        if (!codigo) continue
        const dep = depositoNorm(r.deposito)
        const chave = codigo + '||' + dep
        if (vistos[chave]) continue
        vistos[chave] = 1
        codigosVistos[codigo] = 1
        const cg = String(r.codigo_grupo == null ? '' : r.codigo_grupo).trim()
        registros.push({
          codigo_item: codigo,
          descricao_item: String(r.descricao_item || ''),
          descricao_ingles: String(r.descricao_ingles || ''),
          codigo_grupo: cg,
          nome_grupo: String(grupos[cg] || ''),
          codigo_subgrupo: String(r.codigo_subgrupo == null ? '' : r.codigo_subgrupo),
          nome_subgrupo: String(r.nome_subgrupo || ''),
          item_code: String(r.item_code || ''),
          deposito: dep,
          quantidade_estoque: num(r.quantidade_estoque),
          em_transito: num(r.em_transito),
          pedido_venda: num(r.pedido_venda),
          // IFNULL(a,0)-IFNULL(b,0) e' rejeitado pelo SQL do SL -> calculado aqui
          estoque_liquido: num(r.quantidade_estoque) - num(r.pedido_venda),
          custo_item: num(r.custo_item),
          ultima_venda: dataCurta(r.ultima_venda),
        })
      }
      const itens = Object.keys(codigosVistos).length

      // 7) GRAVACAO — substituicao atomica (sem historico)
      let gravados = 0
      const agoraIso = new Date().toISOString()
      try {
        const col = $app.findCollectionByNameOrId('estoque_sap')
        $app.runInTransaction((txApp) => {
          txApp.db().newQuery('DELETE FROM estoque_sap').execute()
          for (let i = 0; i < registros.length; i++) {
            const r = registros[i]
            const rec = new Record(col)
            rec.set('codigo_item', r.codigo_item)
            if (r.descricao_item) rec.set('descricao_item', r.descricao_item)
            if (r.descricao_ingles) rec.set('descricao_ingles', r.descricao_ingles)
            if (r.codigo_grupo) rec.set('codigo_grupo', r.codigo_grupo)
            if (r.nome_grupo) rec.set('nome_grupo', r.nome_grupo)
            if (r.codigo_subgrupo) rec.set('codigo_subgrupo', r.codigo_subgrupo)
            if (r.nome_subgrupo) rec.set('nome_subgrupo', r.nome_subgrupo)
            if (r.item_code) rec.set('item_code', r.item_code)
            rec.set('deposito', r.deposito)
            rec.set('grupo_item', r.codigo_item)
            rec.set('quantidade_estoque', r.quantidade_estoque)
            rec.set('em_transito', r.em_transito)
            rec.set('pedido_venda', r.pedido_venda)
            rec.set('estoque_liquido', r.estoque_liquido)
            rec.set('custo_item', r.custo_item)
            if (r.ultima_venda) rec.set('ultima_venda', r.ultima_venda)
            rec.set('data_carga', agoraIso)
            txApp.save(rec)
            gravados++
          }
        })
      } catch (txErr) {
        logout()
        return falhar('Gravacao (transacao revertida)', String(txErr.message || txErr))
      }

      logout()

      // 8) HISTORICO DA COLETA — validacao incremental.
      //
      // A gravacao acima e' substituicao total: sem este registro, "a rodada
      // trouxe o mesmo de antes?" so' se responde olhando a base e comparando
      // na mao. Aqui a rodada grava seus agregados e a VARIACAO contra a ultima
      // rodada boa. Uma variacao de linhas grande e' o sinal que a guarda
      // MIN_LINHAS nao pega: uma pagina perdida no keyset devolve 200 linhas a
      // menos, passa da guarda e so' aparece aqui.
      const somaSaldo = Math.round(registros.reduce((s, r) => s + r.estoque_liquido, 0) * 100) / 100
      const semSaldo = registros.filter((r) => r.estoque_liquido === null).length
      const depositosPresentes = {}
      for (let i = 0; i < registros.length; i++) depositosPresentes[registros[i].deposito] = 1

      let variacaoLinhas = 0
      let variacaoSaldo = 0
      let obsHistorico = 'Primeira rodada registrada'
      try {
        const prev = arrayOf(
          new DynamicModel({ linhas: 0, soma_saldo: 0, inserido_em: '', origem: '' }),
        )
        $app
          .db()
          .newQuery(
            'SELECT linhas, soma_saldo, inserido_em, origem FROM estoque_coleta_historico ' +
              "WHERE resultado = 'ok' ORDER BY inserido_em DESC LIMIT 1",
          )
          .all(prev)
        if (prev.length > 0) {
          variacaoLinhas = gravados - Number(prev[0].linhas || 0)
          variacaoSaldo = Math.round((somaSaldo - Number(prev[0].soma_saldo || 0)) * 100) / 100
          const pct =
            Number(prev[0].linhas) > 0
              ? Math.round((variacaoLinhas / Number(prev[0].linhas)) * 1000) / 10
              : 0
          obsHistorico =
            'vs. ' +
            String(prev[0].origem || '?') +
            ' de ' +
            String(prev[0].inserido_em || '?')
              .slice(0, 16)
              .replace('T', ' ') +
            ': ' +
            (variacaoLinhas >= 0 ? '+' : '') +
            variacaoLinhas +
            ' linhas (' +
            (pct >= 0 ? '+' : '') +
            pct +
            '%), saldo ' +
            (variacaoSaldo >= 0 ? '+' : '') +
            variacaoSaldo
        }
      } catch (histErr) {
        console.log(
          '[atualizar-estoque] aviso: nao consegui ler o historico — ' +
            String(histErr.message || histErr),
        )
      }

      try {
        $app
          .db()
          .newQuery(
            'INSERT INTO estoque_coleta_historico (id, origem, resultado, linhas, itens, depositos, ' +
              'soma_estoque, soma_transito, soma_confirmado, soma_saldo, sem_saldo, paginas, duracao_ms, ' +
              'variacao_linhas, variacao_saldo, observacao, data_carga, inserido_em) ' +
              'VALUES ({:id}, {:origem}, {:resultado}, {:linhas}, {:itens}, {:dep}, ' +
              '{:se}, {:st}, {:sc}, {:ss}, {:sem}, {:pag}, {:dur}, ' +
              '{:vl}, {:vs}, {:obs}, {:dc}, {:ie})',
          )
          .bind({
            id: 'cron-' + inicioIso,
            origem: 'cron',
            resultado: 'ok',
            linhas: gravados,
            itens: itens,
            dep: Object.keys(depositosPresentes).length,
            se: Math.round(registros.reduce((s, r) => s + r.quantidade_estoque, 0) * 100) / 100,
            st: Math.round(registros.reduce((s, r) => s + r.em_transito, 0) * 100) / 100,
            sc: Math.round(registros.reduce((s, r) => s + r.pedido_venda, 0) * 100) / 100,
            ss: somaSaldo,
            sem: semSaldo,
            pag: pagina,
            dur: Date.now() - startedAt,
            vl: variacaoLinhas,
            vs: variacaoSaldo,
            obs: obsHistorico,
            dc: agoraIso,
            ie: inicioIso,
          })
          .execute()
        console.log('[atualizar-estoque] HISTORICO: ' + obsHistorico)
      } catch (insErr) {
        console.log(
          '[atualizar-estoque] aviso: falha ao gravar o historico — ' +
            String(insErr.message || insErr),
        )
      }

      const resumo = {
        ok: true,

        linhasSap: rows.length,
        gravados: gravados,
        itens: itens,
        paginas: pagina,
        consulta: estadoConsulta,
        grupos: Object.keys(grupos).length,
        somaEstoque:
          Math.round(registros.reduce((s, r) => s + r.quantidade_estoque, 0) * 100) / 100,
        somaTransito: Math.round(registros.reduce((s, r) => s + r.em_transito, 0) * 100) / 100,
        somaConfirmado: Math.round(registros.reduce((s, r) => s + r.pedido_venda, 0) * 100) / 100,
        valorImobilizado:
          Math.round(registros.reduce((s, r) => s + r.quantidade_estoque * r.custo_item, 0) * 100) /
          100,
        duracaoColetaMs: duracaoColeta,
        duracaoMs: Date.now() - startedAt,
      }
      console.log(
        '[atualizar-estoque] OK: ' +
          gravados +
          ' linhas gravadas, ' +
          Object.keys(grupos).length +
          ' grupos, ' +
          pagina +
          ' paginas, ' +
          (Date.now() - startedAt) +
          'ms.',
      )
      logAction(
        'sap_coleta_estoque_ok',
        'Coleta concluida em ' +
          inicioIso +
          ': ' +
          gravados +
          ' linhas gravadas (' +
          itens +
          ' item/deposito, ' +
          pagina +
          ' paginas) em ' +
          resumo.duracaoMs +
          'ms. ' +
          obsHistorico,
      )
      $app.logger().info('sap_coleta_estoque: ok', 'gravados', gravados, 'ms', resumo.duracaoMs)
      soltarTrava('ultima coleta ok: ' + gravados + ' linhas')
      return resumo
    } catch (fatalErr) {
      try {
        logout()
      } catch (e2) {
        /* ignore */
      }
      soltarTrava('ultima coleta falhou: ' + String(fatalErr.message || fatalErr).slice(0, 150))
      return falhar('Erro inesperado', String(fatalErr.message || fatalErr))
    }
  },
  'sap_coleta_estoque_real',
)
