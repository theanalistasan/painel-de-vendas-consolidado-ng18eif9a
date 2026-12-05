/**
 * Calendário de semanas — JP-Class
 *
 * ESPECIFICAÇÃO VIGENTE (05/12/2026, substitui a regra da "maioria dos dias"):
 *
 * 1. A semana vai de SEGUNDA a DOMINGO e tem exatamente 7 dias.
 * 2. A Semana 1 de um mês é a semana que CONTÉM o dia 1 daquele mês.
 * 3. Os sete dias da semana recebem o MESMO mês de referência: o mês que contém
 *    o dia 1 daquela semana. Se 01/11 cair num domingo, a semana 26/10 a 01/11
 *    é integralmente NOVEMBRO — Semana 1.
 * 4. A semana que contém o dia 1 é sempre a Semana 1; as seguintes são
 *    sequenciais; a numeração reinicia em 1 a cada mês.
 * 5. Nunca dividir uma semana entre dois meses. NÃO usar a maioria dos dias,
 *    NÃO usar o mês da segunda-feira, NÃO usar a semana ISO do ano.
 *
 * COMO ISSO SE CALCULA (duas identidades que simplificam tudo):
 *
 * a) MÊS DA SEMANA = MÊS DO DOMINGO da semana.
 *    A Semana 1 de M contém M/01, e o domingo dessa semana está entre o dia 1
 *    e o dia 7 de M — logo cai sempre em M. E toda semana posterior de M tem o
 *    domingo 7 dias depois do anterior, também em M, até a última semana de M
 *    (a que termina antes do domingo... ver abaixo). Assim, olhar o domingo da
 *    semana decide o mês sem ambiguidade e sem consultar o mês da segunda.
 *
 * b) NÚMERO DA SEMANA = floor((dia_do_domingo - 1) / 7) + 1.
 *    Os domingos das semanas de M são s1, s1+7, s1+14… com s1 entre 1 e 7.
 *    A fórmula devolve k exatamente para o k-ésimo domingo dessa sequência.
 *
 * Consequências (intencionais, decorrem das regras acima):
 *  - Os dias do fim do mês anterior que caem na semana que contém o dia 1
 *    passam a pertencer ao mês novo (26 a 31/10 numa Semana 1 de novembro).
 *  - Os últimos dias de um mês podem pertencer à Semana 1 do mês seguinte
 *    (28 a 31/12 quando 01/01 cai na mesma semana).
 *  - Um mês tem de 4 a 5 semanas.
 *
 * Exemplos canônicos em 2026:
 *   Dezembro: 01/12 é terça -> Semana 1 = 30/11 a 06/12 (igual à regra anterior)
 *   Fevereiro: 01/02 é domingo -> Semana 1 = 26/01 a 01/02
 *   Agosto:    01/08 é sábado -> Semana 1 = 27/07 a 02/08
 */

export interface SemanaMes {
  numero: number // 1..5
  nome: string // "Semana 1"
  inicioStr: string // "YYYY-MM-DD" (segunda)
  fimStr: string // "YYYY-MM-DD" (domingo)
  inicioFormatado: string // "DD/MM"
  fimFormatado: string // "DD/MM"
  label: string // "Semana 1 (30/11 a 06/12)"
  dias: number // dias da semana que caem no mês de referência (informativo)
  ano: number // ano do mês de referência
  mes: number // mês de referência (1..12)
}

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

function toDateStr(d: Date): string {
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`
}

function toShortDateStr(d: Date): string {
  return `${pad2(d.getUTCDate())}/${pad2(d.getUTCMonth() + 1)}`
}

function addDaysUTC(date: Date, days: number): Date {
  const result = new Date(date.getTime())
  result.setUTCDate(result.getUTCDate() + days)
  return result
}

/** Segunda-feira da semana que contém `d` (a própria segunda se já for). */
function segundaDaSemana(d: Date): Date {
  const dow = d.getUTCDay() // 0=dom, 1=seg … 6=sáb
  return addDaysUTC(d, dow === 0 ? -6 : 1 - dow)
}

/** Domingo da semana que contém `d`. */
function domingoDaSemana(d: Date): Date {
  const dow = d.getUTCDay()
  return addDaysUTC(d, dow === 0 ? 0 : 7 - dow)
}

/**
 * As semanas de um mês de referência, conforme a especificação acima.
 *
 * @param ano Ano com 4 dígitos (ex: 2026)
 * @param mes Mês de 1 a 12 (ex: 12 para Dezembro)
 */
export function getSemanasDoMes(ano: number, mes: number): SemanaMes[] {
  if (!ano || !mes || mes < 1 || mes > 12) {
    return []
  }

  const primeiroDia = new Date(Date.UTC(ano, mes - 1, 1))

  // Semana 1 = semana que contém o dia 1º (pode começar no mês anterior).
  let seg = segundaDaSemana(primeiroDia)

  const semanas: SemanaMes[] = []
  let numero = 0

  // Todas as semanas cujo DOMINGO cai neste mês pertencem a ele. Paramos na
  // primeira cujo domingo já é do mês seguinte.
  while (true) {
    const dom = addDaysUTC(seg, 6)
    if (dom.getUTCFullYear() !== ano || dom.getUTCMonth() !== mes - 1) break

    numero++
    // Dias da semana que caem no mês — apenas informativo (a regra NÃO usa a
    // maioria; a semana pertence ao mês pelo critério do domingo).
    let diasNoMes = 0
    for (let i = 0; i < 7; i++) {
      const d = addDaysUTC(seg, i)
      if (d.getUTCFullYear() === ano && d.getUTCMonth() === mes - 1) diasNoMes++
    }

    semanas.push({
      numero,
      nome: `Semana ${numero}`,
      inicioStr: toDateStr(seg),
      fimStr: toDateStr(dom),
      inicioFormatado: toShortDateStr(seg),
      fimFormatado: toShortDateStr(dom),
      label: `Semana ${numero} (${toShortDateStr(seg)} a ${toShortDateStr(dom)})`,
      dias: diasNoMes,
      ano,
      mes,
    })

    seg = addDaysUTC(seg, 7)
  }

  return semanas
}

/**
 * Qual (ano, mês, número) de semana uma data pertence.
 * Implementa diretamente as identidades (a) e (b) do cabeçalho.
 */
export function semanaDaData(data: Date): { ano: number; mes: number; numero: number } {
  const dom = domingoDaSemana(data)
  return {
    ano: dom.getUTCFullYear(),
    mes: dom.getUTCMonth() + 1,
    numero: Math.floor((dom.getUTCDate() - 1) / 7) + 1,
  }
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
 * Considera apenas as semanas da lista recebida; datas de outras semanas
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
  /** Total de impostos apurados = Sem Frete − Líquido (NÃO inclui IBS/CBS). */
  impostosTotal: number
  linhas: number
}

/**
 * Agrega os valores monetários de vendas por semana do calendário.
 *
 * ATENÇÃO à chave do agrupamento: usa o ÍNDICE da semana, não o `numero`.
 * Como a numeração reinicia em cada mês, em multi-mês existem duas "Semana 1";
 * agrupar por `numero` somaria as duas numa linha só.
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
      impostosTotal: 0,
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
    // Impostos: SO conta quando o liquido foi realmente apurado. Linha sem
    // valor_liquido (o SAP nao devolveu o INV4 daquele item) entraria como
    // "sem_frete - 0" e inflaria o total com o valor cheio da mercadoria.
    // Mesma guarda usada no vendas_list para o impostos_total.
    const __liqVenda = Number(venda.valor_liquido) || 0
    if (__liqVenda > 0) {
      acc.impostosTotal += (Number(venda.total_nf_sem_frete) || 0) - __liqVenda
    }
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
    return toDateStr(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())))
  }
  return null
}
