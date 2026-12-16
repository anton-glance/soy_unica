/**
 * Un campo de números no acepta otra cosa. En lugar de dejar escribir «abc» y
 * luego avisar «Sólo números», la tecla o lo pegado simplemente no entra.
 *
 * Se decide por lo que el campo ya declara, para todos los campos de la app a
 * la vez (también los que se agreguen después):
 *
 *   inputMode="numeric"  → sólo dígitos (cantidades, puntos, días, NIP…)
 *   inputMode="decimal"  → dígitos, un punto o coma, y «$» (montos)
 *   type="tel"           → dígitos, espacios, +, guiones y paréntesis
 */
const RULES: { match: (el: HTMLInputElement) => boolean; ok: RegExp }[] = [
  // El teléfono primero: lleva máscara y se puede pegar ya con espacios.
  { match: (el) => el.type === 'tel', ok: /^[\d\s+()-]*$/ },
  { match: (el) => el.inputMode === 'numeric', ok: /^\d*$/ },
  { match: (el) => el.inputMode === 'decimal', ok: /^[\d.,$\s]*$/ },
]

export function installInputFilter(): void {
  document.addEventListener('beforeinput', (event) => {
    const el = event.target
    if (!(el instanceof HTMLInputElement)) return
    const rule = RULES.find((r) => r.match(el))
    if (!rule) return
    const text = event.data ?? event.dataTransfer?.getData('text/plain') ?? ''
    if (text && !rule.ok.test(text)) event.preventDefault()
  })
}
