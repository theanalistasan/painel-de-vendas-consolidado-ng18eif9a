import React from 'react'
import { Inbox, Info } from 'lucide-react'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'

/**
 * Meu Cadastro Roland — Páginas reservadas (Ciclo 1).
 *
 * Fila de validação, Clientes, Cobrança do vendedor e Campanha entram como
 * rotas já navegáveis, mas em ESTADO VAZIO EXPLÍCITO ("em breve neste ciclo").
 * Nenhum dado fictício, nenhum número inventado — a fonte de dados de cada uma
 * (coleções proposta_cliente, portal_acesso, cobranca_vendedor) já existe no
 * backend e será ligada nos próximos ciclos.
 */

export type MeuCadastroPagina = 'fila-validacao' | 'clientes' | 'cobranca' | 'campanha'

interface PaginaReservadaProps {
  pagina: MeuCadastroPagina
}

const CONFIG: Record<
  MeuCadastroPagina,
  {
    titulo: string
    descricao: string
    etapa: string
    colecao: string
    oQueVem: string[]
  }
> = {
  'fila-validacao': {
    titulo: 'Fila de validação',
    descricao:
      'Fila de propostas de correção cadastral (SAP × Cliente) aguardando aprovação do cliente.',
    etapa: 'Reconciliação / Propostas',
    colecao: 'proposta_cliente',
    oQueVem: [
      'Importação das divergências SAP × Cliente por card_code',
      'Aprovação/recusa campo a campo (campo, valor_sap, valor_cliente)',
      'Rastreio de aprovador e enviado_em por proposta',
    ],
  },
  clientes: {
    titulo: 'Clientes',
    descricao: 'Cadastro dos clientes por canal, com acesso via link mágico ao portal.',
    etapa: 'Portal',
    colecao: 'portal_acesso / portal_sessao',
    oQueVem: [
      'Geração de token de acesso por card_code (expira_em 72h)',
      'Controle de usado_em e das sessões iniciadas no portal',
      'Vínculo do cliente com o canal (canal) no envio do link',
    ],
  },
  cobranca: {
    titulo: 'Cobrança do vendedor',
    descricao: 'Acompanhamento mensal de pendências de atualização cadastral por vendedor.',
    etapa: 'Cobrança',
    colecao: 'cobranca_vendedor',
    oQueVem: [
      'Importação de pendentes / contatados / atualizados por vendedor e período',
      'Comparativo mês a mês dentro da janela do período',
      'Integração com a fila de validação (clientes atribuídos ao vendedor)',
    ],
  },
  campanha: {
    titulo: 'Campanha',
    descricao: 'Campanhas de atualização cadastral, com metas por etapa.',
    etapa: 'Reconciliação / Portal / Cobrança',
    colecao: 'indicador_etapa (meta)',
    oQueVem: [
      'Definição de meta por indicador e etapa',
      'Acompanhamento de valor × meta por medido_em',
      'Disparo de campanha por canal/vendedor',
    ],
  },
}

const PaginaReservada: React.FC<PaginaReservadaProps> = ({ pagina }) => {
  const cfg = CONFIG[pagina]

  return (
    <div className="space-y-6 w-full min-w-0">
      <div className="flex flex-col gap-2">
        <div className="flex items-center gap-2.5">
          <Inbox className="w-5 h-5 text-slate-400" aria-hidden="true" />
          <h2 className="text-lg font-extrabold text-slate-900 tracking-tight">
            Meu Cadastro Roland — {cfg.titulo}
          </h2>
          <Badge
            variant="outline"
            className="text-[10px] font-bold border-amber-200 text-amber-700 bg-amber-50"
          >
            em breve neste ciclo
          </Badge>
        </div>
        <p className="text-sm text-slate-500 max-w-3xl">{cfg.descricao}</p>
      </div>

      <Card className="rounded-xl border border-gray-200 bg-white">
        <CardHeader className="pb-2">
          <CardTitle className="text-sm font-extrabold text-slate-900 tracking-tight">
            Sem medição
          </CardTitle>
          <CardDescription className="text-xs text-slate-500">
            Esta página ainda não tem dados: nenhum valor é exibido até que a importação
            correspondente seja ativada em um dos próximos ciclos.
          </CardDescription>
        </CardHeader>
        <CardContent className="pt-0">
          <div className="rounded-xl border border-dashed border-slate-200 bg-slate-50/60 px-4 py-8 flex flex-col items-center text-center gap-2">
            <Info className="w-6 h-6 text-slate-300" aria-hidden="true" />
            <p className="text-sm font-semibold text-slate-500 italic">
              sem medição — a fonte ({cfg.colecao}) está criada, porém vazia
            </p>
            <p className="text-[11px] text-slate-400 max-w-md">
              Etapa: {cfg.etapa}. Nenhum número desta tela é fixo no código ou estimado: tudo aqui
              nasce zerado e só é preenchido por importação, conforme a regra crítica do módulo.
            </p>
          </div>

          <div className="mt-5">
            <p className="text-[11px] uppercase tracking-wide text-slate-400 font-bold mb-2">
              O que entra neste espaço nos próximos ciclos
            </p>
            <ul className="space-y-1.5">
              {cfg.oQueVem.map((item) => (
                <li key={item} className="flex items-start gap-2 text-xs text-slate-600">
                  <span
                    className="mt-1.5 h-1.5 w-1.5 rounded-full bg-slate-300 shrink-0"
                    aria-hidden="true"
                  />
                  <span>{item}</span>
                </li>
              ))}
            </ul>
          </div>
        </CardContent>
      </Card>
    </div>
  )
}

export default PaginaReservada
