/* Main App Component - Handles routing (using react-router-dom), query client and other providers - use this file to add all routes */
import React from 'react'
import { BrowserRouter, Routes, Route, Navigate, useParams } from 'react-router-dom'
import { Toaster } from '@/components/ui/toaster'
import { Toaster as Sonner } from '@/components/ui/sonner'
import { TooltipProvider } from '@/components/ui/tooltip'
import { AuthProvider } from '@/context/AuthContext'
import GuardedRoute from '@/components/GuardedRoute'
import DashboardGeral from './pages/DashboardGeral'
import DashboardCanais from './pages/DashboardCanais'
import FiltrosGlobais from './pages/FiltrosGlobais'
import JpClassPage from './pages/JpClassPage'
import DadosHistoricos from './pages/DadosHistoricos'
import PedidosAbertos from './pages/PedidosAbertos'
import EstoqueFaltante from './pages/EstoqueFaltante'
import EstoqueReal from './pages/EstoqueReal'
import RelatorioTecnicoGarantia from './pages/RelatorioTecnicoGarantia'
import MarketingGarantia from './pages/MarketingGarantia'
import Canais from './pages/Canais'
import MeuCadastroVisaoGeral from './pages/MeuCadastroVisaoGeral'
import FilaPendencias from './pages/FilaPendencias'
import FilaValidacao from './pages/FilaValidacao'
import PaginaReservada, { type MeuCadastroPagina } from './pages/MeuCadastroReservada'
import Importar from './pages/Importar'
import Admin from './pages/Admin'
import Usuarios from './pages/Usuarios'
import Auditoria from './pages/Auditoria'
import Login from './pages/Login'
import NotFound from './pages/NotFound'
import Layout from './components/Layout'
import MaintenanceScreen, { useManutencao } from '@/components/MaintenanceScreen'

/**
 * 0.0.554 — Portão de manutenção.
 *
 * Enquanto o backend reportar sincronização com o SAP ou consolidação de vendas
 * em andamento, a aplicação fica COBERTA pela tela de aviso (inclusive a rota
 * /login). Quando o processo termina, a tela sai sozinha e o painel de login
 * volta — o usuário não precisa recarregar nem fazer nada.
 *
 * IMPORTANTE — a tela é uma SOBREPOSIÇÃO, nunca um replace do conteúdo: quem
 * dispara a consolilação é o componente Importar, que conduz os 72 lotes e a
 * fase de swap em sequência. Se a tela substituísse a árvore, ela desmontaria
 * esse componente no meio do processo e a consolidação pararia pela metade —
 * exatamente o incidente que custou 138 mil linhas em 03/12. Sobrepondo, o
 * processo continua rodando por baixo e a tela só cobre a visão.
 *
 * A verificação é pública e roda também sem sessão: o aviso precisa aparecer
 * para quem está no login quando a atualização começa.
 */
const PAGINAS_VALIDAS = new Set<string>(['fila-validacao', 'clientes', 'cobranca', 'campanha'])

const PaginaReservadaWrapper: React.FC = () => {
  // useParams precisa estar dentro de um componente (App é só composição de rotas).
  const { pagina } = useParams<{ pagina: string }>()
  if (!pagina || !PAGINAS_VALIDAS.has(pagina)) {
    return <Navigate to="/meu-cadastro/visao-geral" replace />
  }
  return <PaginaReservada pagina={pagina as MeuCadastroPagina} />
}

const MaintenanceGate = ({ children }: { children: React.ReactNode }) => {
  const { estado, ativo } = useManutencao()
  return (
    <>
      {children}
      {ativo && <MaintenanceScreen estado={estado} />}
    </>
  )
}

const App = () => (
  <BrowserRouter>
    <MaintenanceGate>
      <AuthProvider>
        <TooltipProvider>
          <Toaster />
          <Sonner />
          <Routes>
            <Route path="/login" element={<Login />} />

            {/* Authenticated Routes with Layout */}
            <Route element={<Layout />}>
              <Route path="/" element={<DashboardGeral />} />
              <Route path="/dashboard/geral" element={<DashboardGeral />} />
              <Route path="/dashboard/canais" element={<DashboardCanais />} />
              <Route path="/dashboard/filtros" element={<FiltrosGlobais />} />
              <Route path="/jp-class" element={<JpClassPage />} />
              {/* Dados Históricos — sub-menu de Visão Geral Roland (Silvio, 08/12/2026).
                  Página com endpoint próprio e filtros independentes. */}
              <Route path="/dashboard/historicos" element={<DadosHistoricos />} />
              {/* O relatório de Vendas foi incorporado na Visão Geral; /vendas redireciona mantendo compatibilidade */}
              <Route path="/vendas" element={<Navigate to="/dashboard/geral" replace />} />
              <Route path="/pedidos-abertos" element={<PedidosAbertos />} />
              <Route path="/estoque-faltante" element={<EstoqueFaltante />} />
              <Route path="/estoque-real" element={<EstoqueReal />} />
              {/* Registro de Garantia — leitura AO VIVO do FGE (55122). Sem cadeado:
                  o acesso e o mesmo login do Painel de Vendas (Silvio, 04/12). */}
              <Route path="/registro-garantia/tecnico" element={<RelatorioTecnicoGarantia />} />
              <Route path="/registro-garantia/marketing" element={<MarketingGarantia />} />
              {/* Módulo de Manutenção de Canais aberto a todos os perfis autenticados */}
              <Route path="/canais" element={<Canais />} />
              {/* Meu Cadastro Roland — Ciclo 1: submenu de Manutenção de Canais.
                 Apenas Visão geral tem conteúdo real; as demais 4 páginas entram
                 com estado vazio ("em breve neste ciclo"), sem dados inventados. */}
              <Route
                path="/meu-cadastro"
                element={<Navigate to="/meu-cadastro/visao-geral" replace />}
              />
              <Route path="/meu-cadastro/visao-geral" element={<MeuCadastroVisaoGeral />} />
              {/* Meu Cadastro Roland — Ciclo 2: Fila de validação (rota explícita
                 ANTES do catch-all :pagina, que cobre as páginas ainda reservadas). */}
              {/* Meu Cadastro Roland — Ciclo 4: Fila de Pendências (rota explícita
                 ANTES da Fila de validação, na ordem do submenu). */}
              <Route path="/meu-cadastro/fila-pendencias" element={<FilaPendencias />} />
              <Route path="/meu-cadastro/fila-validacao" element={<FilaValidacao />} />
              <Route path="/meu-cadastro/:pagina" element={<PaginaReservadaWrapper />} />
              {/* Rotas protegidas por senha de administrador (AdminGuard) */}
              <Route
                path="/importar"
                element={
                  <GuardedRoute page="importar">
                    <Importar />
                  </GuardedRoute>
                }
              />
              <Route
                path="/admin"
                element={
                  <GuardedRoute page="admin">
                    <Admin />
                  </GuardedRoute>
                }
              />
              <Route
                path="/usuarios"
                element={
                  <GuardedRoute page="usuarios">
                    <Usuarios />
                  </GuardedRoute>
                }
              />
              <Route
                path="/auditoria"
                element={
                  <GuardedRoute page="auditoria">
                    <Auditoria />
                  </GuardedRoute>
                }
              />
            </Route>

            <Route path="*" element={<NotFound />} />
          </Routes>
        </TooltipProvider>
      </AuthProvider>
    </MaintenanceGate>
  </BrowserRouter>
)

export default App
