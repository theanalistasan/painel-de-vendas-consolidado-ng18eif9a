// Drawer de comparação SAP x Receita/Correios (olho da Fila de Pendências).
// Abre lateralmente sem sair da lista: esquerda = SAP, direita = Receita/Correios,
// cada campo marcado IGUAL (verde) / DIFERENTE (amarelo) / SÓ NUM LADO (cinza)
// pelas flags div_* gravadas na carga. Rodapé: "Aprovar e gravar no SAP".

import { useEffect, useRef, useState } from 'react'
import { ArrowRightLeft, Check, X, Eye, Loader2, Undo2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Badge } from '@/components/ui/badge'
import { Separator } from '@/components/ui/separator'
import { cn } from '@/lib/utils'
import {
  aprovarPendenciaNoSap,
  fetchEnderecosSap,
  formatarCnpj,
  formatarDataPendencia,
  transferirEnderecoParaEntrega,
  type CampoAprovavel,
  type EnderecoSapBloco,
  type EnderecosSapResultado,
  type RegistroPendencia,
  type SapRelido,
} from '@/services/filaPendencias'

export interface ComparacaoDrawerProps {
  registro: RegistroPendencia | null
  open: boolean
  onClose: () => void
  /** Chamado após aprovar com sucesso (recarrega a lista). */
  onAprovado?: () => void
}

/** Lado SAP do cadastro (o que o cliente tem no ERP hoje). */
const LADO_SAP: { campo: keyof RegistroPendencia; label: string }[] = [
  { campo: 'nome_cliente', label: 'Razão social' },
  { campo: 'cnpj', label: 'CNPJ' },
  { campo: 'sap_logradouro', label: 'Logradouro' },
  { campo: 'sap_numero', label: 'Número' },
  { campo: 'sap_bairro', label: 'Bairro' },
  { campo: 'sap_municipio', label: 'Município' },
  { campo: 'sap_uf', label: 'UF' },
  { campo: 'sap_cep', label: 'CEP' },
  { campo: 'sap_telefone', label: 'Telefone' },
  { campo: 'sap_celular', label: 'Celular' },
  { campo: 'sap_email', label: 'E-mail' },
]

/** Lado Receita/Correios (o que veio da consulta externa). */
const LADO_RECEITA: { campo: keyof RegistroPendencia; label: string }[] = [
  { campo: 'rf_razao', label: 'Razão social' },
  { campo: 'rf_fantasia', label: 'Nome fantasia' },
  { campo: 'rf_situacao', label: 'Situação' },
  { campo: 'rf_natureza', label: 'Natureza jurídica' },
  { campo: 'rf_porte', label: 'Porte' },
  { campo: 'rf_capital', label: 'Capital social' },
  { campo: 'rf_abertura', label: 'Abertura' },
  { campo: 'rf_cnae', label: 'CNAE' },
  { campo: 'rf_logradouro', label: 'Logradouro' },
  { campo: 'rf_numero', label: 'Número' },
  { campo: 'rf_bairro', label: 'Bairro' },
  { campo: 'rf_municipio', label: 'Município' },
  { campo: 'rf_uf', label: 'UF' },
  { campo: 'rf_cep', label: 'CEP' },
  { campo: 'rf_telefone', label: 'Telefone' },
  { campo: 'rf_email', label: 'E-mail' },
]

/** Formata valores especiais (CNPJ) para comparação/exibição. */
function valorExibicao(reg: RegistroPendencia, campo: keyof RegistroPendencia): string {
  const v = String(reg[campo] ?? '').trim()
  if (campo === 'cnpj') return formatarCnpj(v) || v
  return v
}

type EstadoCampo = 'igual' | 'diferente' | 'so_num_lado' | 'vazio'

/** Estado do par de campos: usa a flag div_* da carga; sem flag, compara os valores. */
function estadoPar(
  reg: RegistroPendencia,
  campoSap: keyof RegistroPendencia,
  campoRf: keyof RegistroPendencia,
): EstadoCampo {
  const flagMap: Record<string, string> = {
    nome_cliente: 'div_nome',
    cnpj: 'div_nome',
    sap_logradouro: 'div_logradouro',
    sap_cep: 'div_cep',
    sap_bairro: 'div_bairro',
    sap_municipio: 'div_municipio',
    sap_uf: 'div_uf',
  }
  const flag = flagMap[String(campoSap)]
  const temSap = !!valorExibicao(reg, campoSap)
  const temRf = !!valorExibicao(reg, campoRf)
  if (!temSap && !temRf) return 'vazio'
  if (!temSap || !temRf) return 'so_num_lado'
  if (flag && reg[flag as keyof RegistroPendencia]) {
    const f = String(reg[flag as keyof RegistroPendencia])
      .trim()
      .toUpperCase()
    if (f === 'S') return 'diferente'
    if (f === 'N') return 'igual'
  }
  // Sem flag gravada: compara normalizado (maiúsculas, sem acento).
  const norm = (s: string) =>
    s
      .toUpperCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/\D/g, '')
  return norm(valorExibicao(reg, campoSap)) === norm(valorExibicao(reg, campoRf))
    ? 'igual'
    : 'diferente'
}

const MARCACAO: Record<Exclude<EstadoCampo, 'vazio'>, { label: string; cls: string }> = {
  igual: { label: 'IGUAL', cls: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
  diferente: { label: 'DIFERENTE', cls: 'bg-amber-50 text-amber-800 border-amber-300' },
  so_num_lado: { label: 'SÓ NUM LADO', cls: 'bg-slate-100 text-slate-500 border-slate-200' },
}

function LinhaCampo(props: {
  label: string
  esquerda: string
  direita: string
  estado: EstadoCampo
}) {
  const { label, esquerda, direita, estado } = props
  const mar = estado === 'vazio' ? null : MARCACAO[estado]
  return (
    <div className="grid grid-cols-[1fr_auto_1fr] gap-2 items-start py-1.5 border-b border-slate-50 last:border-0">
      <p
        className={cn(
          'text-[11px] break-words min-h-[1rem]',
          esquerda ? 'text-slate-800' : 'text-slate-300 italic',
        )}
        title={esquerda || undefined}
      >
        {esquerda || '—'}
      </p>
      <div className="flex flex-col items-center gap-0.5 min-w-[92px]">
        {mar ? (
          <Badge variant="outline" className={cn('text-[9px] font-bold px-1.5 py-0', mar.cls)}>
            {mar.label}
          </Badge>
        ) : (
          <span className="text-[9px] text-slate-300">—</span>
        )}
        <span className="text-[9px] text-slate-400 text-center leading-tight">{label}</span>
      </div>
      <p
        className={cn(
          'text-[11px] break-words min-h-[1rem] text-right',
          direita ? 'text-slate-800' : 'text-slate-300 italic',
        )}
        title={direita || undefined}
      >
        {direita || '—'}
      </p>
    </div>
  )
}

/** Rótulo dos campos de contato aprovados (resposta do aprovar-sap). */
const LABEL_CAMPO_APROVADO: Record<string, string> = {
  email: 'E-mail',
  telefone: 'Telefone',
  celular: 'Celular',
}

/** Linha de contato EDITÁVEL: lado esquerdo = SAP, direito = input livre
 *  (o vendedor corrige ali mesmo; vai ao aprovar-sap como email/telefone/celular). */
function LinhaContatoEditavel(props: {
  id: string
  label: string
  esquerda: string
  receita: string
  valor: string
  tipo: 'email' | 'tel'
  desabilitado: boolean
  placeholder: string
  onChange: (v: string) => void
}) {
  const { id, label, esquerda, receita, valor, tipo, desabilitado, placeholder, onChange } = props
  // Badge REAL: lado SAP (esquerda) contra o lado RECEITA (receita) — antes o
  // estado comparava o SAP com o próprio input, que nasce preenchido com o
  // sap_telefone/sap_email → sempre IGUAL e a Receita nem aparecia.
  // O campo editável continua guardando o que o operador digitar (vai ao
  // aprovar-sap como email/telefone/celular).
  // Telefone compara SÓ DÍGITOS ((98) 3302-5126 == 9833025126); e-mail
  // compara em texto, sem maiúsculas/minúsculas.
  const estado: EstadoCampo = (() => {
    const sap = esquerda.trim()
    const rf = receita.trim()
    if (!sap && !rf) return 'vazio'
    if (!sap || !rf) return 'so_num_lado'
    if (tipo === 'tel') {
      return esquerda.replace(/\D/g, '') === receita.replace(/\D/g, '') ? 'igual' : 'diferente'
    }
    return sap.toLowerCase() === rf.toLowerCase() ? 'igual' : 'diferente'
  })()
  const mar = estado === 'vazio' ? null : MARCACAO[estado]
  return (
    <div className="grid grid-cols-[1fr_auto_1fr] gap-2 items-start py-1.5 border-b border-slate-50 last:border-0">
      <p
        className={cn(
          'text-[11px] break-words min-h-[1rem]',
          esquerda ? 'text-slate-800' : 'text-slate-300 italic',
        )}
        title={esquerda || undefined}
      >
        {esquerda || '—'}
      </p>
      <div className="flex flex-col items-center gap-0.5 min-w-[92px]">
        {mar ? (
          <Badge variant="outline" className={cn('text-[9px] font-bold px-1.5 py-0', mar.cls)}>
            {mar.label}
          </Badge>
        ) : (
          <span className="text-[9px] text-slate-300">—</span>
        )}
        <span id={id + '-lbl'} className="text-[9px] text-slate-400 text-center leading-tight">
          {label} (editável)
        </span>
      </div>
      <div className="flex flex-col items-end gap-1">
        <p
          className={cn(
            'text-[11px] break-words min-h-[1rem] text-right',
            receita ? 'text-slate-800' : 'text-slate-300 italic',
          )}
          title={receita || undefined}
        >
          {receita || '—'}
        </p>
        <Input
          id={id}
          type={tipo}
          value={valor}
          placeholder={placeholder}
          disabled={desabilitado}
          autoComplete="off"
          aria-labelledby={id + '-lbl'}
          onChange={(e) => onChange(e.target.value)}
          className="h-7 w-full max-w-[230px] text-[11px] text-right border-input bg-white"
        />
      </div>
    </div>
  )
}

/** Linha de campo com caixa de seleção na coluna da direita (Receita):
 *  o operador marca o que gravar — nada vai ao SAP sem a marcação. */
function LinhaCampoMarcavel(props: {
  id: string
  label: string
  esquerda: string
  direita: string
  estado: EstadoCampo
  marcado: boolean
  desabilitado: boolean
  onToggle: (v: boolean) => void
}) {
  const { id, label, esquerda, direita, estado, marcado, desabilitado, onToggle } = props
  const mar = estado === 'vazio' ? null : MARCACAO[estado]
  return (
    <div className="grid grid-cols-[1fr_auto_1fr_auto] gap-2 items-start py-1.5 border-b border-slate-100 last:border-0">
      <p
        className={cn(
          'text-[11px] break-words min-h-[1rem]',
          esquerda ? 'text-slate-800' : 'text-slate-300 italic',
        )}
        title={esquerda || undefined}
      >
        {esquerda || '—'}
      </p>
      <div className="flex flex-col items-center gap-0.5 min-w-[92px]">
        {mar ? (
          <Badge variant="outline" className={cn('text-[9px] font-bold px-1.5 py-0', mar.cls)}>
            {mar.label}
          </Badge>
        ) : (
          <span className="text-[9px] text-slate-300">—</span>
        )}
        <span className="text-[9px] text-slate-400 text-center leading-tight">{label}</span>
      </div>
      <p
        className={cn(
          'text-[11px] break-words min-h-[1rem] text-right',
          direita ? 'text-slate-800' : 'text-slate-300 italic',
        )}
        title={direita || undefined}
      >
        {direita || '—'}
      </p>
      <label
        className={cn(
          'flex items-center justify-center pt-0.5',
          desabilitado ? 'cursor-not-allowed' : 'cursor-pointer',
        )}
        title={'Gravar ' + label + ' da Receita no SAP'}
      >
        <input
          id={id}
          type="checkbox"
          className="accent-[#0B6E99] w-3.5 h-3.5"
          checked={marcado}
          disabled={desabilitado}
          onChange={(e) => onToggle(e.target.checked)}
          aria-label={'Gravar ' + label + ' da Receita no SAP'}
        />
      </label>
    </div>
  )
}

/** Campos da Receita que podem ser escolhidos para gravar no SAP (Opção B). */
const CAMPOS_APROVAVEIS: { campo: CampoAprovavel; label: string }[] = [
  { campo: 'rf_logradouro', label: 'Logradouro' },
  { campo: 'rf_numero', label: 'Número' },
  { campo: 'rf_bairro', label: 'Bairro' },
  { campo: 'rf_municipio', label: 'Município' },
  { campo: 'rf_uf', label: 'UF' },
  { campo: 'rf_cep', label: 'CEP' },
  { campo: 'rf_telefone', label: 'Telefone' },
  { campo: 'rf_email', label: 'E-mail' },
]

/** Campo SAP que é o par de cada rf_* aprovável. */
const SAP_PAR: Record<CampoAprovavel, keyof RegistroPendencia> = {
  rf_logradouro: 'sap_logradouro',
  rf_numero: 'sap_numero',
  rf_bairro: 'sap_bairro',
  rf_municipio: 'sap_municipio',
  rf_uf: 'sap_uf',
  rf_cep: 'sap_cep',
  rf_telefone: 'sap_telefone',
  rf_email: 'sap_email',
}

/** Normaliza endereço/texto: maiúsculas, sem acento, espaços colapsados. */
function normTexto(s: string): string {
  return String(s || '')
    .trim()
    .toUpperCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
}

/** Campos do endereço (lado SAP/Receita) que o checkbox do bloco de endereço
 *  principal marca/desmarca — os mesmos da coluna Receita. */
const CAMPOS_ENDERECO: CampoAprovavel[] = [
  'rf_logradouro',
  'rf_numero',
  'rf_bairro',
  'rf_municipio',
  'rf_uf',
  'rf_cep',
]

/** Um endereço (SAP ou Receita) em texto de uma linha, na ordem da NF. */
function textoEndereco(e: {
  logradouro?: string
  numero?: string
  bairro?: string
  municipio?: string
  uf?: string
  cep?: string
}): string {
  const partes: string[] = []
  const rua = String(e.logradouro || '').trim()
  const num = String(e.numero || '').trim()
  if (rua) partes.push(num ? rua + ', ' + num : rua)
  else if (num) partes.push('nº ' + num)
  const bairro = String(e.bairro || '').trim()
  if (bairro) partes.push(bairro)
  const cidade = String(e.municipio || '').trim()
  const uf = String(e.uf || '').trim()
  if (cidade || uf) partes.push(cidade + (cidade && uf ? '/' : '') + uf)
  const cep = String(e.cep || '').trim()
  if (cep) partes.push('CEP ' + cep)
  return partes.join(' · ')
}

/** Compara um campo de endereço: CEP só dígitos; texto normalizado. */
function enderecoDifere(sapV: string, rfV: string, isCep?: boolean): boolean {
  if (!String(rfV || '').trim()) return false
  if (isCep) return String(sapV || '').replace(/\D/g, '') !== String(rfV || '').replace(/\D/g, '')
  return normTexto(sapV) !== normTexto(rfV)
}

/** O campo está DIFERENTE do SAP? (estado inicial da checkbox: marcada só
 *  quando diferente). Igual por valor — não pela flag div_* da carga, que fica
 *  velha depois da releitura do BP. Case/acentos/dígitos conforme o campo:
 *  'Rua Renato Eleuterio Diniz' × 'RUA RENATO ELEUTERIO DINIZ' = DIFERENTE. */
function campoDiferente(reg: RegistroPendencia, campo: CampoAprovavel): boolean {
  const rf = String(reg[campo] ?? '').trim()
  if (!rf) return false // Receita vazia → nunca nasce marcada
  const sap = String(reg[SAP_PAR[campo]] ?? '').trim()
  if (!sap) return true // SÓ NUM LADO: Receita tem valor e SAP não → divergência
  if (campo === 'rf_telefone' || campo === 'rf_cep')
    return rf.replace(/\D/g, '') !== sap.replace(/\D/g, '')
  if (campo === 'rf_email') return rf.toLowerCase() !== sap.toLowerCase()
  return normTexto(rf) !== normTexto(sap)
}

export function ComparacaoDrawer({ registro, open, onClose, onAprovado }: ComparacaoDrawerProps) {
  const [aprovando, setAprovando] = useState(false)
  const [erroAprovar, setErroAprovar] = useState('')
  const [msgSucesso, setMsgSucesso] = useState('')
  // Contato editável: pré-preenchido com o lado SAP (e-mail/telefone) e VAZIO
  // no celular (a Receita não devolve celular — caso de uso principal).
  const [email, setEmail] = useState('')
  const [telefone, setTelefone] = useState('')
  const [celular, setCelular] = useState('')
  // Registro VIVO da comparação: após aprovar, o aprovar-sap RELÊ o BP e grava
  // as colunas sap_* — o drawer reflete os valores relidos (o lado SAP deixa
  // de ser o retrato da carga de 18/12; causa 3 do bug do olho).
  const [registroVivo, setRegistroVivo] = useState<RegistroPendencia | null>(null)
  useEffect(() => {
    setRegistroVivo(registro)
  }, [registro])
  const reg = registroVivo || registro

  // ── Endereços AO VIVO do SAP (principal = cobrança, entrega = bo_ShipTo) ──
  // A fila traz um retrato da carga; o drawer confirma na Service Layer ao
  // abrir (uma chamada por cliente). O botão de transferir só existe com a
  // entrega confirmada VAZIA.
  const [endSap, setEndSap] = useState<EnderecosSapResultado | null>(null)
  const [carregandoEnd, setCarregandoEnd] = useState(false)
  const [erroEnd, setErroEnd] = useState('')
  const [transferindo, setTransferindo] = useState(false)

  // Recebe o endereço principal relido do SAP: alimenta as linhas sap_* e
  // recalcula as flags div_* do endereço (a carga fica velha após o PATCH).
  const aplicarEnderecosSap = (r: EnderecosSapResultado) => {
    setEndSap(r)
    if (!r || !r.ok || !r.principal) return
    const p = r.principal
    setRegistroVivo((atual) => {
      if (!atual) return atual
      return {
        ...atual,
        sap_logradouro: p.logradouro,
        sap_numero: p.numero,
        sap_bairro: p.bairro,
        sap_municipio: p.municipio,
        sap_uf: p.uf,
        sap_cep: p.cep,
        div_logradouro: enderecoDifere(p.logradouro, atual.rf_logradouro || '') ? 'S' : 'N',
        div_bairro: enderecoDifere(p.bairro, atual.rf_bairro || '') ? 'S' : 'N',
        div_municipio: enderecoDifere(p.municipio, atual.rf_municipio || '') ? 'S' : 'N',
        div_uf: enderecoDifere(p.uf, atual.rf_uf || '') ? 'S' : 'N',
        div_cep: enderecoDifere(p.cep, atual.rf_cep || '', true) ? 'S' : 'N',
      } as RegistroPendencia
    })
  }

  useEffect(() => {
    if (!open || !registro) return
    let cancelado = false
    setEndSap(null)
    setErroEnd('')
    setCarregandoEnd(true)
    fetchEnderecosSap(registro.card_code)
      .then((r) => {
        if (cancelado) return
        if (r && r.ok) {
          aplicarEnderecosSap(r)
        } else {
          setErroEnd((r && r.erro) || 'Não foi possível ler os endereços no SAP.')
        }
      })
      .catch((err) => {
        if (cancelado) return
        setErroEnd(err instanceof Error ? err.message : 'Falha ao ler os endereços no SAP.')
      })
      .finally(() => {
        if (!cancelado) setCarregandoEnd(false)
      })
    return () => {
      cancelado = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, registro?.card_code])

  // Reseta os campos editáveis quando abre/ troca de registro.
  useEffect(() => {
    if (open && registro) {
      setRegistroVivo(registro)
      setEmail(valorExibicao(registro, 'sap_email'))
      setTelefone(valorExibicao(registro, 'sap_telefone'))
      setCelular(valorExibicao(registro, 'sap_celular'))
      setErroAprovar('')
      setMsgSucesso('')
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, registro?.id])

  // Após o 204, o SAP relido substitui o registro vivo e os três inputs de
  // contato re-sincronizam com ele — a comparação sai coerente com o IGUAL.
  const aplicarSapRelido = (
    rel: SapRelido,
    extras?: { status?: string; aprovado_por?: string; aprovado_em?: string },
  ) => {
    setRegistroVivo((atual) => {
      if (!atual) return atual
      return {
        ...atual,
        ...rel,
        status: (extras?.status as RegistroPendencia['status']) || atual.status,
        aprovado_por: extras?.aprovado_por || atual.aprovado_por,
        aprovado_em: extras?.aprovado_em || atual.aprovado_em,
        n_divergencias: Number(rel.n_divergencias ?? atual.n_divergencias ?? 0),
      }
    })
    setEmail(String(rel.sap_email || '').trim())
    setTelefone(String(rel.sap_telefone || '').trim())
    setCelular(String(rel.sap_celular || '').trim())
  }

  // Checkboxes nascem MARCADAS só nos campos DIFERENTES do SAP; iguais →
  // desmarcadas (não regrava valor já igual, não suja o log). Reavaliadas
  // quando o registro vivo muda (abertura do drawer e releitura do SAP).
  const [selecionados, setSelecionados] = useState<Record<CampoAprovavel, boolean>>({
    rf_logradouro: false,
    rf_numero: false,
    rf_bairro: false,
    rf_municipio: false,
    rf_uf: false,
    rf_cep: false,
    rf_telefone: false,
    rf_email: false,
  })
  useEffect(() => {
    if (!open) return
    const alvo = registroVivo || registro
    if (!alvo) return
    setSelecionados(() => {
      const novo = {} as Record<CampoAprovavel, boolean>
      CAMPOS_APROVAVEIS.forEach(({ campo }) => {
        novo[campo] = campoDiferente(alvo, campo)
      })
      return novo
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, registroVivo, registro?.id])
  const botaoFecharRef = useRef<HTMLButtonElement | null>(null)
  const gatilhoRef = useRef<HTMLElement | null>(null)

  // Foco no drawer ao abrir; volta ao gatilho ao fechar; fecha no Escape.
  useEffect(() => {
    if (!open) return
    gatilhoRef.current = document.activeElement as HTMLElement | null
    const t = setTimeout(() => botaoFecharRef.current?.focus(), 0)
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.stopPropagation()
        onClose()
      }
    }
    document.addEventListener('keydown', onKey, true)
    return () => {
      clearTimeout(t)
      document.removeEventListener('keydown', onKey, true)
      gatilhoRef.current?.focus?.()
    }
  }, [open, onClose])

  if (!open || !registro) return null

  const aprovar = async () => {
    setAprovando(true)
    setErroAprovar('')
    setMsgSucesso('')
    // Grava SÓ os campos da Receita escolhidos e com valor (lado direita).
    const campos: Partial<Record<CampoAprovavel, string>> = {}
    CAMPOS_APROVAVEIS.forEach(({ campo }) => {
      if (!selecionados[campo]) return
      const v = String(reg[campo] ?? '').trim()
      if (v) campos[campo] = v
    })
    // Contatos editáveis do drawer (livres) — validação client-side espelha a
    // do backend. Valor IGUAL ao SAP NÃO vai (não regrava, não suja o log);
    // valor DIFERENTE do SAP (ou SAP vazio preenchido) SEMPRE vai, mesmo com
    // a checkbox da Receita desmarcada.
    const contato: { email?: string; telefone?: string; celular?: string } = {}
    const emailV = email.trim()
    const telV = telefone.replace(/\D/g, '')
    const celV = celular.replace(/\D/g, '')
    const sapTel = String(reg.sap_telefone ?? '').replace(/\D/g, '')
    const sapCel = String(reg.sap_celular ?? '').replace(/\D/g, '')
    const sapEmail = String(reg.sap_email ?? '').trim()
    const telDif = telV !== sapTel
    const celDif = celV !== sapCel
    const emailDif = emailV.toLowerCase() !== sapEmail.toLowerCase()
    if (emailV) {
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailV)) {
        setErroAprovar('E-mail inválido — precisa ter @ e ponto (ex.: nome@empresa.com.br).')
        setAprovando(false)
        return
      }
      if (emailDif) contato.email = emailV
    }
    if (telV) {
      if (telV.length < 10 || telV.length > 11) {
        setErroAprovar('Telefone inválido — use 10 ou 11 dígitos, com DDD (ex.: 1140001234).')
        setAprovando(false)
        return
      }
      if (telDif) contato.telefone = telV
    }
    if (celV) {
      if (celV.length < 10 || celV.length > 11) {
        setErroAprovar('Celular inválido — use 10 ou 11 dígitos, com DDD (ex.: 11999998888).')
        setAprovando(false)
        return
      }
      if (celDif) contato.celular = celV
    }
    try {
      const r = await aprovarPendenciaNoSap(registro.card_code, campos, contato)
      if (r.gravado) {
        if (r.sap_relido)
          aplicarSapRelido(r.sap_relido, {
            status: r.status,
            aprovado_por: r.aprovado_por,
            aprovado_em: r.aprovado_em,
          })
        setMsgSucesso(
          'Gravado no SAP' +
            (r.campos && r.campos.length
              ? ' (' +
                r.campos
                  .map(
                    (c) =>
                      CAMPOS_APROVAVEIS.find((x) => x.campo === c)?.label ||
                      LABEL_CAMPO_APROVADO[c] ||
                      c,
                  )
                  .join(', ') +
                ')'
              : ''),
        )
        onAprovado?.()
      } else {
        setErroAprovar(r.erro || 'O SAP não confirmou a gravação. Tente novamente.')
        onAprovado?.()
      }
    } catch (err) {
      setErroAprovar(err instanceof Error ? err.message : 'Tente novamente.')
    } finally {
      setAprovando(false)
    }
  }

  // O principal do SAP DIVERGE da Receita? (mesma régua da comparação: CEP só
  // dígitos, texto normalizado; Receita vazia nunca conta como divergência).
  const principalDivergente = CAMPOS_ENDERECO.some((campo) => campoDiferente(reg, campo))

  // Botão do bloco de entrega: passa o endereço divergente (o que está no SAP)
  // para a entrega VAZIA e grava o da Receita no principal. O backend relê o
  // BP e só marca gravado:true se a releitura confirmar.
  const transferir = async () => {
    setTransferindo(true)
    setErroAprovar('')
    setMsgSucesso('')
    try {
      const r = await transferirEnderecoParaEntrega(registro.card_code)
      if (r.gravado) {
        setEndSap((atual) =>
          atual
            ? {
                ...atual,
                principal: r.principal || atual.principal,
                entrega: r.entrega || atual.entrega,
                entrega_vazia: false,
                shipto_default: r.shipto_default || atual.shipto_default,
              }
            : atual,
        )
        if (r.principal) {
          const p = r.principal
          setRegistroVivo((atual) => {
            if (!atual) return atual
            return {
              ...atual,
              ...(r.sap_relido || {}),
              sap_logradouro: p.logradouro,
              sap_numero: p.numero,
              sap_bairro: p.bairro,
              sap_municipio: p.municipio,
              sap_uf: p.uf,
              sap_cep: p.cep,
              status: (r.status as RegistroPendencia['status']) || atual.status,
              aprovado_por: r.aprovado_por || atual.aprovado_por,
              aprovado_em: r.aprovado_em || atual.aprovado_em,
            } as RegistroPendencia
          })
        }
        setMsgSucesso('Endereço do SAP passado para a entrega e o da Receita gravado no principal.')
        onAprovado?.()
      } else {
        setErroAprovar(r.erro || 'O SAP não confirmou a transferência. Tente novamente.')
        onAprovado?.()
      }
    } catch (err) {
      setErroAprovar(err instanceof Error ? err.message : 'Tente novamente.')
    } finally {
      setTransferindo(false)
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end"
      role="dialog"
      aria-modal="true"
      aria-label={'Comparação do cadastro ' + (registro.nome_cliente || registro.card_code)}
    >
      {/* Overlay */}
      <button
        type="button"
        aria-label="Fechar comparação"
        className="absolute inset-0 bg-slate-900/40 cursor-default"
        onClick={onClose}
        tabIndex={-1}
      />
      {/* Painel lateral */}
      <div className="relative h-dvh w-full max-w-2xl bg-white shadow-2xl flex flex-col motion-safe:animate-in motion-safe:slide-in-from-right motion-safe:duration-200">
        {/* Cabeçalho */}
        <div className="flex items-start justify-between gap-3 px-5 py-4 border-b border-slate-100">
          <div className="min-w-0">
            <p className="text-[10px] uppercase tracking-wide font-bold text-slate-400">
              Comparação de cadastro
            </p>
            <h3 className="text-sm font-extrabold text-slate-900 truncate">
              {reg.nome_cliente || reg.card_code}
            </h3>
            <p className="text-[11px] text-slate-500 font-mono">
              {reg.card_code}
              {reg.cnpj ? ' · ' + (formatarCnpj(reg.cnpj) || reg.cnpj) : ''}
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {typeof reg.n_divergencias === 'number' && reg.n_divergencias > 0 && (
              <Badge className="bg-amber-500">{reg.n_divergencias} divergência(s)</Badge>
            )}
            <Button
              ref={botaoFecharRef}
              size="icon"
              variant="ghost"
              className="h-8 w-8"
              aria-label="Fechar comparação"
              onClick={onClose}
            >
              <X className="w-4 h-4" aria-hidden="true" />
            </Button>
          </div>
        </div>

        {/* Corpo: SAP à esquerda, Receita/Correios à direita */}
        <div className="flex-1 overflow-y-auto px-5 py-4">
          <div className="grid grid-cols-[1fr_auto_1fr] gap-2 items-center pb-2 sticky top-0 bg-white z-10">
            <p className="text-[11px] font-extrabold text-[#0B6E99] uppercase tracking-wide flex items-center gap-1">
              <Eye className="w-3.5 h-3.5" aria-hidden="true" /> SAP
            </p>
            <span />
            <p className="text-[11px] font-extrabold text-[#0B6E99] uppercase tracking-wide text-right">
              Receita / Correios
            </p>
          </div>
          <Separator className="mb-2" />

          {/* Razão social + CNPJ (lado a lado SAP x Receita). div_nome vem do
              aprovar-sap (recalculado na releitura do BP). */}
          <LinhaCampo
            label="Razão social"
            esquerda={String(reg.sap_razao ?? '').trim() || valorExibicao(reg, 'nome_cliente')}
            direita={valorExibicao(reg, 'rf_razao')}
            estado={
              String(reg.sap_razao ?? '').trim()
                ? String(reg.div_nome).toUpperCase() === 'N'
                  ? 'igual'
                  : String(reg.div_nome).toUpperCase() === 'S'
                    ? 'diferente'
                    : estadoPar(reg, 'nome_cliente', 'rf_razao')
                : estadoPar(reg, 'nome_cliente', 'rf_razao')
            }
          />
          {/* CNPJ é a CHAVE que liga os dois lados (mesmo campo nos dois) —
              não é comparação: fica como linha de referência. */}
          <LinhaCampo
            label="CNPJ (chave)"
            esquerda={formatarCnpj(valorExibicao(reg, 'cnpj')) || valorExibicao(reg, 'cnpj')}
            direita={formatarCnpj(valorExibicao(reg, 'cnpj')) || valorExibicao(reg, 'cnpj')}
            estado={valorExibicao(reg, 'cnpj') ? 'igual' : 'vazio'}
          />

          {/* (a) ENDEREÇO PRINCIPAL — alvo é o da Receita (Cartão CNPJ).
              Não sobrescreve sozinho: cada campo só vai ao SAP quando o
              operador marca a caixa da coluna direita. O lado SAP aqui é o
              endereço de COBRANÇA lido AO VIVO (BilltoDefault / bo_BillTo). */}
          <div className="mt-3 rounded-lg border border-[#0B6E99]/25 bg-[#0B6E99]/5 px-3 py-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2 mb-1">
              <p className="text-[10px] font-extrabold uppercase tracking-wide text-[#0B6E99]">
                Endereço principal (cobrança)
              </p>
              <div className="flex items-center gap-2">
                {carregandoEnd && (
                  <span className="text-[10px] text-slate-500 flex items-center gap-1">
                    <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" /> lendo SAP…
                  </span>
                )}
                {endSap && endSap.ok && endSap.principal && (
                  <Badge variant="outline" className="text-[9px] font-bold bg-white">
                    {endSap.principal.nome || 'cobrança'}
                  </Badge>
                )}
              </div>
            </div>
            <p className="text-[10px] text-slate-500 mb-1.5">
              O alvo é o endereço da Receita (Cartão CNPJ). Não sobrescreve sozinho: marque na
              coluna da direita o que gravar no SAP.
            </p>
            {erroEnd && (
              <p role="alert" className="text-[10px] text-red-600 mb-1.5">
                {erroEnd} — mostrando o retrato da carga.
              </p>
            )}
            {[
              ['Logradouro', 'rf_logradouro', 'sap_logradouro'],
              ['Número', 'rf_numero', 'sap_numero'],
              ['Bairro', 'rf_bairro', 'sap_bairro'],
              ['Município', 'rf_municipio', 'sap_municipio'],
              ['UF', 'rf_uf', 'sap_uf'],
              ['CEP', 'rf_cep', 'sap_cep'],
            ].map(([label, rf, sap]) => {
              const temSap = String(reg[sap as keyof RegistroPendencia] ?? '').trim()
              const temRf = String(reg[rf as keyof RegistroPendencia] ?? '').trim()
              const campo = rf as CampoAprovavel
              const dif = campoDiferente(reg, campo)
              const estado: EstadoCampo =
                !temSap && !temRf
                  ? 'vazio'
                  : !temSap || !temRf
                    ? 'so_num_lado'
                    : dif
                      ? 'diferente'
                      : 'igual'
              const desab = aprovando || !temRf
              return (
                <LinhaCampoMarcavel
                  key={rf}
                  id={'chk-' + rf}
                  label={label}
                  esquerda={temSap}
                  direita={temRf}
                  estado={estado}
                  marcado={!!selecionados[campo]}
                  desabilitado={desab}
                  onToggle={(v) => setSelecionados((s) => ({ ...s, [campo]: v }))}
                />
              )
            })}
          </div>

          {/* (b) ENDEREÇO DE ENTREGA — SAP bo_ShipTo (ShipToDefault), mostrado
              ao lado; NUNCA é sobrescrito pela Receita. O botão só existe
              quando a entrega está VAZIA e o principal do SAP DIVERGE da
              Receita; sem entrega vazia, não aparece. */}
          <div className="mt-2 rounded-lg border border-slate-200 bg-slate-50/70 px-3 py-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2 mb-1">
              <p className="text-[10px] font-extrabold uppercase tracking-wide text-slate-600">
                Endereço de entrega (SAP · ShipTo)
              </p>
              {endSap && endSap.ok && (
                <Badge variant="outline" className="text-[9px] font-bold bg-white">
                  {endSap.shipto_default || (endSap.entrega && endSap.entrega.nome) || 'sem ShipTo'}
                </Badge>
              )}
            </div>
            {endSap && endSap.ok ? (
              <>
                <p
                  className={cn(
                    'text-[11px] break-words',
                    endSap.entrega_vazia ? 'text-slate-400 italic' : 'text-slate-800',
                  )}
                >
                  {endSap.entrega_vazia
                    ? 'Entrega vazia — nenhum endereço de entrega no SAP.'
                    : textoEndereco(endSap.entrega as EnderecoSapBloco)}
                </p>
                <p className="text-[10px] text-slate-500 mt-0.5">
                  Endereço de entrega vem do SAP (BPAddresses bo_ShipTo). Nunca é sobrescrito pela
                  Receita.
                </p>
                {endSap.entrega_vazia && principalDivergente && (
                  <Button
                    size="sm"
                    variant="outline"
                    className="mt-2 h-8 text-[11px] font-bold border-[#0B6E99]/40 text-[#0B6E99]"
                    disabled={transferindo || aprovando}
                    onClick={transferir}
                    aria-label="Transferir o endereço do SAP para a entrega e gravar o da Receita no principal"
                  >
                    {transferindo ? (
                      <Loader2 className="w-3.5 h-3.5 mr-1.5 animate-spin" aria-hidden="true" />
                    ) : (
                      <ArrowRightLeft className="w-3.5 h-3.5 mr-1.5" aria-hidden="true" />
                    )}
                    Passar o endereço do SAP para a entrega e gravar o da Receita no principal
                  </Button>
                )}
                {endSap.entrega_vazia && !principalDivergente && (
                  <p className="text-[10px] text-slate-500 mt-1.5">
                    O principal do SAP já é igual ao da Receita — nada a transferir.
                  </p>
                )}
              </>
            ) : (
              <p className="text-[11px] text-slate-400 italic">
                {carregandoEnd ? 'Lendo a entrega no SAP…' : erroEnd || 'Entrega não lida no SAP.'}
              </p>
            )}
          </div>
          {/* Contatos SAP x editáveis (o vendedor corrige ali mesmo; em
              desabilitado=true volta ao SAP x Receita original). */}
          <LinhaContatoEditavel
            id="edt-telefone"
            label="Telefone"
            esquerda={valorExibicao(reg, 'sap_telefone')}
            receita={valorExibicao(reg, 'rf_telefone')}
            valor={telefone}
            tipo="tel"
            placeholder="Somente dígitos, com DDD"
            desabilitado={aprovando}
            onChange={setTelefone}
          />
          <LinhaContatoEditavel
            id="edt-celular"
            label="Celular"
            esquerda={valorExibicao(reg, 'sap_celular')}
            receita=""
            valor={celular}
            tipo="tel"
            placeholder="A Receita não devolve — preencha se souber"
            desabilitado={aprovando}
            onChange={setCelular}
          />
          <LinhaContatoEditavel
            id="edt-email"
            label="E-mail"
            esquerda={valorExibicao(reg, 'sap_email')}
            receita={valorExibicao(reg, 'rf_email')}
            valor={email}
            tipo="email"
            placeholder="nome@empresa.com.br"
            desabilitado={aprovando}
            onChange={setEmail}
          />

          {/* Dados exclusivos da Receita (sem par SAP) */}
          <div className="mt-4 rounded-lg border border-slate-100 bg-slate-50/60 px-3 py-2.5 grid grid-cols-2 gap-x-4 gap-y-1.5">
            {[
              ['Nome fantasia', 'rf_fantasia'],
              ['Situação', 'rf_situacao'],
              ['Natureza jurídica', 'rf_natureza'],
              ['Porte', 'rf_porte'],
              ['Capital social', 'rf_capital'],
              ['Abertura', 'rf_abertura'],
              ['CNAE', 'rf_cnae'],
            ].map(([label, campo]) => {
              const v = String(registro[campo as keyof RegistroPendencia] ?? '').trim()
              return (
                <p key={campo} className="text-[11px] min-w-0">
                  <span className="font-semibold text-slate-500">{label}:</span>{' '}
                  <span className={v ? 'text-slate-800' : 'text-slate-300 italic'}>{v || '—'}</span>
                </p>
              )
            })}
          </div>
        </div>

        {/* Rodapé: aprovar e gravar no SAP */}
        <div className="border-t border-slate-100 px-5 py-3.5 bg-white">
          {erroAprovar && (
            <p role="alert" className="text-xs text-red-600 mb-2">
              {erroAprovar}
            </p>
          )}
          {msgSucesso && (
            <p className="text-xs text-emerald-700 font-semibold mb-2">{msgSucesso}</p>
          )}
          {reg.status === 'atualizado' && reg.aprovado_em ? (
            <p className="text-xs text-emerald-700 font-semibold">
              Gravado no SAP em {formatarDataPendencia(reg.aprovado_em)}
              {reg.aprovado_por ? ' por ' + reg.aprovado_por : ''}.
            </p>
          ) : (
            <>
              <p className="text-[11px] text-slate-500 mb-2">
                Marque na coluna da direita os campos da Receita a gravar no SAP (o endereço
                principal tem caixa própria no bloco acima) e corrija E-mail, Telefone ou Celular
                nos campos editáveis. O PATCH só sai para o que estiver marcado ou diferente do SAP;
                o snapshot para reversão é guardado automaticamente.
              </p>
              <div className="flex flex-wrap gap-x-4 gap-y-1 mb-2.5">
                {CAMPOS_APROVAVEIS.filter(
                  (x) => x.campo === 'rf_telefone' || x.campo === 'rf_email',
                ).map(({ campo, label }) => {
                  const temValor = !!String(reg[campo] ?? '').trim()
                  const desabilitado = aprovando || !temValor
                  return (
                    <label
                      key={campo}
                      className={cn(
                        'inline-flex items-center gap-1.5 text-[11px] font-semibold',
                        desabilitado ? 'text-slate-300 cursor-not-allowed' : 'text-slate-600',
                      )}
                    >
                      <input
                        type="checkbox"
                        className="accent-[#0B6E99] w-3.5 h-3.5"
                        checked={selecionados[campo]}
                        disabled={desabilitado}
                        onChange={(e) =>
                          setSelecionados((s) => ({ ...s, [campo]: e.target.checked }))
                        }
                        aria-label={'Gravar ' + label + ' no SAP'}
                      />
                      {label}
                    </label>
                  )
                })}
              </div>
              <Button
                className="w-full font-extrabold"
                disabled={aprovando}
                onClick={aprovar}
                aria-label="Aprovar e gravar no SAP"
              >
                {aprovando ? (
                  <Loader2 className="w-4 h-4 mr-2 animate-spin" aria-hidden="true" />
                ) : (
                  <Check className="w-4 h-4 mr-2" aria-hidden="true" />
                )}
                APROVAR E GRAVAR NO SAP
              </Button>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
