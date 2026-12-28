import type { ReactNode } from 'react'

/**
 * El encabezado de una columna que se ordena: embudo (si filtra) a la izquierda,
 * nombre, y a la derecha las dos puntas ⌃⌄, que se vuelven flecha hacia arriba o
 * hacia abajo en la columna que manda. Tocar el nombre o la flecha ordena.
 */
export function SortHeader({ label, filter, dir, shrink, onSort }: {
  label: string; filter?: ReactNode; dir: 'asc' | 'desc' | null; shrink?: number | undefined; onSort: (dir: 'asc' | 'desc') => void
}) {
  return (
    <th data-shrink={shrink} aria-sort={dir === 'asc' ? 'ascending' : dir === 'desc' ? 'descending' : 'none'} onClick={() => onSort(dir === 'asc' ? 'desc' : 'asc')}>
      <span className="th-sort">
        {filter}
        <button type="button" className={`th-sort__btn${dir ? ' is-on' : ''}`}>
          {label}
          <svg viewBox="0 0 12 18" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            {dir === 'asc' ? <path d="M6 15.5v-13M1.8 6.7 6 2.5l4.2 4.2" />
              : dir === 'desc' ? <path d="M6 2.5v13M1.8 11.3 6 15.5l4.2-4.2" />
              : <path d="M2.5 6.5 6 3l3.5 3.5M2.5 11.5 6 15l3.5-3.5" />}
          </svg>
        </button>
      </span>
    </th>
  )
}
