// CRON NORMALIZAR AUTO — o Normalizar em lote roda sozinho na janela comercial.
//
// PEDIDO DO SILVIO (26/12/2026, aprovado): o Normalizar novo (cnpj.ws, etapas
// 7 e 11 do bloco "Pendentes - Clientes Ativos") é em lotes porque a API
// pública da cnpj.ws limita a 3 consultas/minuto. O usuário rejeitou clicar
// a cada minuto e aprovou o job automático. Regra do ciclo (Estratégia
// Silvio): UM passo pequeno — o indicador "Total x Normalizado" fica para o
// próximo ciclo.
//
// REAPROVEITAMENTO: este cron NÃO duplica a regra de semelhança, o filtro
// Ativo+Cliente, os cursores de retomada nem o DDD IBGE. Tudo isso vive em
// UMA função compartilhada, `processarLote`, definida em
// `meu_cadastro_normalizar_lote.js` e exportada via Skip global
// (`__skipExports.processarLoteNormalizar`). A rota manual
// (POST /backend/v1/meu-cadastro/visao-geral/normalizar-lote) e este cron
// chamam a MESMA função — um clique = um lote, um tick do cron = um lote.
// O arquivo da rota continua registrando a rota no topo (o JSVM exige cada
// `routerAdd`/`cronAdd` no topo nível do arquivo); a função que ela
// compartilha é carregada dentro do callback em tempo de execução.
//
// O QUE O CRON FAZ POR EXECUÇÃO:
//   1. LOCK/GUARDA — leitores/escritores em `normalizar_auto_state`
//      (coleção criada por migration própria): se outra execução está
//      `rodando`, PULA sem empilhar (nunca duas consultas cnpj.ws em
//      paralelo). Se a execução anterior está `rodando` há mais de
//      STALE_MS (12 min — um lote de 3 com retries nunca passa disso),
//      é considerada TRAVADA: este tick assume.
//   2. ETAPAS 7 e 11 — processa um lote de CADA etapa por tick (cada uma
//      com cursor de retomada PRÓPRIO, salvo na mesma coleção). Ao esgotar
//      os pendentes de uma etapa (`tem_mais=false`), a etapa fica sem
//      trabalho e NÃO consome cnpj.ws além do necessário.
//   3. LOG — cada lote é logado com prefixo `[normalizar-auto]`:
//      etapa=7|11 total=… ok=… falha=… rateLimit=…
//
// JANELA (REGRA FIXA DO PROJETO, Silvio): nenhuma automação roda entre
// 20:00 e 08:00 de segunda a SÁBADO, horário de Brasília (BRT = UTC-3, sem
// horário de verão). Janela permitida em UTC ≈ 11:00–22:59, seg–sáb. O
// agendamento abaixo NÃO dispara domingo e NÃO dispara à noite:
//   '1 * * * * 1-6' = a cada minuto, seg-sab, das 11:00 às 22:59 UTC.
// (Formato de 6 campos com `1` nos segundos: o tick dispara no 1º segundo
// de cada minuto — dentro da janela BRT 08:00-19:59 e nunca na 20:00 BRT
// exata, que cairia na hora 23 UTC, já excluída do range 11-22.)
//
// CUSTO: 2 lotes/tick no máximo (um de cada etapa) = no máximo 6 consultas
// cnpj.ws por tick; a cnpj.ws aceita 3 req/min — quando o par de lotes
// estoura o ritmo, `parou_rate_limit` volta true e o par seguinte espera
// o próximo minuto (sem queue).
//
// REGRA DE ESCOPO DO SKIP (PocketBase JSVM): nada no topo além do cronAdd;
// todo helper vive DENTRO do callback, ou o deploy rejeita o arquivo.
cronAdd('normalizar_auto', '1 * * * * 1-6', () => {
  // Carrega a função compartilhada definida em
  // meu_cadastro_normalizar_lote.js (Skip global — vazio se o arquivo
  // ainda não rodou neste boot).
  const fn = (__skipExports && __skipExports.processarLoteNormalizar) || null
  const t0 = Date.now()
  const STALE_MS = 12 * 60 * 1000
  const toNum = (v) => {
    const n = parseFloat(v)
    return isNaN(n) ? 0 : n
  }

  // ── LOCK/GUARDA via coleção normalizar_auto_state ───────────────────────
  let col = null
  try {
    col = $app.findCollectionByNameOrId('normalizar_auto_state')
  } catch (_) {
    console.log('[normalizar-auto] colecao normalizar_auto_state ausente - pulando tick')
    return
  }
  let st = null
  try {
    st = $app.findFirstRecordByFilter(col, 'id != ""')
  } catch (_) {
    st = null
  }
  if (!st) {
    try {
      st = new Record(col)
      st.set('etapa7_rodando', false)
      st.set('etapa11_rodando', false)
      st.set('etapa7_cursor', '')
      st.set('etapa11_cursor', '')
      st.set('etapa7_ultimo_resultado', '')
      st.set('etapa11_ultimo_resultado', '')
      st.set('rodando_desde', '')
      $app.save(st)
    } catch (cErr) {
      console.warn('[normalizar-auto] nao criou registro de estado: ' + String(cErr))
      return
    }
  }

  const etapaRodando = (etapa) =>
    etapa === 7 ? st.getBool('etapa7_rodando') : st.getBool('etapa11_rodando')

  // STALE: execução `rodando` há mais de STALE_MS é travada → este tick
  // assume (nunca empilha nem roda em paralelo com ela).
  const rodandoDesde = String(st.get('rodando_desde') || '')
  let stale = false
  if (rodandoDesde) {
    try {
      const desde = new Date(rodandoDesde).getTime()
      if (!isNaN(desde) && Date.now() - desde > STALE_MS) stale = true
    } catch (_) {
      stale = false
    }
  }
  if ((etapaRodando(7) || etapaRodando(11)) && !stale) {
    console.log(
      '[normalizar-auto] lote anterior em andamento - pulando tick (' +
        (rodandoDesde || 'sem carimbo') +
        ')',
    )
    return
  }

  // ── EXECUÇÃO — um lote de cada etapa (7 e 11), cursores separados ───────
  const executarEtapa = (etapa) => {
    try {
      const campoCursor = etapa === 7 ? 'etapa7_cursor' : 'etapa11_cursor'
      const campoResultado = etapa === 7 ? 'etapa7_ultimo_resultado' : 'etapa11_ultimo_resultado'
      const campoRodando = etapa === 7 ? 'etapa7_rodando' : 'etapa11_rodando'
      const cursor = String(st.get(campoCursor) || '')
      const r = fn({ etapa: etapa, cursor: cursor, lote: 3, origem: 'cron' })
      const res = r && r.ok ? r.result : null
      const total = res ? toNum(res.total) : 0
      const normalizados = res ? toNum(res.normalizados) : 0
      const divergencias = res ? toNum(res.divergencias) : 0
      const ddd = res ? toNum(res.ddd) : 0
      const semDados = res ? toNum(res.sem_dados) : 0
      const falhas = res ? toNum(res.falhas) : 0
      const restam = res ? toNum(res.restam) : 0
      const rate = res && res.parou_rate_limit ? 'sim' : 'nao'
      console.log(
        '[normalizar-auto] etapa=' +
          etapa +
          ' total=' +
          total +
          ' ok=' +
          (normalizados + semDados) +
          ' normalizados=' +
          normalizados +
          ' divergencias=' +
          divergencias +
          ' ddd=' +
          ddd +
          ' falha=' +
          falhas +
          ' restam=' +
          restam +
          ' rateLimit=' +
          rate,
      )
      // Cursor de retomada: quando a etapa esgota (tem_mais=false), volta ao
      // início (cursor '') — próxima rodada da janela começa do zero.
      const novoCursor = res && res.tem_mais && res.proximo_cursor ? res.proximo_cursor : ''
      try {
        st.set(campoCursor, novoCursor)
        st.set(campoResultado, JSON.stringify({ t: new Date().toISOString(), r: res || null }))
        st.set(campoRodando, false)
        st.set('rodando_desde', '')
        $app.save(st)
      } catch (sErr) {
        console.warn('[normalizar-auto] salvamento de estado falhou: ' + String(sErr))
      }
      return res
    } catch (errExec) {
      console.warn('[normalizar-auto] etapa ' + etapa + ' falhou: ' + String(errExec))
      try {
        st.set(etapa === 7 ? 'etapa7_rodando' : 'etapa11_rodando', false)
        st.set('rodando_desde', '')
        $app.save(st)
      } catch (_) {}
      return null
    }
  }

  let etapa7 = null
  let etapa11 = null
  let rodouAlgo = false
  if (fn) {
    try {
      st.set('rodando_desde', new Date().toISOString())
      st.set('etapa7_rodando', true)
      st.set('etapa11_rodando', true)
      $app.save(st)
    } catch (sErr0) {
      console.warn('[normalizar-auto] nao marcou inicio: ' + String(sErr0))
    }
    etapa7 = executarEtapa(7)
    etapa11 = executarEtapa(11)
    rodouAlgo = etapa7 !== null || etapa11 !== null
    try {
      st.set('etapa7_rodando', false)
      st.set('etapa11_rodando', false)
      st.set('rodando_desde', '')
      $app.save(st)
    } catch (sErr2) {
      console.warn('[normalizar-auto] nao limpou flags: ' + String(sErr2))
    }
  } else {
    console.warn('[normalizar-auto] processarLoteNormalizar ausente - cron sem efeito neste tick')
  }

  // LOG FINAL DE VALIDAÇÃO IN-PROCESS — provável em cada tick real, e é a
  // prova de execução pedida: [normalizar-auto] RESULTADO {...}
  const dur = Date.now() - t0
  let r7 = ''
  let r11 = ''
  try {
    r7 = JSON.stringify(etapa7 || null)
    r11 = JSON.stringify(etapa11 || null)
  } catch (_) {
    r7 = '?'
    r11 = '?'
  }
  console.log(
    '[normalizar-auto] RESULTADO ' +
      JSON.stringify({
        rodou: rodouAlgo,
        duracao_ms: dur,
        etapa7: etapa7 ? 'ok' : 'sem-trabalho',
        etapa11: etapa11 ? 'ok' : 'sem-trabalho',
        r7: r7.slice(0, 300),
        r11: r11.slice(0, 300),
      }),
  )
})
