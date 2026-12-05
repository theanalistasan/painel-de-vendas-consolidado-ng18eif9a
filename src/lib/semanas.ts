/**
 * Calendário de semanas de vendas — JP-Class
 *
 * REGRA DO USUÁRIO (05/12/2026, substitui a regra anterior):
 *
 * - Toda semana começa na SEGUNDA e termina no DOMINGO.
 * - A numeração reinicia em cada mês e é organizada pelo MÊS DE REFERÊNCIA.
 * - Uma semana pertence ao mês em que ela tem a MAIORIA dos seus dias.
 *   Logo, a semana que contém o dia 1º pertence ao mês novo, contando como
 *   Semana 1 dele — mesmo tendo começado no mês anterior.
 * - NUNCA rotular como "Semana 5 do mês anterior" só porque a semana começou
 *   no último dia útil desse mês.
 *
 * Exemplo canônico (nov/dez de 2026):
 *   Semana 1 de novembro: 02/11 a 08/11
 *   Semana 2 de novembro: 09/11 a 15/11
 *   Semana 3 de novembro: 16/11 a 22/11
 *   Semana 4 de novembro: 23/11 a 29/11
 *   Semana 1 de dezembro: 30/11 a 06/12   <- 5 dias em dez, 2 em nov
 *
 * POR QUE "MAIORIA DOS DIAS" E NÃO "O DIA 1º PERTENCE A ELA":
 *   A segunda formulação quebra quando o dia 1º cai num FIM de semana.
 *   Ex.: setembro/2026 tem 1º numa terça — a semana 31/08..06/09 fica com
 *   5 dias em setembro e 2 em agosto, e as duas regras concordam.
 *   Mas se o dia 1º cair num sábado, essa semana teria só 2 dias no mês novo
 *   e 5 no antigo: pela contagem de dias ela é do mês antigo, e não há como
 *   ser a "Semana 1". A regra da maioria dos dias é a única que se sustenta no
 *   calendário inteiro e reproduz exatamente todos os exemplos pedidos.
 *
 * CONSEQUÊNCIAS (todas verificadas em ./semanas.spec pelo comentário abaixo):
 *   - Mês cujo primeiro dia cai numa SEGUNDA: a semana do dia 1º tem 7 dias
 *     nele -> Semana 1 começa no dia 1º.
 *   - Mês cujo primeiro dia cai de TERÇA a QUINTA: Semana 1 começa na segunda
 *     anterior (no mês anterior) e termina 6 dias depois.
 *   - Mês cujo primeiro dia cai de SEXTA a DOMINGO: a semana que contém o dia
 *     1º tem 3 dias ou menos nele, então pertence ao mês anterior; a Semana 1
 *     é a semana seguinte, começando já dentro do mês.
 *   - O mês pode ter 4 ou 5 semanas; a última pode terminar no mês seguinte
 *     (ex.: Semana 4 de nov = 23/11 a 29/11).
 *   - Um dia do mês pode não pertencer a nenhuma semana do próprio mês
 *     (ex.: 31/10 num mês cuja Semana 1 começa em 02/11). Esses dias ficam de
 *     fora do quadro, por desenho — é o que a regra da maioria dos dias diz.
 */

export interface SemanaMes {
  numero: number // 1..5
  nome: string // "Semana 1"
  inicioStr: string // "YYYY-MM-DD" (segunda)
  fimStr: string // "YYYY-MM-DD" (domingo)
  inicioFormatado: string // "DD/MM"
  fimFormatado: string // "DD/MM"
  label: string // "Semana 1 (30/11 a 06/12)"
  dias: number // dias da semana que caem no mês de referência
  ano: number // mês de referência (para desambiguar multi-mês)
  mes: number // 1..12
}

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

function toDateStr(d: Date): string {
  const y = d.getUTCFullYear()
  const m = pad2(d.getUTCMonth() + 1)
  const day = pad2(d.getUTCDate())
  return `${y}-${m}-${day}`
}

function toShortDateStr(d: Date): string {
  const m = pad2(d.getUTCMonth() + 1)
  const day = pad2(d.getUTCDate())
  return `${day}/${m}`
}

function addDaysUTC(date: Date, days: number): Date {
  const result = new Date(date.getTime())
  result.setUTCDate(result.getUTCDate() + days)
  return result
}

/** Segunda-feira da semana que contém `d` (a própria segunda se já for). */
function segundaDaSemana(d: Date): Date {
  const dow = d.getUTCDay() // 0=dom, 1=seg … 6=sáb
  // Dom volta 6 dias (para a segunda anterior), não avança.
  const delta = dow === 0 ? -6 : 1 - dow
  return addDaysUTC(d, delta)
}

/**
 * Quantos dias da semana [seg..dom] caem no mês (ano/mes) de referência.
 * Sempre entre 0 e 7.
 */
function diasNoMes(seg: Date, ano: number, mes: number): number {
  let n = 0
  for (let i = 0; i < 7; i++) {
    const d = addDaysUTC(seg, i)
    if (d.getUTCFullYear() === ano && d.getUTCMonth() === mes - 1) n++
  }
  return n
}

/**
 * Calcula as semanas de um mês de referência.
 *
 * @param ano Ano com 4 dígitos (ex: 2026)
 * @param mes Mês de 1 a 12 (ex: 12 para Dezembro)
 */
export function getSemanasDoMes(ano: number, mes: number): SemanaMes[] {
  if (!ano || !mes || mes < 1 || mes > 12) {
    return []
  }

  const primeiroDia = new Date(Date.UTC(ano, mes - 1, 1))
  const ultimoDia = new Date(Date.UTC(ano, mes, 0))

  // Candidatas: toda segunda cuja semana toca o mês — da segunda da semana que
  // contém o dia 1º até a segunda da semana que contém o último dia.
  let seg = segundaDaSemana(primeiroDia)
  const ultimaSegunda = segundaDaSemana(ultimoDia)

  const semanas: SemanaMes[] = []
  let numero = 0

  while (seg.getTime() <= ultimaSegunda.getTime()) {
    const dom = addDaysUTC(seg, 6)
    const noMes = diasNoMes(seg, ano, mes)

    // A semana é DESTE mês apenas se a maioria dos 7 dias cai nele.
    // 4 dias ou mais = maioria (7 dias, não há empate possível).
    if (noMes >= 4) {
      numero++
      semanas.push({
        numero,
        nome: `Semana ${numero}`,
        inicioStr: toDateStr(seg),
        fimStr: toDateStr(dom),
        inicioFormatado: toShortDateStr(seg),
        fimFormatado: toShortDateStr(dom),
        label: `Semana ${numero} (${toShortDateStr(seg)} a ${toShortDateStr(dom)})`,
        dias: noMes,
        ano,
        mes,
      })
    }

    seg = addDaysUTC(seg, 7)
  }

  return semanas
}

/**
 * Extrai apenas o prefixo YYYY-MM-DD da data de lançamento ou string de data.
 */
export function extrairDataISO(dataRaw: string | null | undefined): string | null {
  if (!dataRaw) return null
  const str = String(dataRaw).trim()
  const match = str.match(/^(\d{4}-\d{2}-\d{2})/)
  return match ? match[1] : null
}

/**
 * Identifica a qual semana pertence uma data (pela data_lancamento).
 * Dias que a regra deixa fora (ex.: início do mês anterior à Semana 1)
 * retornam null.
 */
export function encontrarSemanaDaData(
  dataRaw: string | null | undefined,
  semanas: SemanaMes[],
): SemanaMes | null {
  const dataIso = normalizarParaDataISO(dataRaw)
  if (!dataIso || !semanas || semanas.length === 0) {
    return null
  }

  for (const semana of semanas) {
    if (dataIso >= semana.inicioStr && dataIso <= semana.fimStr) {
      return semana
    }
  }

  return null
}

export interface SemanaValores {
  semana: SemanaMes
  /** "Valor Total (Bruto)" — SUM de total_nf_novo linha a linha (regra do usuário: SEMPRE SUM) */
  valorTotalBruto: number
  valorTotalMercadoria: number
  valorLiquidoTotal: number
  valorTotalNfSemFrete: number
  custoTotal: number
  linhas: number
}

/**
 * Agrega os valores monetários de vendas por semana do calendário do mês.
 * Soma (a) Valor Total (Bruto) (total_nf_novo), (b) Valor Mercadoria
 * (campo Valor Mercadoria, gravado como total_linha), (c) Valor Líquido Total
 * (valor_liquido), (d) Valor Total NF sem frete (total_nf_sem_frete) e
 * (e) Custo Total (custo_total), classificando cada registro na semana pela
 * data de lançamento (regra seg–dom).
 *
 * ATENÇÃO à chave do agrupamento: usa o ÍNDICE da semana, não o `numero`.
 * Com a regra nova o número da semana REINICIA a cada mês, então em multi-mês
 * (ex.: nov+dez) existem duas "Semana 1". Agrupar por `numero` somaria as duas
 * numa linha só. O índice é único por construção.
 *
 * REGRA DO USUÁRIO: TODOS os valores são SUM linha a linha — nunca MAX/MIN.
 * Na base real total_nf_novo e total_nf_sem_frete VARIA linha a linha dentro
 * da mesma NF (ex. NF 87821: 1363,06 / 706,13 / 1582,83), então agregar via
 * MAX por numero_nfe subestimava o Bruto, invertendo-o contra o NET.
 */
export function agregarValoresPorSemana<T extends Record<string, unknown>>(
  vendas: T[],
  semanas: SemanaMes[],
  campoData: keyof T & string = 'data_lancamento' as keyof T & string,
): SemanaValores[] {
  const porIndice = new Map<number, SemanaValores>()
  semanas.forEach((semana, idx) => {
    porIndice.set(idx, {
      semana,
      valorTotalBruto: 0,
      valorTotalMercadoria: 0,
      valorLiquidoTotal: 0,
      valorTotalNfSemFrete: 0,
      custoTotal: 0,
      linhas: 0,
    })
  })

  for (const venda of vendas) {
    const sem = encontrarSemanaDaData(venda[campoData] as string | null | undefined, semanas)
    if (!sem) continue
    const idx = semanas.indexOf(sem)
    const acc = porIndice.get(idx)
    if (!acc) continue
    acc.valorTotalBruto += Number(venda.total_nf_novo) || 0
    acc.valorTotalMercadoria += Number(venda.total_linha) || 0
    acc.valorLiquidoTotal += Number(venda.valor_liquido) || 0
    acc.valorTotalNfSemFrete += Number(venda.total_nf_sem_frete) || 0
    acc.custoTotal += Number(venda.custo_total) || 0
    acc.linhas += 1
  }

  return semanas.map((semana, idx) => porIndice.get(idx) as SemanaValores)
}

/**
 * Normaliza qualquer formato de data (ISO 'YYYY-MM-DD...' ou BR 'DD/MM/YYYY...') para 'YYYY-MM-DD'
 */
export function normalizarParaDataISO(dataRaw: string | null | undefined): string | null {
  if (!dataRaw) return null
  const str = String(dataRaw).trim()
  if (!str) return null
  // Já é ISO (começa com 4 dígitos)
  const matchIso = str.match(/^(\d{4})[-/](\d{2})[-/](\d{2})/)
  if (matchIso) {
    return `${matchIso[1]}-${matchIso[2]}-${matchIso[3]}`
  }
  // Formato brasileiro DD/MM/YYYY
  const matchBr = str.match(/^(\d{2})[/\-.](\d{2})[/\-.](\d{4})/)
  if (matchBr) {
    return `${matchBr[3]}-${matchBr[2]}-${matchBr[1]}`
  }
  // Fallback via Date
  const d = new Date(str)
  if (!isNaN(d.getTime())) {
    const y = d.getUTCFullYear()
    const m = String(d.getUTCMonth() + 1).padStart(2, '0')
    const day = String(d.getUTCDate()).padStart(2, '0')
    return `${y}-${m}-${day}`
  }
  return null
}
