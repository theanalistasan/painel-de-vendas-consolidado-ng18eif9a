import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import pb from '@/lib/pocketbase/client'
import { useToast } from '@/hooks/use-toast'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { cn } from '@/lib/utils'
import {
  AREAS_FILA,
  aprovarPropostas,
  fetchFilaValidacao,
  importarPropostas,
  parseCsvPropostas,
  rejeitarProposta,
  type AreaFila,
  type PropostaFila,
} from '@/services/filaValidacao'

const AVISO_SAP =
  'Aprovação registrada no painel; a gravação no SAP virá depois (ciclo posterior do módulo).'

const badgeStatus = (s: PropostaFila['status']) => {
  if (s === 'aprovado') return <Badge className="bg-emerald-600">aprovado</Badge>
  if (s === 'rejeitado') return <Badge variant="destructive">rejeitado</Badge>
  return <Badge variant="outline">pendente</Badge>
}

const formatarData = (iso: string): string => {
  if (!iso) return '—'
  try {
    const d = new Date(iso)
    if (isNaN(d.getTime())) return iso
    return d.toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' })
  } catch {
    return iso
  }
}

export default function FilaValidacao() {
  const { toast } = useToast()
  const [carregando, setCarregando] = useState(true)
  const [propostas, setPropostas] = useState<PropostaFila[]>([])
  const [contadores, setContadores] = useState<Record<string, number>>({})
  const [areaFiltro, setAreaFiltro] = useState<'todas' | AreaFila>('todas')
  const [selecionadas, setSelecionadas] = useState<Set<string>>(new Set())
  const [processando, setProcessando] = useState(false)
  const [rejeicaoAberta, setRejeicaoAberta] = useState<PropostaFila | null>(null)
  const [motivo, setMotivo] = useState('')
  const inputCsvRef = useRef<HTMLInputElement>(null)

  const carregar = useCallback(async () => {
    setCarregando(true)
    try {
      const res = await fetchFilaValidacao()
      setPropostas(res.propostas)
      setContadores(res.contadores.porArea ?? {})
      setSelecionadas((prev) => {
        const idsValidos = new Set(
          res.propostas.filter((p) => p.status === 'pendente').map((p) => p.id),
        )
        const next = new Set<string>()
        prev.forEach((id) => {
          if (idsValidos.has(id)) next.add(id)
        })
        return next
      })
    } catch (err) {
      console.error('[fila-validacao] erro ao carregar:', err)
      toast({
        title: 'Erro ao carregar a fila',
        description: err instanceof Error ? err.message : 'Tente novamente.',
        variant: 'destructive',
      })
    } finally {
      setCarregando(false)
    }
  }, [toast])

  useEffect(() => {
    carregar()
  }, [carregar])

  const filtradas = useMemo(
    () => (areaFiltro === 'todas' ? propostas : propostas.filter((p) => p.area === areaFiltro)),
    [propostas, areaFiltro],
  )

  const pendentesVisiveis = useMemo(
    () => filtradas.filter((p) => p.status === 'pendente'),
    [filtradas],
  )

  const totalPendentes = useMemo(
    () => AREAS_FILA.reduce((acc, a) => acc + (contadores[a] ?? 0), 0),
    [contadores],
  )

  const toggle = (id: string) => {
    setSelecionadas((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const toggleTodasVisiveis = () => {
    setSelecionadas((prev) => {
      const todasMarcadas =
        pendentesVisiveis.length > 0 && pendentesVisiveis.every((p) => prev.has(p.id))
      const next = new Set(prev)
      if (todasMarcadas) {
        pendentesVisiveis.forEach((p) => next.delete(p.id))
      } else {
        pendentesVisiveis.forEach((p) => next.add(p.id))
      }
      return next
    })
  }

  // ---------------------------------------------------------------------------
  // Importação de CSV (parse client-side; envia rows já normalizadas ao backend)
  // ---------------------------------------------------------------------------
  const aoEscolherCsv = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    e.target.value = '' // permite reimportar o mesmo arquivo
    if (!file) return
    try {
      const text = await file.text()
      const { rows, erros } = parseCsvPropostas(text)
      if (rows.length > 0) {
        const tipadas: Array<{
          card_code: string
          campo: string
          valor_sap: string
          valor_cliente: string
          area: string
          enviado_em: string
          nome_cliente?: string
        }> = rows.map((r) => ({
          card_code: r.card_code ?? '',
          campo: r.campo ?? '',
          valor_sap: r.valor_sap ?? '',
          valor_cliente: r.valor_cliente ?? '',
          area: r.area ?? '',
          enviado_em: r.enviado_em ?? '',
          ...(r.nome_cliente ? { nome_cliente: r.nome_cliente } : {}),
        }))
        const res = await importarPropostas(tipadas)
        toast({
          title: 'Importação concluída',
          description: `${res.importados} nova(s), ${res.atualizados} atualizada(s)${
            res.ignorados > 0 ? `, ${res.ignorados} ignorada(s)` : ''
          }.`,
        })
        if (res.erros.length > 0) {
          toast({
            title: 'Linhas com problema',
            description: res.erros.join(' | '),
            variant: 'destructive',
          })
        }
        await carregar()
        return
      }
      if (erros.length > 0) {
        toast({ title: 'CSV inválido', description: erros.join(' '), variant: 'destructive' })
        return
      }
      toast({ title: 'CSV sem linhas de dados', variant: 'destructive' })
    } catch (err) {
      console.error('[fila-validacao] import CSV:', err)
      toast({
        title: 'Erro na importação',
        description: err instanceof Error ? err.message : 'Verifique o arquivo e tente novamente.',
        variant: 'destructive',
      })
    } finally {
      setProcessando(false)
    }
  }

  // ---------------------------------------------------------------------------
  // Aprovação em lote — SÓ marca status/aprovador/data. NÃO grava no SAP.
  // ---------------------------------------------------------------------------
  const aprovarLote = async () => {
    if (selecionadas.size === 0) return
    setProcessando(true)
    try {
      const res = await aprovarPropostas(Array.from(selecionadas))
      toast({
        title: `${res.aprovadas} proposta(s) aprovada(s)`,
        description: AVISO_SAP,
      })
      if (res.falhas.length > 0) {
        toast({
          title: 'Algumas não puderam ser aprovadas',
          description: res.falhas.join(' | '),
          variant: 'destructive',
        })
      }
      await carregar()
    } catch (err) {
      console.error('[fila-validacao] aprovar lote:', err)
      toast({
        title: 'Erro ao aprovar',
        description: err instanceof Error ? err.message : 'Tente novamente.',
        variant: 'destructive',
      })
    } finally {
      setProcessando(false)
    }
  }

  // ---------------------------------------------------------------------------
  // Rejeição — motivo obrigatório (bloqueada sem texto)
  // ---------------------------------------------------------------------------
  const confirmarRejeicao = async () => {
    if (!rejeicaoAberta) return
    if (!motivo.trim()) {
      toast({
        title: 'Motivo obrigatório',
        description: 'Escreva o motivo da rejeição antes de confirmar.',
        variant: 'destructive',
      })
      return
    }
    setProcessando(true)
    try {
      await rejeitarProposta(rejeicaoAberta.id, motivo.trim())
      toast({ title: 'Proposta rejeitada', description: `Motivo registrado: “${motivo.trim()}”` })
      setRejeicaoAberta(null)
      setMotivo('')
      await carregar()
    } catch (err) {
      console.error('[fila-validacao] rejeitar:', err)
      toast({
        title: 'Erro ao rejeitar',
        description: err instanceof Error ? err.message : 'Tente novamente.',
        variant: 'destructive',
      })
    } finally {
      setProcessando(false)
    }
  }

  const todasVisiveisMarcadas =
    pendentesVisiveis.length > 0 && pendentesVisiveis.every((p) => selecionadas.has(p.id))

  return (
    <div className="container mx-auto max-w-6xl space-y-6 p-4 md:p-6">
      {/* Cabeçalho */}
      <div className="flex flex-col gap-2 md:flex-row md:items-center md:justify-between">
        <div>
          <h1 className="text-2xl font-bold">Fila de validação</h1>
          <p className="text-sm text-muted-foreground">
            Meu Cadastro Roland — propostas de correção de cadastro enviadas pelos clientes.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <input
            ref={inputCsvRef}
            type="file"
            accept=".csv,text/csv"
            className="hidden"
            onChange={aoEscolherCsv}
            aria-label="Arquivo CSV de propostas"
          />
          <Button
            variant="outline"
            onClick={() => inputCsvRef.current?.click()}
            disabled={processando}
          >
            Importar propostas (CSV)
          </Button>
          <Button variant="ghost" size="sm" onClick={carregar} disabled={carregando}>
            Atualizar
          </Button>
        </div>
      </div>

      {/* Aviso SAP */}
      <div className="rounded-md border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-200">
        {AVISO_SAP}
      </div>

      {/* Contadores por área + filtro */}
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => setAreaFiltro('todas')}
          className={cn(
            'rounded-full border px-3 py-1.5 text-sm transition-colors',
            areaFiltro === 'todas'
              ? 'bg-primary text-primary-foreground'
              : 'bg-background hover:bg-muted',
          )}
        >
          Todas ({totalPendentes})
        </button>
        {AREAS_FILA.map((a) => (
          <button
            key={a}
            type="button"
            onClick={() => setAreaFiltro(a)}
            className={cn(
              'rounded-full border px-3 py-1.5 text-sm transition-colors',
              areaFiltro === a
                ? 'bg-primary text-primary-foreground'
                : 'bg-background hover:bg-muted',
            )}
          >
            {a} ({contadores[a] ?? 0})
          </button>
        ))}
      </div>

      {/* Lista */}
      <Card>
        <CardHeader className="pb-3">
          <div className="flex items-center justify-between gap-4">
            <CardTitle className="text-base">
              Propostas aguardando aprovação{' '}
              <span className="text-sm font-normal text-muted-foreground">
                ({filtradas.length} exibida(s), {selecionadas.size} selecionada(s))
              </span>
            </CardTitle>
            {selecionadas.size > 0 && (
              <Button onClick={aprovarLote} disabled={processando}>
                Aprovar selecionadas ({selecionadas.size})
              </Button>
            )}
          </div>
        </CardHeader>
        <CardContent>
          {carregando ? (
            <p className="py-8 text-center text-sm text-muted-foreground">Carregando fila…</p>
          ) : filtradas.length === 0 ? (
            <div className="py-10 text-center">
              <p className="text-sm font-medium">
                Nenhuma proposta aguardando aprovação — importe um CSV.
              </p>
              <p className="mt-1 text-xs text-muted-foreground">
                Colunas esperadas: card_code, campo, valor_sap, valor_cliente, area, enviado_em
                (nome_cliente é opcional).
              </p>
            </div>
          ) : (
            <div className="overflow-x-auto overflow-y-visible">
              <table className="w-full min-w-[860px] text-sm">
                <thead>
                  <tr className="border-b text-left text-muted-foreground">
                    <th className="w-10 px-2 py-2">
                      <Checkbox
                        checked={todasVisiveisMarcadas}
                        onCheckedChange={toggleTodasVisiveis}
                        aria-label="Selecionar todas as pendentes visíveis"
                      />
                    </th>
                    <th className="px-2 py-2">Cliente</th>
                    <th className="px-2 py-2">Campo</th>
                    <th className="px-2 py-2 text-right">Valor SAP</th>
                    <th className="px-2 py-2 text-right">Valor proposto</th>
                    <th className="px-2 py-2">Data</th>
                    <th className="px-2 py-2">Área</th>
                    <th className="px-2 py-2">Status</th>
                    <th className="px-2 py-2 text-right">Ações</th>
                  </tr>
                </thead>
                <tbody>
                  {filtradas.map((p) => {
                    const pendente = p.status === 'pendente'
                    return (
                      <tr key={p.id} className="border-b last:border-0">
                        <td className="px-2 py-2">
                          <Checkbox
                            checked={pendente && selecionadas.has(p.id)}
                            disabled={!pendente}
                            onCheckedChange={() => toggle(p.id)}
                            aria-label={`Selecionar proposta ${p.card_code} / ${p.campo}`}
                          />
                        </td>
                        <td className="px-2 py-2">
                          <div className="font-medium">{p.nome_cliente || '—'}</div>
                          <div className="text-xs text-muted-foreground">{p.card_code}</div>
                        </td>
                        <td className="px-2 py-2">{p.campo}</td>
                        <td className="px-2 py-2 text-right font-mono">{p.valor_sap || '—'}</td>
                        <td className="px-2 py-2 text-right font-mono">{p.valor_cliente || '—'}</td>
                        <td className="px-2 py-2 whitespace-nowrap">
                          {formatarData(p.enviado_em)}
                        </td>
                        <td className="px-2 py-2 whitespace-nowrap">{p.area || '—'}</td>
                        <td className="px-2 py-2">{badgeStatus(p.status)}</td>
                        <td className="px-2 py-2 text-right">
                          {pendente ? (
                            <div className="flex justify-end gap-1">
                              <Button size="sm" variant="outline" onClick={() => toggle(p.id)}>
                                Selecionar
                              </Button>
                              <Button
                                size="sm"
                                variant="destructive"
                                onClick={() => {
                                  setRejeicaoAberta(p)
                                  setMotivo('')
                                }}
                              >
                                Rejeitar
                              </Button>
                            </div>
                          ) : (
                            <span className="text-xs text-muted-foreground">
                              {formatarData(p.atualizado_em)}
                              {p.aprovador ? ` · ${p.aprovador}` : ''}
                              {p.status === 'rejeitado' && p.motivo_rejeicao
                                ? ` · ${p.motivo_rejeicao}`
                                : ''}
                            </span>
                          )}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Diálogo de rejeição */}
      <Dialog
        open={rejeicaoAberta !== null}
        onOpenChange={(open) => {
          if (!open) {
            setRejeicaoAberta(null)
            setMotivo('')
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Rejeitar proposta</DialogTitle>
            <DialogDescription>
              {rejeicaoAberta
                ? `${rejeicaoAberta.card_code}${rejeicaoAberta.nome_cliente ? ' — ' + rejeicaoAberta.nome_cliente : ''} · campo ${rejeicaoAberta.campo}`
                : ''}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            <Label htmlFor="motivo-rejeicao">
              Motivo da rejeição <span className="text-destructive">*</span>
            </Label>
            <Textarea
              id="motivo-rejeicao"
              value={motivo}
              onChange={(e) => setMotivo(e.target.value)}
              placeholder="Explique o motivo (obrigatório)"
              rows={3}
            />
            {!motivo.trim() && (
              <p className="text-xs text-destructive">
                O motivo é obrigatório para confirmar a rejeição.
              </p>
            )}
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setRejeicaoAberta(null)}>
              Cancelar
            </Button>
            <Button
              variant="destructive"
              onClick={confirmarRejeicao}
              disabled={!motivo.trim() || processando}
            >
              Confirmar rejeição
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <p className="text-xs text-muted-foreground">
        <Link to="/meu-cadastro" className="underline hover:text-foreground">
          ← Voltar à Visão geral
        </Link>
      </p>
    </div>
  )
}
