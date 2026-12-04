import React from 'react'
import { cn } from '@/lib/utils'

interface RolandLogoProps {
  className?: string
  variant?: 'white' | 'dark' | 'color'
  showSubtitle?: boolean
  subtitle?: string
}

/**
 * Logotipo institucional Roland DG Brasil — Depto de TI.
 *
 * 0.0.554 — substitui a marca anterior ("Roland" + barra azul) pela identidade
 * do Departamento de TI usada na tela de manutenção: símbolo geométrico em
 * degradê violeta sobre o nome da empresa e o departamento.
 *
 * O símbolo é desenhado em SVG inline (sem arquivo externo) para não pesar no
 * bundle e funcionar em qualquer fundo sem imagem adicional.
 */
export default function RolandLogo({
  className,
  variant = 'white',
  showSubtitle = false,
  subtitle = 'Depto de TI',
}: RolandLogoProps) {
  const isDarkVariant = variant === 'dark'
  const titulo = isDarkVariant ? '#0F172A' : '#F1F1F4'
  const sub = isDarkVariant ? '#64748B' : '#AAA9B5'
  const barraTopo = isDarkVariant ? '#0059C1' : '#0871CE'
  const barraBase = isDarkVariant ? '#2D3748' : '#303741'

  return (
    <div className={cn('inline-flex items-center gap-3 select-none', className)}>
      {/* Símbolo (mesmas proporções do logo oficial: 3 losangos em degradê) */}
      <svg
        viewBox="0 0 140 240"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        className="h-10 w-auto shrink-0"
        aria-hidden="true"
      >
        <defs>
          <linearGradient id="roland-ti-mark" x1="0" y1="0" x2="1" y2="1">
            <stop stopColor="#9B58FF" />
            <stop offset="1" stopColor="#7139E6" />
          </linearGradient>
        </defs>
        <path d="M48 0 L112 38 L139 86 L66 51 Z" fill="url(#roland-ti-mark)" />
        <path d="M31 64 L62 118 L31 172 L0 118 Z" fill="url(#roland-ti-mark)" />
        <path d="M66 185 L139 150 L112 198 L48 236 L66 185 Z" fill="url(#roland-ti-mark)" />
      </svg>

      <div className="flex flex-col leading-none">
        <div className="flex items-baseline gap-1.5">
          <span style={{ color: titulo }} className="text-xl font-bold tracking-tight">
            Roland DG Brasil
          </span>
        </div>
        <div className="flex items-center gap-2 mt-1.5">
          {/* Barras da marca institucional (azul + cinza) */}
          <span className="inline-flex flex-col gap-[3px]" aria-hidden="true">
            <span
              className="block rounded-[1px]"
              style={{ background: barraTopo, width: 26, height: 9 }}
            />
            <span
              className="block rounded-[1px]"
              style={{ background: barraBase, width: 26, height: 3.5 }}
            />
          </span>
          <span
            style={{ color: sub }}
            className="text-[10px] font-semibold tracking-[0.18em] uppercase"
          >
            {showSubtitle ? subtitle : 'Depto de TI'}
          </span>
        </div>
      </div>
    </div>
  )
}
