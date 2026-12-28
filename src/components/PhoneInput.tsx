/**
 * La máscara del teléfono: "+52 " fijo y diez huecos en grupos de 2-4-4,
 * rellenados de izquierda a derecha con lo que ya se tecleó. Los tres
 * ayudantes son puro texto, sin estado de React, para poder llamarlos desde el
 * mismo `onInput` sin controlar el campo — así el autocompletado del navegador
 * también pasa por aquí y sale bien formateado.
 */
function formatPhoneMask(digits: string): string {
  const slots = digits.padEnd(10, '_').split('')
  const group = (from: number, to: number) => slots.slice(from, to).join('')
  return `+52 ${group(0, 2)} ${group(2, 6)} ${group(6, 10)}`
}

/** Todo lo que sigue al «+52» fijo, sin espacios ni huecos: los dígitos reales. */
export function phoneDigitsFromMasked(raw: string): string {
  const rest = raw.startsWith('+52') ? raw.slice(3) : raw
  return rest.replace(/\D/g, '')
}

/** Dónde debe quedar el cursor después de formatear, para que borrar borre el
 * último dígito de verdad y no un espacio o un guion bajo de la máscara. */
function phoneMaskCaret(digitCount: number): number {
  if (digitCount <= 2) return 4 + digitCount
  if (digitCount <= 6) return 5 + digitCount
  return 6 + digitCount
}

/**
 * El «+52» es fijo: no se puede borrar, y no viaja con el número. Lo que ve la
 * vendedora es la máscara «+52 __ ____ ____»; al guardar se leen de ahí mismo sólo
 * los dígitos (`phoneDigitsFromMasked`). Un campo oculto con la copia no sirve:
 * React le regresa su valor inicial cada vez que la pantalla se vuelve a pintar.
 * Vacía va en gris (`mask-empty`): en
 * negro se leía como si ya hubiera un número tecleado.
 */
export function PhoneInput({ id, name, initial = '' }: { id: string; name: string; initial?: string }) {
  const start = initial.slice(0, 10)
  return (
    <input
      id={id}
      name={name}
      className={start ? undefined : 'mask-empty'}
      type="tel"
      inputMode="numeric"
      autoComplete="tel"
      defaultValue={formatPhoneMask(start)}
      onFocus={(e) => {
        // Si todavía no hay nada tecleado, el cursor arranca después del prefijo.
        const el = e.currentTarget
        if (phoneDigitsFromMasked(el.value).length === 0) el.setSelectionRange(4, 4)
      }}
      onInput={(e) => {
        const el = e.currentTarget
        const digits = phoneDigitsFromMasked(el.value).slice(0, 10)
        el.value = formatPhoneMask(digits)
        el.classList.toggle('mask-empty', digits.length === 0)
        const caret = phoneMaskCaret(digits.length)
        el.setSelectionRange(caret, caret)
      }}
    />
  )
}
