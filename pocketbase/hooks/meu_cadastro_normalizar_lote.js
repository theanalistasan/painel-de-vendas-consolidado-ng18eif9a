// meu_cadastro_normalizar_lote.js — NORMALIZAR NOVO (cnpj.ws) a partir da
// Visão geral (Meu Cadastro Roland), etapas 7 e 11 do bloco
// "Pendentes - Clientes Ativos" — ROTA MANUAL + JOB AUTOMÁTICO NO MESMO ARQUIVO.
//
//   ROTA  POST /backend/v1/meu-cadastro/visao-geral/normalizar-lote (clique)
//         body: {"etapa": 7 | 11, "cursor": "id-último-processado (opcional)", "lote": 3}
//         body: {"auto": true}  (modo tick — o cron chama com X-Sap-Sync-Key)
//   CRON  'normalizar_auto' — '*/1 11-22 * * 1-6' (um lote por minuto, uma
//         etapa de cada, cursores próprios — ver JANELA abaixo)
//   resp: {"etapa":N,"total":N,"processados":N,"restam":N,"tem_mais":bool,
//          "proximo_cursor":"id","normalizados":N,"divergencias":N,"ddd":N,
//          "sem_dados":N,"falhas":N,"parou_rate_limit":bool,"erros":[...]}
//
// O QUE FAZ (pedido Silvio, 26/12/2026 — "Normalizar novo"):
//   1. Consulta o CNPJ do cadastro na cnpj.ws (fonte PRINCIPAL = Receita
//      Federal via API pública gratuita, 3 req/min, sem chave). ReceitaWS
//      descartada; BrasilAPI descartada (campos incorretos).
//   2. TRAZ da Receita (cnpj.ws) para os campos rf_* VAZIOS: razão social,
//      nome fantasia, logradouro, número, bairro, município, UF, CEP,
//      telefone (DDD+fone), e-mail e situação cadastral. rf_* vazio nunca
//      fica inventado: só entra o que a API devolveu.
//   3. REGRA DE SEMELHANÇA (trava conservadora, Jaro-Winkler sobre texto
//      normalizado >= 0.88): compara o CADASTRO SAP atual com o que a
//      Receita trouxe. Semelhante = diferença de grafia → normalizável (o
//      valor da Receita fica em rf_* e a aprovação existente leva ao SAP).
//      Divergência REAL (logradouro/número/CEP/município/UF/razão social
//      diferente) NÃO sobrescreve nada do SAP: seta div_<campo>='S' e
//      incrementa n_divergencias — mecanismo EXISTENTE da Fila de
//      Pendências (mesma coleção pendencia_cadastro, sem coleção nova).
//      SAP_* nunca é alterado aqui — nada vai ao SAP automaticamente; a
//      gravação no SAP continua sendo pelo fluxo de aprovação existente.
//   4. DDD VAZIO: sap_telefone/sap_celular com 8-9 dígitos (sem DDD) ganham
//      o DDD inferido do município+UF (mapa curado IBGE/ANATEL embutido
//      abaixo; DF usa 61). Município fora do mapa → NÃO preenche (nunca
//      inventar DDD). Inscrição estadual NÃO existe em API pública (dado
//      SEFAZ) — não há campo nem fonte: verificação manual pela Fila.
//   5. ENTREGA/COBRANÇA: endereços de entrega/cobrança do SAP (BPAddresses)
//      não são legíveis por nenhuma rota do painel (só no SAP). A checagem
//      aplicável localmente é a comparação do endereço principal; a
//      limitação está registrada no relatório do ciclo.
//
// FILTRO DA ETAPA (mesma base da Visão geral — Ativo + Cliente por
// tipos_cliente ligando codigo_pn = card_code, CNPJ de 14 dígitos, sem
// fornecedor F e sem a PF C00140):
//   etapa 7  -> n_divergencias >= 1   etapa 11 -> n_divergencias = 0
//
// ── POR QUE TUDO DENTRO DO CORPO DO CALLBACK (correção 0.0.933) ────────────
// Medido EM PRODUÇÃO (logs/audit de 22:21–22:25 UTC):
//   - tick chamando processarLoteNormalizar(...) DIRETO (identificador de
//     topo) -> HTTP 400 "Something went wrong" (ReferenceError na VM da
//     requisição);
//   - tick lendo globalThis.__NORMALIZAR_LOTE__ -> 200 com
//     "tick: Cannot read property 'normalizarAutoTick' of undefined or
//     null": o globalThis publicado no TOPO do arquivo NÃO é visível dentro
//     do callback da rota (pool de VM isolado). O comentário antigo, que
//     dizia que isso era o "padrão __ROUTE_GUARDS__ provado", NÃO vale para
//     este caso.
// REGRA APLICADA (a que funcionou na rota manual em produção, 0.0.926–0.0.930):
// TODA a lógica usada pela rota (helpers, processarLoteNormalizar,
// normalizarAutoTick, gravaAuditNormalizar) vive DENTRO do corpo do callback
// da ÚNICA rota, que atende DOIS modos pelo body:
//   {"etapa":7|11, "cursor":"...", "lote":3} -> modo MANUAL (mesma URL e
//      mesma resposta de sempre — o frontend não mudou);
//   {"auto":true}                            -> modo TICK (cursores do
//      audit_logs, etapas 7 e 11, yield pós-clique manual).
// O cron é AUTORSSUFICIENTE (nenhum globalThis, nenhum identificador de
// topo — padrão cron_pedidos_horario.js) e chama a rota por HTTP interno com
// X-Sap-Sync-Key, body {"auto":true}. Nenhuma rota separada de tick.
//
// ── ESTADO DO CRON (coleção audit_logs EXISTENTE — sem migration) ──────────
//   - CURSORES: UM registro action='normalizar_auto_estado' cujo `details`
//     é JSON {"c7": id, "c11": id} — criado no primeiro tick com progresso e
//     ATUALIZADO (upsert) a cada tick que avança o cursor. Sem cursor
//     persistido o tick recomeçaria do zero e nunca passaria do primeiro
//     SELECT (LIMIT lote*4+6).
//   - YIELD PARA O USUÁRIO: a rota manual grava action='normalizar_lote_manual'
//     a cada clique. O tick do cron LÊ o registro manual mais recente e se
//     ele tem menos de 120 s, PULA o tick — o cron nunca compete com um
//     "Continuar lote" ativo.
//   - SEM EMPILHAR: o tick é síncrono e grava estado só no FIM — um tick
//     travado não deixa flag "rodando" para o próximo empilhar; ele simples
//     -mente não gravou cursor e o tick seguinte refaz do último cursor
//     gravado (idempotente). Barreira extra: flag em memória
//     (globalThis.__NORMALIZAR_AUTO_RUN__, best-effort DENTRO da mesma
//     execução) + o tick pula a etapa 11 se a etapa 7 já consumiu 30 s —
//     um tick nunca passa de ~60 s, o intervalo.
//
// ── JANELA (REGRA FIXA DO PROJETO, Silvio) ─────────────────────────────────
// Nenhuma automação roda entre 20:00 e 08:00 de segunda a SÁBADO, horário de
// Brasília (BRT = UTC-3, sem horário de verão). Janela permitida em UTC ≈
// 11:00–22:59, seg–sab. O agendamento NÃO dispara domingo e NÃO dispara à
// noite: '*/1 11-22 * * 1-6' = a cada minuto, seg-sab, 11:00–22:59 UTC
// (= 08:00–19:59 BRT). A hora 23 UTC (20:00 BRT) está fora do range 11-22.
//
// IMPORTANTE (JSVM): no topo deste arquivo há APENAS o cronAdd e o
// routerAdd — nenhuma função compartilhada de topo, nenhum globalThis.
// DynamicModel: campos numéricos inicializados como '' e convertidos em JS
// (toNum) — nunca 0/0.0 no shape.

// ─── O CRON: autossuficiente (padrão provado cron_pedidos_horario.js) ──────
// NADA de globalThis aqui e nenhum identificador de topo (callback do cron
// roda em VM isolada — erro medido em 0.0.930/0.0.931). O callback contém só
// a chamada HTTP interna à rota /normalizar-lote com {"auto":true} e a chave
// de serviço, e registra o rastro no audit_logs. Nunca lança.
// Janela: '*/1 11-22 * * 1-6' = a cada minuto, seg-sab, 11:00–22:59 UTC
// (= 08:00–19:59 BRT). Domingo e a noite ficam fora (regra fixa do Silvio).
cronAdd('normalizar_auto', '*/1 11-22 * * 1-6', () => {
  const INICIO = new Date().toISOString()
  const chave = $secrets.get('SAP_SYNC_KEY') || ''
  const BASE = 'https://painel-de-vendas-consolidado-41ef1.shrd03.internal.goskip.dev/backend/v1'
  let status = 0
  let json = null
  let erro = ''
  try {
    const res = $http.send({
      url: BASE + '/meu-cadastro/visao-geral/normalizar-lote',
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Sap-Sync-Key': chave },
      body: JSON.stringify({ auto: true }),
      timeout: 55,
    })
    status = Number(res.statusCode) || 0
    try {
      json = res.json
    } catch (_) {
      json = null
    }
  } catch (errC) {
    erro = String((errC && errC.message) || errC).slice(0, 200)
  }
  console.log('[normalizar-auto] cron HTTP status=' + status + (erro ? ' erro=' + erro : ''))
  try {
    const aCol = $app.findCollectionByNameOrId('audit_logs')
    const aRec = new Record(aCol)
    aRec.set('user_email', 'sistema@normalizar-auto')
    aRec.set('user_name', 'Normalizar Automático')
    aRec.set('action', 'normalizar_auto_cron')
    aRec.set(
      'details',
      ('tick ' + INICIO + ' HTTP ' + status + ' ' + JSON.stringify(json || { erro: erro })).slice(
        0,
        4000,
      ),
    )
    $app.save(aRec)
  } catch (_) {}
})

// ─── A ÚNICA ROTA: manual E tick (toda a lógica DENTRO do callback) ────────
routerAdd('POST', '/backend/v1/meu-cadastro/visao-geral/normalizar-lote', (e) => {
  // ── 0) AUTENTICAÇÃO: usuário logado (frontend) OU chave de serviço (cron).
  const chaveCron = $secrets.get('SAP_SYNC_KEY') || ''
  const chaveRecebida = e.request.header.get('X-Sap-Sync-Key') || ''
  const ehServico = !!chaveCron && chaveRecebida === chaveCron
  if (!ehServico && !e.auth) {
    throw new ApiError(401, 'Acesso restrito: usuário logado ou X-Sap-Sync-Key.')
  }

  let body = {}
  try {
    body = e.requestInfo().body || {}
  } catch (_) {
    body = {}
  }

  // ── AUDIT: rastro de cada execução (coleção audit_logs existente) ─────────
  // A rota manual grava 'normalizar_lote_manual' a cada clique (é o sinal que
  // o cron usa para se AFASTAR de um usuário ativo). Nunca lança.
  const gravaAuditNormalizar = function (action, details, auth) {
    try {
      const col = $app.findCollectionByNameOrId('audit_logs')
      const rec = new Record(col)
      let email = 'sistema@normalizar-auto'
      let nome = 'Normalizar Automático'
      if (auth) {
        try {
          const em = String(auth.getString('email') || '').trim()
          if (em) email = em
        } catch (_) {}
        try {
          const nm = String(auth.getString('name') || '').trim()
          if (nm) nome = nm
        } catch (_) {}
      }
      rec.set('user_email', email)
      rec.set('user_name', nome)
      rec.set('action', action)
      rec.set('details', String(details || '').slice(0, 4000))
      $app.save(rec)
      return true
    } catch (errA) {
      console.warn('[normalizar-lote] audit falhou: ' + String(errA))
      return false
    }
  }

  // ─── FUNÇÃO COMPARTILHADA: processa UM lote de UMA etapa ───────────────────
  // Chamada pelo modo manual (origem='manual') e pelo tick (origem='cron').
  // Nunca lança: devolve o objeto de resultado ou {erro, http}.
  const processarLoteNormalizar = function (opts) {
    const toNum = (v) => {
      const n = parseFloat(v)
      return isNaN(n) ? 0 : n
    }
    const limpo = (v) => String(v || '').trim()
    const soDig = (v) => String(v || '').replace(/\D/g, '')
    const normTxt = (s) =>
      String(s || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toUpperCase()
        .replace(/[^A-Z0-9]+/g, ' ')
        .trim()
    const capitalizar = (s) =>
      String(s || '')
        .toLowerCase()
        .replace(/(^|[\s\-\/(])([a-zà-ÿ])/g, (m, p1, p2) => p1 + p2.toUpperCase())
    // Jaro-Winkler (mesma implementação da Visão geral).
    const jw = (a, b) => {
      if (a === b) return 1
      const la = a.length
      const lb = b.length
      if (!la || !lb) return 0
      const md = Math.max(0, Math.floor(Math.max(la, lb) / 2) - 1)
      const ma = []
      const mb = []
      for (let i = 0; i < la; i++) ma.push(false)
      for (let j = 0; j < lb; j++) mb.push(false)
      let m = 0
      for (let i = 0; i < la; i++) {
        const lo = Math.max(0, i - md)
        const hi = Math.min(i + md + 1, lb)
        for (let j = lo; j < hi; j++) {
          if (!mb[j] && a.charCodeAt(i) === b.charCodeAt(j)) {
            ma[i] = true
            mb[j] = true
            m++
            break
          }
        }
      }
      if (!m) return 0
      let t = 0
      let k = 0
      for (let i = 0; i < la; i++) {
        if (ma[i]) {
          while (!mb[k]) k++
          if (a.charCodeAt(i) !== b.charCodeAt(k)) t++
          k++
        }
      }
      const jaro = (m / la + m / lb + (m - t / 2) / m) / 3
      let p = 0
      const lim = Math.min(4, la, lb)
      for (let i = 0; i < lim; i++) {
        if (a.charCodeAt(i) === b.charCodeAt(i)) p++
        else break
      }
      return jaro + p * 0.1 * (1 - jaro)
    }
    // TRAVA DE SEMELHANÇA (conservadora): >= 0.88 no Jaro-Winkler OU igualdade.
    // Abaixo disso = divergência real → Fila, sem sobrescrever o cadastro.
    const LIMIAR_SEMELHANCA = 0.88
    const semelhante = (a, b) => {
      const x = normTxt(a)
      const y = normTxt(b)
      if (!x || !y) return false
      return x === y || jw(x, y) >= LIMIAR_SEMELHANCA
    }

    // MAPA CURADO IBGE/ANATEL: DDD por "MUNICIPIO|UF" (chave normalizada).
    // Capitais + maiores municípios; município ausente → não preenche.
    const DDD_MUNICIPIO = {
      'BRASILIA|DF': '61',
      'SAO PAULO|SP': '11',
      'GUARULHOS|SP': '11',
      'OSASCO|SP': '11',
      'SANTO ANDRE|SP': '11',
      'SAO BERNARDO DO CAMPO|SP': '11',
      'SAO CAETANO DO SUL|SP': '11',
      'DIADEMA|SP': '11',
      'MAUA|SP': '11',
      'RIBEIRAO PIRES|SP': '11',
      'RIO GRANDE DA SERRA|SP': '11',
      'SUZANO|SP': '11',
      'MOGI DAS CRUZES|SP': '11',
      'POA|SP': '11',
      'FERRAZ DE VASCONCELOS|SP': '11',
      'ITAQUAQUECETUBA|SP': '11',
      'ARUJA|SP': '11',
      'JUNDIAI|SP': '11',
      'ITU|SP': '11',
      'SALTO|SP': '11',
      'ITAPEVI|SP': '11',
      'CARAPICUIBA|SP': '11',
      'BARUERI|SP': '11',
      'SANTANA DE PARNAIBA|SP': '11',
      'COTIA|SP': '11',
      'JANDIRA|SP': '11',
      'ITAPECERICA DA SERRA|SP': '11',
      'EMBU DAS ARTES|SP': '11',
      'TABOAO DA SERRA|SP': '11',
      'CAIEIRAS|SP': '11',
      'FRANCO DA ROCHA|SP': '11',
      'FRANCISCO MORATO|SP': '11',
      'CAJAMAR|SP': '11',
      'SANTOS|SP': '13',
      'SAO VICENTE|SP': '13',
      'GUARUJA|SP': '13',
      'PRAIA GRANDE|SP': '13',
      'CUBATAO|SP': '13',
      'BERTIOGA|SP': '13',
      'MONGAGUA|SP': '13',
      'ITANHAEM|SP': '13',
      'PERUIBE|SP': '13',
      'SAO JOSE DOS CAMPOS|SP': '12',
      'TAUBATE|SP': '12',
      'CACAPAVA|SP': '12',
      'PINDAMONHANGABA|SP': '12',
      'GUARATINGUETA|SP': '12',
      'APARECIDA|SP': '12',
      'LORENA|SP': '12',
      'CRUZEIRO|SP': '12',
      'CAMPOS DO JORDAO|SP': '12',
      'JACAREI|SP': '12',
      'SAO SEBASTIAO|SP': '12',
      'CARAGUATATUBA|SP': '12',
      'UBATUBA|SP': '12',
      'ILHABELA|SP': '12',
      'CAMPINAS|SP': '19',
      'PIRACICABA|SP': '19',
      'LIMEIRA|SP': '19',
      'AMERICANA|SP': '19',
      'SANTA BARBARA D OESTE|SP': '19',
      'NOVA ODESSA|SP': '19',
      'SUMARE|SP': '19',
      'HORTOLANDIA|SP': '19',
      'PAULINIA|SP': '19',
      'VALINHOS|SP': '19',
      'VINHEDO|SP': '19',
      'LOUVEIRA|SP': '19',
      'ITATIBA|SP': '19',
      'INDAIATUBA|SP': '19',
      'MONTE MOR|SP': '19',
      'COSMOPOLIS|SP': '19',
      'MOGI GUACU|SP': '19',
      'MOGI MIRIM|SP': '19',
      'RIO CLARO|SP': '19',
      'ARARAS|SP': '19',
      'LEME|SP': '19',
      'JAGUARIUNA|SP': '19',
      'AMPARO|SP': '19',
      'BRAGANCA PAULISTA|SP': '19',
      'ATIBAIA|SP': '19',
      'RIBEIRAO PRETO|SP': '16',
      'SAO CARLOS|SP': '16',
      'ARARAQUARA|SP': '16',
      'MATAO|SP': '16',
      'CATANDUVA|SP': '17',
      'SAO JOSE DO RIO PRETO|SP': '17',
      'MIRASSOL|SP': '17',
      'VOTUPORANGA|SP': '17',
      'FERNANDOPOLIS|SP': '17',
      'ANDRADINA|SP': '17',
      'BIRIGUI|SP': '18',
      'ARACATUBA|SP': '18',
      'LINS|SP': '14',
      'BAURU|SP': '14',
      'JAU|SP': '14',
      'PEDERNEIRAS|SP': '14',
      'BOTUCATU|SP': '14',
      'AVARE|SP': '14',
      'OURINHOS|SP': '14',
      'MARILIA|SP': '14',
      'TUPA|SP': '14',
      'ASSIS|SP': '18',
      'PRESIDENTE PRUDENTE|SP': '18',
      'ADAMANTINA|SP': '18',
      'DRACENA|SP': '18',
      'SOROCABA|SP': '15',
      'TATUI|SP': '15',
      'BOITUVA|SP': '15',
      'PORTO FELIZ|SP': '15',
      'CAPAO BONITO|SP': '15',
      'ITAPEVA|SP': '15',
      'ITARARE|SP': '15',
      'RIO DE JANEIRO|RJ': '21',
      'NITEROI|RJ': '21',
      'SAO GONCALO|RJ': '21',
      'DUQUE DE CAXIAS|RJ': '21',
      'NOVA IGUACU|RJ': '21',
      'MAGE|RJ': '21',
      'ITAGUAI|RJ': '21',
      'SEROPEDICA|RJ': '21',
      'QUEIMADOS|RJ': '21',
      'JAPERI|RJ': '21',
      'BELFORD ROXO|RJ': '21',
      'SAO JOAO DE MERITI|RJ': '21',
      'MESQUITA|RJ': '21',
      'NILOPOLIS|RJ': '21',
      'PETROPOLIS|RJ': '24',
      'TERESOPOLIS|RJ': '24',
      'NOVA FRIBURGO|RJ': '22',
      'CABO FRIO|RJ': '22',
      'ARARUAMA|RJ': '22',
      'BARRA DO PIRAI|RJ': '24',
      'VOLTA REDONDA|RJ': '24',
      'BARRA MANSA|RJ': '24',
      'RESENDE|RJ': '24',
      'QUATIS|RJ': '24',
      'ANGRA DOS REIS|RJ': '24',
      'CAMPOS DOS GOYTACAZES|RJ': '22',
      'MACAE|RJ': '22',
      'BELO HORIZONTE|MG': '31',
      'CONTAGEM|MG': '31',
      'BETIM|MG': '31',
      'IBIRITE|MG': '31',
      'SARZEDO|MG': '31',
      'SABARA|MG': '31',
      'NOVA LIMA|MG': '31',
      'RIBEIRAO DAS NEVES|MG': '31',
      'MATEUS LEME|MG': '31',
      'ITAUNA|MG': '31',
      'SETE LAGOS|MG': '31',
      'MATOZINHOS|MG': '31',
      'PEDRO LEOPOLDO|MG': '31',
      'VESPASIANO|MG': '31',
      'SANTA LUZIA|MG': '31',
      'SAO JOSE DA LAPA|MG': '31',
      'LAGOA SANTA|MG': '31',
      'CONFINS|MG': '31',
      'UBERLANDIA|MG': '34',
      'UBERABA|MG': '34',
      'ARAXA|MG': '34',
      'PATOS DE MINAS|MG': '34',
      'PATROCINIO|MG': '34',
      'JUIZ DE FORA|MG': '32',
      'VARGINHA|MG': '35',
      'POCOS DE CALDAS|MG': '35',
      'ALFENAS|MG': '35',
      'MACHADO|MG': '35',
      'GUAXUPE|MG': '35',
      'SAO SEBASTIAO DO PARAISO|MG': '35',
      'PASSOS|MG': '35',
      'DIVINOPOLIS|MG': '37',
      'ITUIUTABA|MG': '34',
      'ITURAMA|MG': '34',
      'FRUTAL|MG': '34',
      'ARAGUARI|MG': '34',
      'MONTE CARMELO|MG': '34',
      'GOVERNADOR VALADARES|MG': '33',
      'TIMOTEO|MG': '31',
      'CORONEL FABRICIANO|MG': '31',
      'IPATINGA|MG': '31',
      'CARATINGA|MG': '33',
      'MANHUACU|MG': '33',
      'TEOFILO OTONI|MG': '33',
      'MONTES CLAROS|MG': '38',
      'FORMIGA|MG': '37',
      'LAVRAS|MG': '35',
      'CURVELO|MG': '38',
      'UNAI|MG': '34',
      'PARACATU|MG': '34',
      'JOAO MONLEVADE|MG': '31',
      'CONGONHAS|MG': '31',
      'OURO PRETO|MG': '31',
      'MARIANA|MG': '31',
      'ITABIRA|MG': '31',
      'SAO JOAO DEL REI|MG': '32',
      'BARBACENA|MG': '32',
      'MURIAE|MG': '32',
      'LEOPOLDINA|MG': '32',
      'CATAGUASES|MG': '32',
      'UBA|MG': '32',
      'VITORIA|ES': '27',
      'VILA VELHA|ES': '27',
      'SERRA|ES': '27',
      'CARIACICA|ES': '27',
      'VIANA|ES': '27',
      'GUARAPARI|ES': '27',
      'LINHARES|ES': '27',
      'COLATINA|ES': '27',
      'BARRA DE SAO FRANCISCO|ES': '27',
      'NOVA VENECIA|ES': '27',
      'ARACRUZ|ES': '27',
      'SAO MATEUS|ES': '27',
      'CURITIBA|PR': '41',
      'SAO JOSE DOS PINHAIS|PR': '41',
      'ARAUCARIA|PR': '41',
      'COLOMBO|PR': '41',
      'PINHAIS|PR': '41',
      'ALMIRANTE TAMANDARE|PR': '41',
      'CAMPO LARGO|PR': '41',
      'FAZENDA RIO GRANDE|PR': '41',
      'PONTA GROSSA|PR': '42',
      'GUARAPUAVA|PR': '42',
      'TELEMACO BORBA|PR': '42',
      'CASTRO|PR': '42',
      'APUCARANA|PR': '43',
      'LONDRINA|PR': '43',
      'MARINGA|PR': '44',
      'CAMBE|PR': '43',
      'ROLANDIA|PR': '43',
      'ARAPONGAS|PR': '43',
      'SARANDI|PR': '44',
      'MARIALVA|PR': '44',
      'PAICANDU|PR': '44',
      'PARANAGUA|PR': '41',
      'MATINHOS|PR': '41',
      'GUARATUBA|PR': '41',
      'TOLEDO|PR': '45',
      'CASCAVEL|PR': '45',
      'FOZ DO IGUACU|PR': '45',
      'CIANORTE|PR': '44',
      'PARANAVAI|PR': '44',
      'PATO BRANCO|PR': '46',
      'FRANCISCO BELTAO|PR': '46',
      'DOIS VIZINHOS|PR': '46',
      'CORNELIO PROCOPIO|PR': '43',
      'BANDEIRANTES|PR': '43',
      'IBIPORA|PR': '43',
      'PRUDENTOPOLIS|PR': '42',
      'UNIAO DA VITORIA|PR': '42',
      'CAMPO GRANDE|MS': '67',
      'DOURADOS|MS': '67',
      'TRES LAGOAS|MS': '67',
      'NAVIRAI|MS': '67',
      'NOVA ANDRADINA|MS': '67',
      'AQUIDAUANA|MS': '67',
      'MARACAJU|MS': '67',
      'CORUMBA|MS': '67',
      'PONTA PORA|MS': '67',
      'GOIANIA|GO': '62',
      'APARECIDA DE GOIANIA|GO': '62',
      'ANAPOLIS|GO': '62',
      'RIO VERDE|GO': '64',
      'JATAI|GO': '64',
      'CALDAS NOVAS|GO': '62',
      'SENADOR CANEDO|GO': '62',
      'CIDADE OCIDENTAL|GO': '61',
      'LUZIANIA|GO': '61',
      'VALPARAISO DE GOIAS|GO': '61',
      'FORMOSA|GO': '61',
      'TRINDADE|GO': '62',
      'GOIANESIA|GO': '62',
      'JARAGUA|GO': '62',
      'PIRENOPOLIS|GO': '62',
      'CATALAO|GO': '64',
      'CRISTALINA|GO': '61',
      'IPAMERI|GO': '62',
      'CUIABA|MT': '65',
      'VARZEA GRANDE|MT': '65',
      'RONDONOPOLIS|MT': '65',
      'SINOP|MT': '66',
      'SORRISO|MT': '66',
      'CACERES|MT': '65',
      'TANGARA DA SERRA|MT': '65',
      'ALTA FLORESTA|MT': '66',
      'PRIMAVERA DO LESTE|MT': '65',
      'NOVA MUTUM|MT': '65',
      'LUCAS DO RIO VERDE|MT': '65',
      'BARRA DO GARCAS|MT': '65',
      'PONTES E LACERDA|MT': '65',
      'COLIDER|MT': '66',
      'DIAMANTINO|MT': '65',
      'SALVADOR|BA': '71',
      'FEIRA DE SANTANA|BA': '75',
      'VITORIA DA CONQUISTA|BA': '77',
      'ILHEUS|BA': '73',
      'ITABUNA|BA': '73',
      'JEQUIE|BA': '73',
      'JUAZEIRO|BA': '74',
      'CAMACARI|BA': '71',
      'DIAS D AVILA|BA': '71',
      'ALAGOINHAS|BA': '75',
      'BARREIRAS|BA': '77',
      'LUIS EDUARDO MAGALHAES|BA': '77',
      'BRUMADO|BA': '77',
      'GUANAMBI|BA': '77',
      'BOM JESUS DA LAPA|BA': '77',
      'PAULO AFONSO|BA': '74',
      'PORTO SEGURO|BA': '73',
      'EUNAPOLIS|BA': '73',
      'TEIXEIRA DE FREITAS|BA': '73',
      'VALENCA|BA': '75',
      'ARACAJU|SE': '79',
      'NOSSA SENHORA DO SOCORRO|SE': '79',
      'LAGARTO|SE': '79',
      'ITABAIANA|SE': '79',
      'ESTANCIA|SE': '79',
      'PROPRIA|SE': '79',
      'SAO CRISTOVAO|SE': '79',
      'MACEIO|AL': '82',
      'ARAPIRACA|AL': '82',
      'RIO LARGO|AL': '82',
      'PENEDO|AL': '82',
      'PALMEIRA DOS INDIOS|AL': '82',
      'RECIFE|PE': '81',
      'JABOATAO DOS GUARARAPES|PE': '81',
      'OLINDA|PE': '81',
      'PAULISTA|PE': '81',
      'CAMARAGIBE|PE': '81',
      'ABREU E LIMA|PE': '81',
      'IGARASSU|PE': '81',
      'MORENO|PE': '81',
      'CARPINA|PE': '81',
      'GOIANA|PE': '81',
      'TIMBAUBA|PE': '81',
      'CARUARU|PE': '81',
      'BELO JARDIM|PE': '81',
      'SANTA CRUZ DO CAPIBARIBE|PE': '81',
      'VITORIA DE SANTO ANTAO|PE': '81',
      'GRAVATA|PE': '81',
      'GARANHUNS|PE': '87',
      'PETROLINA|PE': '87',
      'OURICURI|PE': '87',
      'ARCOVERDE|PE': '87',
      'SALGUEIRO|PE': '87',
      'SERRA TALHADA|PE': '87',
      'AFOGADOS DA INGAZEIRA|PE': '87',
      'PESQUEIRA|PE': '87',
      'ESCADA|PE': '81',
      'PALMARES|PE': '81',
      'BEZERROS|PE': '81',
      'LIMOEIRO|PE': '81',
      'SURUBIM|PE': '81',
      'CABO DE SANTO AGOSTINHO|PE': '81',
      'IPOJUCA|PE': '81',
      'ITAMBE|PE': '87',
      'JOAO PESSOA|PB': '83',
      'BAYEUX|PB': '83',
      'SANTA RITA|PB': '83',
      'CABEDELO|PB': '83',
      'CAMPINA GRANDE|PB': '83',
      'GUARABIRA|PB': '83',
      'SOUSA|PB': '83',
      'CAJAZEIRAS|PB': '83',
      'PATOS|PB': '83',
      'MONTEIRO|PB': '83',
      'CONDE|PB': '83',
      'ALHANDRA|PB': '83',
      'NATAL|RN': '84',
      'PARNAMIRIM|RN': '84',
      'SAO GONCALO DO AMARANTE|RN': '84',
      'MACAIBA|RN': '84',
      'CEARA MIRIM|RN': '84',
      'MOSSORO|RN': '84',
      'PAU DOS FERROS|RN': '84',
      'SANTA CRUZ|RN': '84',
      'FORTALEZA|CE': '85',
      'CAUCAIA|CE': '85',
      'MARACANAU|CE': '85',
      'EUSEBIO|CE': '85',
      'AQUIRAZ|CE': '85',
      'ITAITINGA|CE': '85',
      'MARANGUAPE|CE': '85',
      'SOBRAL|CE': '88',
      'JUAZEIRO DO NORTE|CE': '88',
      'CRATO|CE': '88',
      'BARBALHA|CE': '88',
      'QUIXADA|CE': '88',
      'RUSSAS|CE': '88',
      'MORADA NOVA|CE': '88',
      'ITAPIPOCA|CE': '88',
      'IGUATU|CE': '88',
      'ARACATI|CE': '88',
      'SAO GONCALO DO AMARANTE|CE': '85',
      'SAO LUIS|MA': '98',
      'IMPERATRIZ|MA': '99',
      'TIMON|MA': '86',
      'CAXIAS|MA': '99',
      'CODO|MA': '99',
      'BALSAS|MA': '99',
      'ACAILANDIA|MA': '99',
      'SANTA INES|MA': '99',
      'BACABAL|MA': '99',
      'CAROLINA|MA': '99',
      'SAO JOSE DE RIBAMAR|MA': '98',
      'TERESINA|PI': '86',
      'PARNAIBA|PI': '86',
      'OEIRAS|PI': '89',
      'SAO RAIMUNDO NONATO|PI': '89',
      'FLORIANO|PI': '89',
      'PICOS|PI': '89',
      'BOM JESUS|PI': '89',
      'LUIS CORREIA|PI': '86',
      'MANAUS|AM': '92',
      'TABATINGA|AM': '97',
      'MANACAPURU|AM': '92',
      'IRANDUBA|AM': '92',
      'AUTAZES|AM': '92',
      'PARINTINS|AM': '92',
      'ITACOATIARA|AM': '92',
      'HUMAITA|AM': '97',
      'COARI|AM': '97',
      'BELEM|PA': '91',
      'ANANINDEUA|PA': '91',
      'MARITUBA|PA': '91',
      'SANTAREM|PA': '93',
      'MARABA|PA': '94',
      'PARAUAPEBAS|PA': '94',
      'CANAA DOS CARAJAS|PA': '94',
      'PARAGOMINAS|PA': '91',
      'CASTANHAL|PA': '91',
      'ALTAMIRA|PA': '93',
      'ABAETETUBA|PA': '91',
      'BARCARENA|PA': '91',
      'RIO BRANCO|AC': '68',
      'CRUZEIRO DO SUL|AC': '68',
      'PORTO VELHO|RO': '69',
      'JARU|RO': '69',
      'JI PARANA|RO': '69',
      'ARIQUEMES|RO': '69',
      'CACOAL|RO': '69',
      'VILHENA|RO': '69',
      'PIMENTA BUENO|RO': '69',
      'ESPIGAO DO OESTE|RO': '69',
      'BOA VISTA|RR': '95',
      'RORAINOPOLIS|RR': '95',
      'PALMAS|TO': '63',
      'ARAGUAINA|TO': '63',
      'PORTO NACIONAL|TO': '63',
      'GUARAI|TO': '63',
      'FLORIANOPOLIS|SC': '48',
      'SAO JOSE|SC': '48',
      'PALHOCA|SC': '48',
      'BIGUACU|SC': '48',
      'SAO LOURENCO DO OESTE|SC': '49',
      'JOINVILLE|SC': '47',
      'BLUMENAU|SC': '47',
      'ITAJAI|SC': '47',
      'BALNEARIO CAMBORIU|SC': '47',
      'NAVEGANTES|SC': '47',
      'CAMBORIU|SC': '47',
      'ITAPEMA|SC': '47',
      'PORTO BELLO|SC': '47',
      'CRICIUMA|SC': '48',
      'TUBARAO|SC': '48',
      'LAGES|SC': '49',
      'CHAPECO|SC': '49',
      'RIO DO SUL|SC': '47',
      'TIMBO|SC': '47',
      'POMERODE|SC': '47',
      'INDAIAL|SC': '47',
      'GASPAR|SC': '47',
      'BRUSQUE|SC': '47',
      'JARAGUA DO SUL|SC': '47',
      'GUARAMIRIM|SC': '47',
      'SAO FRANCISCO DO SUL|SC': '47',
      'ARARANGUA|SC': '48',
      'IMBITUBA|SC': '48',
      'BRACO DO NORTE|SC': '48',
      'ORLEANS|SC': '48',
      'CONCORDIA|SC': '49',
      'XAXIM|SC': '49',
      'PINHALZINHO|SC': '49',
      'MARAVILHA|SC': '49',
      'SAUDADES|SC': '49',
      'PORTO UNIAO|SC': '42',
      'MAFRA|SC': '47',
      'RIO NEGRINHO|SC': '47',
      'PORTO BELo|SC': '47',
      'PORTO ALEGRE|RS': '51',
      'CANOAS|RS': '51',
      'GRAVATAI|RS': '51',
      'VIAMAO|RS': '51',
      'ALVORADA|RS': '51',
      'CACHOEIRINHA|RS': '51',
      'SAO LEOPOLDO|RS': '51',
      'SAPOIRANGA|RS': '51',
      'NOVO HAMBURGO|RS': '51',
      'ESTANCIA VELHA|RS': '51',
      'IVOTI|RS': '51',
      'CAMPO BOM|RS': '51',
      'DOIS IRMAOS|RS': '51',
      'PAROBE|RS': '51',
      'TAQUARA|RS': '51',
      'OSORIO|RS': '51',
      'TRAMONTE|RS': '51',
      'CAXIAS DO SUL|RS': '54',
      'FARROUPILHA|RS': '54',
      'BENTO GONCALVES|RS': '54',
      'GARIBALDI|RS': '54',
      'CARLOS BARBOSA|RS': '54',
      'FLORES DA CUNHA|RS': '54',
      'NOVA PRATA|RS': '54',
      'PASSO FUNDO|RS': '54',
      'EREBANGO|RS': '54',
      'PELOTAS|RS': '53',
      'RIO GRANDE|RS': '53',
      'BAGE|RS': '53',
      'SANTA MARIA|RS': '55',
      'CRUZ ALTA|RS': '55',
      'IJUI|RS': '55',
      'SANTA ROSA|RS': '55',
      'TRIUNFO|RS': '55',
      'URUGUAIANA|RS': '55',
      'SANTANA DO LIVRAMENTO|RS': '55',
      'LAJEADO|RS': '51',
      'VENANCIO AIRES|RS': '51',
      'CHARQUEADAS|RS': '51',
      'GUAIBA|RS': '51',
      'ROSARIO DO SUL|RS': '55',
      'SANTIAGO|RS': '55',
      'CACHOEIRA DO SUL|RS': '51',
      'SANANDUVA|RS': '54',
      'VACARIA|RS': '54',
      'FREDERICO WESTPHALEN|RS': '55',
      'PALMEIRA DAS MISSOES|RS': '55',
      'CARAZINHO|RS': '54',
      'NAO ME TOQUE|RS': '55',
      'CANELA|RS': '54',
      'GRAMADO|RS': '54',
      'NOVA PETROPOLIS|RS': '54',
      'SAPIRANGA|RS': '51',
      'ARROIO DO MEIO|RS': '51',
      'ENCANTADO|RS': '51',
      'MUAQUE|RS': '51',
    }
    const dddPorMunicipio = (municipio, uf) => {
      const m = normTxt(municipio)
      const u = normTxt(uf)
      if (!m || !u) return ''
      if (DDD_MUNICIPIO[m + '|' + u]) return DDD_MUNICIPIO[m + '|' + u]
      if (u === 'DF') return '61'
      return ''
    }

    const origem = limpo(opts && opts.origem) || 'manual'
    const etapa = parseInt(String(opts && opts.etapa), 10)
    if (etapa !== 7 && etapa !== 11) {
      return { erro: 'etapa deve ser 7 ou 11 (esperado body.etapa)', http: 400 }
    }
    const cursor = limpo(opts && opts.cursor)
    let lote = parseInt(String((opts && opts.lote) || '3'), 10)
    if (isNaN(lote) || lote < 1) lote = 3
    if (lote > 3) lote = 3 // cnpj.ws: 3 req/min — nunca mais de 3 por chamada

    // Mesma base da Visão geral (meu_cadastro_visao_geral.js).
    const filtroCnpj =
      "LENGTH(REPLACE(REPLACE(REPLACE(REPLACE(COALESCE(cnpj,''),'.',''),'-',''),'/',''),' ','')) = 14"
    const PF_CARD_CODES = ['C00140']
    const filtroNaoFornecedor = "UPPER(SUBSTR(TRIM(COALESCE(card_code,'')),1,1)) <> 'F'"
    let listaPfSql = ''
    for (let i = 0; i < PF_CARD_CODES.length; i++) {
      if (i > 0) listaPfSql += ','
      listaPfSql += "'" + String(PF_CARD_CODES[i]).replace(/'/g, "''").toUpperCase() + "'"
    }
    const filtroNaoPf = "UPPER(TRIM(COALESCE(card_code,''))) NOT IN (" + listaPfSql + ')'
    const filtroSapAtivoCliente =
      "UPPER(TRIM(COALESCE(card_code,''))) IN (SELECT UPPER(TRIM(COALESCE(codigo_pn,''))) FROM tipos_cliente " +
      "WHERE UPPER(TRIM(COALESCE(status_cadastro,''))) = 'ATIVO' AND UPPER(TRIM(COALESCE(tipo_pn,''))) = 'CLIENTE')"
    const filtroBase =
      filtroCnpj +
      ' AND ' +
      filtroNaoFornecedor +
      ' AND ' +
      filtroNaoPf +
      ' AND ' +
      filtroSapAtivoCliente
    const filtroEtapa =
      etapa === 7
        ? "CAST(COALESCE(NULLIF(TRIM(n_divergencias), ''), '0') AS INTEGER) >= 1"
        : "CAST(COALESCE(NULLIF(TRIM(n_divergencias), ''), '0') AS INTEGER) = 0"
    const filtroCursor = cursor ? "id > '" + cursor.replace(/'/g, "''") + "'" : '1=1'

    // Totais: total da etapa e restam (id > cursor) — progresso sem estado.
    const contar = (where) => {
      const rows = arrayOf(new DynamicModel({ n: '' }))
      $app
        .db()
        .newQuery('SELECT COUNT(*) AS n FROM pendencia_cadastro WHERE ' + where)
        .all(rows)
      return rows.length > 0 ? toNum(rows[0].n) : 0
    }
    let total = 0
    let restam = 0
    try {
      total = contar(filtroBase + ' AND ' + filtroEtapa)
      restam = contar(filtroBase + ' AND ' + filtroEtapa + ' AND ' + filtroCursor)
    } catch (errCnt) {
      console.warn('[normalizar-lote] contagem etapa ' + etapa + ': ' + String(errCnt))
      return { erro: 'Falha ao contar a fila: ' + String(errCnt), http: 500 }
    }

    // Seleciona os registros do lote (ordem estável por id; folga para os
    // registros processados sem consumo da cnpj.ws).
    let rows = []
    try {
      rows = arrayOf(
        new DynamicModel({
          id: '',
          cnpj: '',
          nome_cliente: '',
          n_divergencias: '',
          sap_logradouro: '',
          sap_numero: '',
          sap_bairro: '',
          sap_municipio: '',
          sap_uf: '',
          sap_cep: '',
          sap_telefone: '',
          sap_celular: '',
          rf_razao: '',
          rf_fantasia: '',
          rf_situacao: '',
          rf_logradouro: '',
          rf_numero: '',
          rf_bairro: '',
          rf_municipio: '',
          rf_uf: '',
          rf_cep: '',
          rf_telefone: '',
          rf_email: '',
          div_nome: '',
          div_cep: '',
          div_logradouro: '',
          div_bairro: '',
          div_municipio: '',
          div_uf: '',
        }),
      )
      $app
        .db()
        .newQuery(
          'SELECT id, COALESCE(cnpj,"") AS cnpj, COALESCE(nome_cliente,"") AS nome_cliente, COALESCE(n_divergencias,"") AS n_divergencias, ' +
            'COALESCE(sap_logradouro,"") AS sap_logradouro, COALESCE(sap_numero,"") AS sap_numero, ' +
            'COALESCE(sap_bairro,"") AS sap_bairro, COALESCE(sap_municipio,"") AS sap_municipio, ' +
            'COALESCE(sap_uf,"") AS sap_uf, COALESCE(sap_cep,"") AS sap_cep, ' +
            'COALESCE(sap_telefone,"") AS sap_telefone, COALESCE(sap_celular,"") AS sap_celular, ' +
            'COALESCE(rf_razao,"") AS rf_razao, COALESCE(rf_fantasia,"") AS rf_fantasia, ' +
            'COALESCE(rf_situacao,"") AS rf_situacao, COALESCE(rf_logradouro,"") AS rf_logradouro, ' +
            'COALESCE(rf_numero,"") AS rf_numero, COALESCE(rf_bairro,"") AS rf_bairro, ' +
            'COALESCE(rf_municipio,"") AS rf_municipio, COALESCE(rf_uf,"") AS rf_uf, ' +
            'COALESCE(rf_cep,"") AS rf_cep, COALESCE(rf_telefone,"") AS rf_telefone, ' +
            'COALESCE(rf_email,"") AS rf_email, COALESCE(div_nome,"") AS div_nome, ' +
            'COALESCE(div_cep,"") AS div_cep, COALESCE(div_logradouro,"") AS div_logradouro, ' +
            'COALESCE(div_bairro,"") AS div_bairro, COALESCE(div_municipio,"") AS div_municipio, ' +
            'COALESCE(div_uf,"") AS div_uf ' +
            'FROM pendencia_cadastro WHERE ' +
            filtroBase +
            ' AND ' +
            filtroEtapa +
            ' AND ' +
            filtroCursor +
            ' ORDER BY id ASC LIMIT ' +
            String(lote * 4 + 6),
        )
        .all(rows)
    } catch (errSel) {
      console.warn('[normalizar-lote] select etapa ' + etapa + ': ' + String(errSel))
      return { erro: 'Falha ao consultar a fila: ' + String(errSel), http: 500 }
    }

    // cnpj.ws — fonte PRINCIPAL (Receita Federal). 429 = rate limit (3/min).
    // CAUSA APURADA DO "SEM DADOS" (lote manual de 19:50, semDados=3 com CNPJs
    // válidos de 14 dígitos): o host usado era https://api.cnpj.ws — host que
    // NÃO EXISTE na documentação (é o da API COMERCIAL, que exige token e
    // responde 401/404). O host da API PÚBLICA gratuita (3 req/min, sem token)
    // é https://publica.cnpj.ws/cnpj/{cnpj}. Opcionalmente, se o segredo
    // CNPJ_WS_TOKEN existir (plano comercial), consulta comercial.cnpj.ws com
    // Bearer — sem limite de 3/min. Status de falha é logado p/ diagnóstico.
    let CNPJ_WS_TOKEN = ''
    try {
      CNPJ_WS_TOKEN = String($secrets.get('CNPJ_WS_TOKEN') || '').trim()
    } catch (_) {
      CNPJ_WS_TOKEN = ''
    }
    let logsFalhaCnpjWs = 0
    const consultarCnpj = (cnpj14) => {
      const url = CNPJ_WS_TOKEN
        ? 'https://comercial.cnpj.ws/cnpj/' + cnpj14
        : 'https://publica.cnpj.ws/cnpj/' + cnpj14
      const hdrs = { Accept: 'application/json' }
      if (CNPJ_WS_TOKEN) hdrs.Authorization = 'Bearer ' + CNPJ_WS_TOKEN
      let r = null
      try {
        r = $http.send({
          url: url,
          method: 'GET',
          headers: hdrs,
          timeout: 10,
        })
      } catch (_) {
        r = null
      }
      if (!r || r.statusCode !== 200 || !r.json) {
        const st = r ? r.statusCode : 0
        if (logsFalhaCnpjWs < 5) {
          logsFalhaCnpjWs++
          console.warn(
            '[normalizar-lote] cnpj.ws sem dados: cnpj=' +
              cnpj14 +
              ' status=' +
              st +
              ' url=' +
              (CNPJ_WS_TOKEN ? 'comercial' : 'publica'),
          )
        }
        return { status: st, data: null }
      }
      return { status: 200, data: r.json }
    }
    // ViaCEP → OpenCEP (endereço), só como fallback do CEP da Receita.
    const buscarCep = (cep) => {
      let r = null
      try {
        r = $http.send({
          url: 'https://viacep.com.br/ws/' + cep + '/json/',
          method: 'GET',
          headers: { Accept: 'application/json' },
          timeout: 8,
        })
      } catch (_) {
        r = null
      }
      if (r && r.statusCode === 200 && r.json && !r.json.erro) {
        return {
          logradouro: String(r.json.logradouro || '').trim(),
          bairro: String(r.json.bairro || '').trim(),
          municipio: String(r.json.localidade || '').trim(),
          uf: String(r.json.uf || '')
            .trim()
            .toUpperCase(),
        }
      }
      try {
        r = $http.send({
          url: 'https://opencep.com/v1/' + cep,
          method: 'GET',
          headers: { Accept: 'application/json' },
          timeout: 8,
        })
      } catch (_) {
        r = null
      }
      if (r && r.statusCode === 200 && r.json) {
        return {
          logradouro: String(r.json.logradouro || '').trim(),
          bairro: String(r.json.bairro || '').trim(),
          municipio: String(r.json.localidade || '').trim(),
          uf: String(r.json.uf || '')
            .trim()
            .toUpperCase(),
        }
      }
      return null
    }

    let normalizados = 0
    let divergencias = 0
    let dddPreenchidos = 0
    let semDados = 0
    let falhas = 0
    let parouRateLimit = false
    let cursorUltimo = cursor
    let apisUsadas = 0
    const erros = []

    for (let i = 0; i < rows.length; i++) {
      if (apisUsadas >= lote) break
      const row = rows[i]
      const cnpj14 = soDig(row.cnpj)
      // Campos rf_* vazios que a cnpj.ws pode preencher.
      const rfVazios = {
        razao: !limpo(row.rf_razao),
        fantasia: !limpo(row.rf_fantasia),
        situacao: !limpo(row.rf_situacao),
        logradouro: !limpo(row.rf_logradouro),
        numero: !limpo(row.rf_numero),
        bairro: !limpo(row.rf_bairro),
        municipio: !limpo(row.rf_municipio),
        uf: !limpo(row.rf_uf),
        cep: !limpo(row.rf_cep),
        telefone: !limpo(row.rf_telefone),
        email: !limpo(row.rf_email),
      }
      const precisaApi =
        rfVazios.razao ||
        rfVazios.fantasia ||
        rfVazios.situacao ||
        rfVazios.logradouro ||
        rfVazios.numero ||
        rfVazios.bairro ||
        rfVazios.municipio ||
        rfVazios.uf ||
        rfVazios.cep ||
        rfVazios.telefone ||
        rfVazios.email
      if (!precisaApi && !cnpj14) {
        semDados++
        cursorUltimo = row.id
        continue
      }

      let data = null
      if (precisaApi) {
        data = null
        if (cnpj14) {
          const r = consultarCnpj(cnpj14)
          if (r.status === 429) {
            parouRateLimit = true
            break // NÃO avança o cursor: lote para antes do registro
          }
          apisUsadas++
          if (r.status === 200 && r.data) data = r.data
          else semDados++ // API não devolveu o CNPJ: fica como está (nunca inventar)
        } else {
          semDados++
        }
      }

      // Campos da Receita (cnpj.ws): empresa + estabelecimento.
      const est = data && data.estabelecimento ? data.estabelecimento : null
      const end = est || (data && data.endereco ? data.endereco : null)
      const rfDados = {
        razao: data ? String(data.razao_social || '').trim() : '',
        fantasia: est ? String(est.nome_fantasia || '').trim() : '',
        situacao: data
          ? String(data.situacao_cadastral || '')
              .trim()
              .toUpperCase()
          : '',
        logradouro: end
          ? (
              String(end.tipo_logradouro || '').trim() +
              ' ' +
              String(end.logradouro || '').trim()
            ).trim()
          : '',
        numero: end ? String(end.numero || '').trim() : '',
        bairro: end ? String(end.bairro || '').trim() : '',
        municipio: end && end.municipio ? String(end.municipio.nome || '').trim() : '',
        uf: end
          ? String(end.uf || '')
              .trim()
              .toUpperCase()
          : '',
        cep: end ? soDig(end.cep) : '',
        telefone:
          est && est.telefone1
            ? String(est.ddd1 || '').trim() + String(est.telefone1 || '').trim()
            : '',
        email: est
          ? String(est.email || '')
              .trim()
              .toLowerCase()
          : '',
      }

      // Comparações SAP x Receita (trava de semelhança) — só quando AMBOS
      // existem; Receita vazia nunca gera divergência.
      const novosDiv = {
        nome:
          rfDados.razao && limpo(row.nome_cliente) && !semelhante(row.nome_cliente, rfDados.razao)
            ? 'S'
            : '',
        logradouro:
          rfDados.logradouro &&
          limpo(row.sap_logradouro) &&
          !semelhante(row.sap_logradouro, rfDados.logradouro)
            ? 'S'
            : '',
        bairro:
          rfDados.bairro && limpo(row.sap_bairro) && !semelhante(row.sap_bairro, rfDados.bairro)
            ? 'S'
            : '',
        municipio:
          rfDados.municipio &&
          limpo(row.sap_municipio) &&
          !semelhante(row.sap_municipio, rfDados.municipio)
            ? 'S'
            : '',
        uf:
          rfDados.uf && limpo(row.sap_uf) && normTxt(row.sap_uf) !== normTxt(rfDados.uf) ? 'S' : '',
        cep: rfDados.cep && soDig(row.sap_cep) && soDig(row.sap_cep) !== rfDados.cep ? 'S' : '',
      }

      try {
        const rec = $app.findRecordById('pendencia_cadastro', String(row.id || ''))
        let gravou = false
        // 1) rf_* VAZIO <- Receita (prevalece como principal).
        const pares = [
          ['rf_razao', rfDados.razao, rfVazios.razao, capitalizar],
          ['rf_fantasia', rfDados.fantasia, rfVazios.fantasia, capitalizar],
          ['rf_situacao', rfDados.situacao, rfVazios.situacao, (s) => s.toUpperCase()],
          ['rf_logradouro', rfDados.logradouro, rfVazios.logradouro, capitalizar],
          ['rf_numero', rfDados.numero, rfVazios.numero, (s) => s],
          ['rf_bairro', rfDados.bairro, rfVazios.bairro, capitalizar],
          ['rf_municipio', rfDados.municipio, rfVazios.municipio, capitalizar],
          ['rf_uf', rfDados.uf, rfVazios.uf, (s) => s.toUpperCase()],
          ['rf_cep', rfDados.cep, rfVazios.cep, (s) => s],
          ['rf_telefone', rfDados.telefone, rfVazios.telefone, (s) => soDig(s)],
          ['rf_email', rfDados.email, rfVazios.email, (s) => s],
        ]
        for (let p = 0; p < pares.length; p++) {
          const campo = pares[p][0]
          const valor = pares[p][1]
          const vazio = pares[p][2]
          const forma = pares[p][3]
          if (vazio && valor) {
            rec.set(campo, forma(valor))
            gravou = true
          }
        }
        // 2) Divergência REAL (SAP x Receita diferentes): NÃO sobrescreve o
        //    cadastro — seta div_<campo>='S' (mecanismo da Fila de Pendências).
        const mapDiv = {
          nome: 'div_nome',
          logradouro: 'div_logradouro',
          bairro: 'div_bairro',
          municipio: 'div_municipio',
          uf: 'div_uf',
          cep: 'div_cep',
        }
        let novasDivs = 0
        for (const k in novosDiv) {
          if (novosDiv[k] === 'S' && limpo(row[mapDiv[k]]) !== 'S') {
            rec.set(mapDiv[k], 'S')
            novasDivs++
            gravou = true
          }
        }
        if (novasDivs > 0) {
          const nd = toNum(row.n_divergencias) + novasDivs
          rec.set('n_divergencias', String(nd))
          divergencias += novasDivs
        }
        // 3) DDD vazio <- município/UF (mapa curado IBGE/ANATEL; DF=61).
        const telefones = [
          ['sap_telefone', row.sap_telefone],
          ['sap_celular', row.sap_celular],
        ]
        for (let t = 0; t < telefones.length; t++) {
          const campo = telefones[t][0]
          const dig = soDig(telefones[t][1])
          if (dig.length === 8 || dig.length === 9) {
            const baseMun = limpo(row.rf_municipio) || rfDados.municipio
            const baseUf = limpo(row.rf_uf) || rfDados.uf
            const ddd = dddPorMunicipio(baseMun, baseUf)
            if (ddd && !String(dig).startsWith(ddd)) {
              rec.set(campo, '(' + ddd + ') ' + dig)
              dddPreenchidos++
              gravou = true
            }
          }
        }
        if (gravou) {
          $app.save(rec)
          normalizados++
        }
        cursorUltimo = row.id
      } catch (errRec) {
        falhas++
        erros.push(String(row.id || '') + ': ' + String(errRec))
        if (erros.length > 50) erros.push('...')
        cursorUltimo = row.id // registro problemático não trava o cursor
      }
    }

    // Progresso: processados = etapa com id <= cursorUltimo; restam = etapa com id > cursor.
    let processados = 0
    let restamAgora = restam
    if (cursorUltimo) {
      try {
        processados = contar(
          filtroBase +
            ' AND ' +
            filtroEtapa +
            " AND id <= '" +
            cursorUltimo.replace(/'/g, "''") +
            "'",
        )
        restamAgora = contar(
          filtroBase +
            ' AND ' +
            filtroEtapa +
            " AND id > '" +
            cursorUltimo.replace(/'/g, "''") +
            "'",
        )
      } catch (_) {
        processados = 0
      }
    }
    const temMais = restamAgora > 0 && !parouRateLimit

    console.log(
      '[normalizar-lote] origem=' +
        origem +
        ' etapa=' +
        etapa +
        ' total=' +
        total +
        ' lote=' +
        apisUsadas +
        ' normalizados=' +
        normalizados +
        ' divergencias=' +
        divergencias +
        ' ddd=' +
        dddPreenchidos +
        ' semDados=' +
        semDados +
        ' falhas=' +
        falhas +
        ' processados=' +
        processados +
        ' restam=' +
        restamAgora +
        ' rateLimit=' +
        (parouRateLimit ? 'sim' : 'nao'),
    )

    return {
      etapa: etapa,
      total: total,
      processados: processados,
      restam: restamAgora,
      tem_mais: temMais,
      proximo_cursor: cursorUltimo,
      apis_usadas: apisUsadas,
      normalizados: normalizados,
      divergencias: divergencias,
      ddd: dddPreenchidos,
      sem_dados: semDados,
      falhas: falhas,
      parou_rate_limit: parouRateLimit,
      erros: erros,
    }
  }

  // ─── TICK DO CRON: um lote de cada etapa, com yield e cursores ─────────────
  // Nunca lança. Retorna o resumo do tick (para o log de validação).
  const normalizarAutoTick = function (origemTick) {
    const t0 = Date.now()
    const JANELA_MANUAL_MS = 120 * 1000 // 2 min após um clique, o cron se afasta

    // 1) YIELD: clique manual há menos de 2 min? Pula o tick inteiro (sem
    //    competir pela cota de 3 req/min da cnpj.ws com o usuário).
    try {
      const mRows = arrayOf(new DynamicModel({ criado: '' }))
      $app
        .db()
        .newQuery(
          "SELECT COALESCE(created,'') AS criado FROM audit_logs " +
            "WHERE action = 'normalizar_lote_manual' ORDER BY created DESC LIMIT 1",
        )
        .all(mRows)
      if (mRows.length > 0 && mRows[0].criado) {
        const t = Date.parse(String(mRows[0].criado).replace(' ', 'T'))
        if (!isNaN(t) && Date.now() - t < JANELA_MANUAL_MS) {
          console.log(
            '[normalizar-auto] clique manual ha ' +
              Math.round((Date.now() - t) / 1000) +
              's - pulando tick',
          )
          return { pulou: 'manual-recente', duracao_ms: Date.now() - t0 }
        }
      }
    } catch (_) {
      // Sem sinal de manual (primeira execução/tabela vazia): segue.
    }

    // 2) SEM EMPILHAR: tick anterior ainda em memória? (barreira de processo,
    //    best-effort: o globalThis só reflete DENTRO da mesma execução de VM;
    //    o estado persistido só é gravado no FIM do tick, então um tick
    //    travado não deixa flag para o próximo herdar).
    try {
      const anterior = globalThis.__NORMALIZAR_AUTO_RUN__ || 0
      if (anterior && Date.now() - anterior < 120 * 1000) {
        console.log('[normalizar-auto] tick anterior em andamento - pulando (sem empilhar)')
        return { pulou: 'tick-anterior', duracao_ms: Date.now() - t0 }
      }
    } catch (_) {}
    try {
      globalThis.__NORMALIZAR_AUTO_RUN__ = Date.now()
    } catch (_) {}

    // 3) CURSORES: um registro action='normalizar_auto_estado' (upsert).
    let c7 = ''
    let c11 = ''
    let estadoId = ''
    try {
      const eRows = arrayOf(new DynamicModel({ id: '', details: '' }))
      $app
        .db()
        .newQuery(
          "SELECT id, COALESCE(details,'') AS details FROM audit_logs " +
            "WHERE action = 'normalizar_auto_estado' ORDER BY created DESC LIMIT 1",
        )
        .all(eRows)
      if (eRows.length > 0) {
        estadoId = String(eRows[0].id || '')
        let det = {}
        try {
          det = JSON.parse(String(eRows[0].details || '{}'))
        } catch (_) {
          det = {}
        }
        c7 = String(det.c7 || '')
        c11 = String(det.c11 || '')
      }
    } catch (_) {}

    // 4) UM lote de cada etapa, cursores separados. A etapa 11 é pulada se a
    //    etapa 7 já consumiu 30 s — o tick inteiro nunca passa do intervalo
    //    de 1 min (cnpj.ws: 10 s de timeout por consulta, 3 por etapa).
    const resumo = (r) => {
      if (!r) return null
      if (r.erro) return { erro: String(r.erro).slice(0, 200) }
      return {
        total: r.total,
        ok: r.normalizados + r.sem_dados,
        normalizados: r.normalizados,
        divergencias: r.divergencias,
        ddd: r.ddd,
        falha: r.falhas,
        restam: r.restam,
        tem_mais: r.tem_mais,
        cursor: r.proximo_cursor,
        rate_limit: r.parou_rate_limit,
      }
    }
    let r7 = null
    try {
      r7 = processarLoteNormalizar({ etapa: 7, cursor: c7, lote: 3, origem: origemTick })
    } catch (err7) {
      r7 = { erro: 'etapa7: ' + String((err7 && err7.message) || err7), http: 500 }
    }
    console.log('[normalizar-auto] etapa=7 ' + JSON.stringify(resumo(r7)))
    let r11 = null
    let pulou11 = false
    if (Date.now() - t0 > 30 * 1000) {
      pulou11 = true
      console.log(
        '[normalizar-auto] etapa=11 pulada - etapa 7 consumiu ' + (Date.now() - t0) + ' ms',
      )
    } else {
      try {
        r11 = processarLoteNormalizar({ etapa: 11, cursor: c11, lote: 3, origem: origemTick })
      } catch (err11) {
        r11 = { erro: 'etapa11: ' + String((err11 && err11.message) || err11), http: 500 }
      }
      console.log('[normalizar-auto] etapa=11 ' + JSON.stringify(resumo(r11)))
    }

    // 5) CURSORES NOVOS: etapa esgotada (tem_mais=false) volta ao início ('').
    //    Erro mantém o cursor antigo (o tick seguinte refaz).
    const nc7 = r7 && !r7.erro ? (r7.tem_mais ? String(r7.proximo_cursor || '') : '') : c7
    const nc11 = r11 && !r11.erro ? (r11.tem_mais ? String(r11.proximo_cursor || '') : '') : c11
    if (nc7 !== c7 || nc11 !== c11) {
      try {
        const det = JSON.stringify({
          c7: nc7,
          c11: nc11,
          t: new Date().toISOString(),
          origem: origemTick,
        })
        if (estadoId) {
          const rec = $app.findRecordById('audit_logs', estadoId)
          rec.set('details', det)
          $app.save(rec)
        } else {
          gravaAuditNormalizar('normalizar_auto_estado', det, null)
        }
      } catch (errSt) {
        console.warn('[normalizar-auto] estado (cursores) falhou: ' + String(errSt))
      }
    }

    try {
      globalThis.__NORMALIZAR_AUTO_RUN__ = 0
    } catch (_) {}

    const resultado = {
      tick: origemTick,
      duracao_ms: Date.now() - t0,
      pulou: pulou11 ? 'etapa11-tempo' : '',
      etapa7: resumo(r7),
      etapa11: r11 ? resumo(r11) : { pulada: true },
      cursores: { c7: nc7, c11: nc11 },
    }
    // LOG DE VALIDAÇÃO — a prova de execução pedida.
    console.log('[normalizar-auto] RESULTADO ' + JSON.stringify(resultado))
    // Rastro no audit_logs também no modo tick (o cron registra de novo no
    // retorno HTTP; este é o registro do conteúdo, sobrevive a timeout).
    try {
      gravaAuditNormalizar(
        'normalizar_auto_resultado',
        'RESULTADO ' + JSON.stringify(resultado).slice(0, 3800),
        null,
      )
    } catch (_) {}
    return resultado
  }

  // ── DESPACHO POR MODO (body) ────────────────────────────────────────────────
  if (body && body.auto) {
    // MODO TICK: o cron chama com {"auto":true} e X-Sap-Sync-Key.
    let r = null
    try {
      r = normalizarAutoTick(ehServico ? 'cron' : 'manual')
    } catch (errTick) {
      r = { erro: 'tick: ' + String((errTick && errTick.message) || errTick) }
    }
    return e.json(200, r)
  }

  // MODO MANUAL: um clique = um lote (mesma URL e mesma resposta de sempre).
  const r = processarLoteNormalizar({
    etapa: body.etapa,
    cursor: body.cursor,
    lote: body.lote,
    origem: 'manual',
  })
  if (r && r.erro) return e.json(r.http || 400, { message: r.erro })
  // Rastro para o yield do cron (o cron se afasta 2 min após cada clique).
  try {
    gravaAuditNormalizar(
      'normalizar_lote_manual',
      JSON.stringify({
        origem: 'manual',
        etapa: r.etapa,
        cursor: r.proximo_cursor || '',
        normalizados: r.normalizados,
        divergencias: r.divergencias,
        falhas: r.falhas,
        t: new Date().toISOString(),
      }),
      e.auth,
    )
  } catch (_) {}
  return e.json(200, r)
})
