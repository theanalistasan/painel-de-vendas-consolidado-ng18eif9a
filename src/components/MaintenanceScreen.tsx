import React, { useEffect, useState } from 'react'
import pb from '@/lib/pocketbase/client'
import RolandLogo from '@/components/RolandLogo'

/**
 * MaintenanceScreen — tela de aviso que SUBSTITUI a aplicação durante:
 *   - sincronização com o SAP (coleta de bases)
 *   - consolidação de vendas (a que costuma demorar)
 *
 * Fonte do estado: GET /backend/v1/manutencao/status (público, sem token —
 * o usuário pode nem estar logado quando o processo começa).
 *
 * Comportamento:
 *   - aparece sozinha quando o backend reporta processo em andamento;
 *   - mostra indicador de sincronização e a etapa REAL do processo;
 *   - desaparece sozinha quando o backend reporta `ativo: false`, revelando de
 *     novo o painel de login.
 *
 * A barra de progresso é INDETERMINADA quando o backend não informa percentual
 * (caso do SAP) e vira progresso real na consolidação, que informa lote/bloco.
 */

/**
 * Cadência da consulta: rápida quando JÁ há manutenção (para sair da tela no
 * instante em que o processo termina) e lenta no estado normal, para não somar
 * carga ao painel — que já consulta dashboard e contagens.
 */
const INTERVALO_ATIVO_MS = 4000
const INTERVALO_OCIOSO_MS = 20000

export interface EstadoManutencao {
  ativo: boolean
  tipo: string
  etapa: string
  mensagem: string
  percentual: number
  iniciado_em: string
  verificado_em: string
}

export const ESTADO_INICIAL: EstadoManutencao = {
  ativo: false,
  tipo: '',
  etapa: '',
  mensagem: '',
  percentual: 0,
  iniciado_em: '',
  verificado_em: '',
}

/** Consulta o estado público de manutenção. Nunca lança. */
export async function consultarManutencao(): Promise<EstadoManutencao> {
  try {
    const res = await pb.send<EstadoManutencao>('/backend/v1/manutencao/status', {
      method: 'GET',
    })
    if (!res || typeof res.ativo !== 'boolean') return ESTADO_INICIAL
    return { ...ESTADO_INICIAL, ...res }
  } catch {
    // Backend indisponível NÃO é sinônimo de manutenção: mantém a tela normal.
    // Prender o usuário por falha de rede seria pior que não avisar.
    return ESTADO_INICIAL
  }
}

/**
 * Hook: acompanha o estado de manutenção enquanto a aplicação está aberta.
 */
export function useManutencao(pausado?: boolean) {
  const [estado, setEstado] = useState<EstadoManutencao>(ESTADO_INICIAL)

  useEffect(() => {
    if (pausado) return
    let vivo = true
    let timer: ReturnType<typeof setTimeout>

    const tick = async () => {
      const novo = await consultarManutencao()
      if (!vivo) return
      setEstado(novo)
      timer = setTimeout(tick, novo.ativo ? INTERVALO_ATIVO_MS : INTERVALO_OCIOSO_MS)
    }

    tick()
    return () => {
      vivo = false
      clearTimeout(timer)
    }
  }, [pausado])

  return { estado, ativo: estado.ativo }
}

function tempoDecorrido(inicioIso: string): string {
  if (!inicioIso) return ''
  const ms = Date.now() - (Date.parse(inicioIso) || 0)
  if (ms < 0 || isNaN(ms)) return ''
  const s = Math.floor(ms / 1000)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  return `${m}min ${String(s % 60).padStart(2, '0')}s`
}

/** Texto humano para a etapa técnica devolvida pelo backend. */
function descreverEtapa(estado: EstadoManutencao): string {
  const e = String(estado.etapa || '')
  if (estado.tipo === 'sap') return 'Lendo dados do SAP Business One'
  if (e.indexOf('swap_bloco_') === 0) {
    const p = e.split('_')
    return `Gravando base definitiva — bloco ${p[2]} de ${p[4]}`
  }
  if (e.indexOf('gravar_lote_') === 0) {
    const p = e.split('_')
    return `Processando registros — lote ${p[2]} de ${p[4]}`
  }
  if (e === 'iniciando') return 'Preparando a consolidação'
  if (e === 'swap_iniciando') return 'Preparando a gravação final'
  if (e === 'concluido') return 'Finalizando'
  return estado.mensagem || 'Trabalhando nos dados'
}

export default function MaintenanceScreen({ estado }: { estado: EstadoManutencao }) {
  // Re-renderiza a cada segundo para o "há X" andar sem novo request.
  const [, setTick] = useState(0)
  useEffect(() => {
    const t = setInterval(() => setTick((v) => v + 1), 1000)
    return () => clearInterval(t)
  }, [])

  const ehSap = estado.tipo === 'sap'
  const temPercentual = !ehSap && estado.percentual > 0
  const decorrido = tempoDecorrido(estado.iniciado_em)
  const intervalo = estado.ativo ? INTERVALO_ATIVO_MS : INTERVALO_OCIOSO_MS

  return (
    <div
      className="fixed inset-0 z-[9999] flex items-center justify-center p-4"
      style={{ background: 'linear-gradient(135deg, #090A0F 0%, #11121A 100%)' }}
      role="status"
      aria-live="polite"
      aria-label="Sistema em atualização"
    >
      {/* Halo suave atrás do cartão */}
      <div
        className="pointer-events-none absolute h-[560px] w-[560px] rounded-full opacity-[0.07] blur-3xl"
        style={{ background: 'radial-gradient(circle, #9B58FF 0%, transparent 70%)' }}
      />

      <div
        className="relative w-full max-w-[560px] rounded-[26px] border px-6 py-9 text-center sm:px-10 sm:py-11"
        style={{
          background: '#15151C',
          borderColor: '#292933',
          boxShadow: '0 16px 24px rgba(0,0,0,.42)',
        }}
      >
        {/* Logo + nome do departamento */}
        <div className="flex justify-center">
          <RolandLogo variant="white" showSubtitle subtitle="Depto de TI" />
        </div>

        {/* Selo de status */}
        <div className="mt-7 flex justify-center">
          <span
            className="inline-flex items-center gap-2 rounded-full border px-3.5 py-1.5 text-[11px] font-bold uppercase tracking-wider"
            style={{ background: '#2D2516', borderColor: '#8B6415', color: '#FFBD32' }}
          >
            <span className="relative inline-flex h-2 w-2">
              <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-[#FFB323] opacity-75" />
              <span className="relative inline-flex h-2 w-2 rounded-full bg-[#FFB323]" />
            </span>
            {ehSap ? 'Sincronização em andamento' : 'Atualização em andamento'}
          </span>
        </div>

        {/* Título e texto */}
        <h1 className="mt-6 text-[26px] font-bold leading-tight text-[#F7F7FB] sm:text-[30px]">
          Sistema em atualização
        </h1>

        <div className="mt-4 space-y-1 text-[14px] leading-relaxed text-[#C6C5D0] sm:text-[15px]">
          {ehSap ? (
            <>
              <p>Estamos sincronizando o painel com o SAP.</p>
              <p>A aplicação será encerrada durante esse processo.</p>
              <p>
                Assim que a atualização for concluída, o painel de login será exibido novamente.
              </p>
            </>
          ) : (
            <>
              <p>Estamos consolidando a base de vendas.</p>
              <p>A aplicação será encerrada durante este processo.</p>
              <p>
                Assim que a atualização for concluída, o painel de login será exibido novamente.
              </p>
            </>
          )}
        </div>

        {/* Indicador de sincronização + estado do processo */}
        <div className="mt-8 flex flex-col items-center">
          <svg
            viewBox="0 0 44 44"
            className="h-11 w-11 animate-spin"
            style={{ animationDuration: '1.1s' }}
            aria-hidden="true"
          >
            <circle cx="22" cy="22" r="17" fill="none" stroke="#393541" strokeWidth="4" />
            <path
              d="M22 5 A17 17 0 0 1 37 16"
              fill="none"
              stroke="#9653FF"
              strokeWidth="4"
              strokeLinecap="round"
            />
          </svg>

          <p className="mt-4 text-[13px] font-medium text-[#A6A4B1]" aria-live="polite">
            {descreverEtapa(estado)}
          </p>

          {/* Barra: indeterminada no SAP, real na consolidação */}
          <div
            className="mt-3 h-1.5 w-full max-w-[320px] overflow-hidden rounded-full"
            style={{ background: '#26262F' }}
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={temPercentual ? estado.percentual : undefined}
            aria-valuetext={temPercentual ? `${estado.percentual}%` : 'Em andamento'}
          >
            {temPercentual ? (
              <div
                className="h-full rounded-full transition-all duration-700 ease-out"
                style={{
                  width: `${Math.max(3, Math.min(100, estado.percentual))}%`,
                  background: 'linear-gradient(90deg, #9B58FF 0%, #7139E6 100%)',
                }}
              />
            ) : (
              <div
                className="h-full w-1/3 rounded-full"
                style={{
                  background: 'linear-gradient(90deg, transparent, #9653FF, transparent)',
                  animation: 'manutencaoIndeterminada 1.6s ease-in-out infinite',
                }}
              />
            )}
          </div>

          <div className="mt-3 flex flex-wrap items-center justify-center gap-x-3 gap-y-1 text-[11px] text-[#777582]">
            {temPercentual && (
              <span className="font-semibold tabular-nums text-[#A6A4B1]">
                {estado.percentual}%
              </span>
            )}
            {decorrido && <span className="tabular-nums">há {decorrido}</span>}
            <span>Verificando a cada {intervalo / 1000}s</span>
          </div>
        </div>

        <p className="mt-7 text-[12px] text-[#777582]">
          Aguarde — esta tela retorna automaticamente ao login.
        </p>
      </div>

      {/* Título do sistema, discreto no rodapé */}
      <div className="pointer-events-none absolute bottom-5 left-0 right-0 text-center">
        <span className="text-[11px] uppercase tracking-[0.16em] text-[#4E4D57]">
          Painel de Vendas Consolidado
        </span>
      </div>

      <style>{`
        @keyframes manutencaoIndeterminada {
          0%   { transform: translateX(-120%); }
          100% { transform: translateX(420%); }
        }
      `}</style>
    </div>
  )
}
