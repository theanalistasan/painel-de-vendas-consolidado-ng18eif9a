import pb from '@/lib/pocketbase/client'

/**
 * CACHE QUENTE PONTUAL — dispara o aquecimento das telas depois de aplicar filtros.
 *
 * Pedido do Silvio (12/12/2026): tanto "Padrão Geral" (Filtros Globais) quanto
 * "Aplicar Filtros" devem, ao serem usados, rodar uma atualização pontual do
 * cache quente de TODAS as telas — para o gestor não pagar a carga fria logo
 * depois de mexer nos filtros.
 *
 * POR QUE NÃO É UMA CHAMADA SÓ:
 * o cache tem TTL de 5 min nas chaves com período e os 8 alvos esfriam juntos.
 * Aquecer todos numa resposta passa dos 120 s do gateway (504) e o trabalho
 * morre no meio — foi exatamente o que motivou o modo "alvo único" da rota
 * (/backend/v1/cache/aquecer com body.alvo). Então aqui percorremos os alvos
 * um a um: cada chamada é curta, responde rápido e devolve qual é o próximo.
 *
 * POR QUE É FIRE-AND-FORGET:
 * o usuário não pode esperar ~60 s para ver a tela depois de clicar. A função
 * é chamada sem await; ela roda em segundo plano e qualquer falha é silenciosa
 * (aquecer cache é conveniência, nunca pode quebrar a navegação).
 *
 * AUTORIZAÇÃO: a rota exige role admin|servico. Para um usuário comum ela
 * responde 403 e o laço simplesmente para — o painel segue funcionando.
 */
export function aquecerCacheTelas(origem: 'filtros' | 'padrao-geral' | string) {
  // Sem sessão válida não há o que fazer.
  if (!pb.authStore.isValid) return

  void (async () => {
    let alvo: number | null = 0
    let voltas = 0

    // 12 voltas é o teto de segurança (a rota tem 8 alvos hoje).
    while (alvo !== null && voltas < 12) {
      voltas += 1
      try {
        const res = await pb.send<{ proximo?: number | null }>('/backend/v1/cache/aquecer', {
          method: 'POST',
          body: { origem, alvo },
        })
        alvo = typeof res?.proximo === 'number' ? res.proximo : null
      } catch {
        // Falha de um alvo não interessa ao usuário: encerra em silêncio.
        break
      }
    }
  })()
}
