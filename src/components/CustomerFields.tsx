import { ApiError } from '../lib/api'
import { todayLocal } from '../lib/period'
import { NAME_MAX, customerProblem, phoneDigits, weddingMax, type CustomerData } from '../../shared/customer'
import { Field } from './Field'
import { PhoneInput, phoneDigitsFromMasked } from './PhoneInput'

/**
 * Los cuatro datos de una clienta, iguales en «Datos de la novia», «Clienta
 * nueva» y «Editar datos». Van dentro de un `<form>` y sin estado de React a
 * propósito: el autocompletado de Chrome llena el DOM sin disparar onChange, y
 * un formulario controlado se queda creyendo que están vacíos. Al guardar se
 * leen con `readCustomer`, que siempre ve lo que la vendedora tiene enfrente.
 */
export function CustomerFields({ initial }: { initial?: CustomerData }) {
  const today = todayLocal()
  return (
    <>
      <div className="two">
        <Field label="Nombre">{(id) => <input id={id} name="name" type="text" maxLength={NAME_MAX} autoComplete="given-name" defaultValue={initial?.name} />}</Field>
        <Field label="Apellido">{(id) => <input id={id} name="apellido" type="text" maxLength={NAME_MAX} autoComplete="family-name" defaultValue={initial?.apellido} />}</Field>
      </div>
      <Field label="Teléfono" hint="10 dígitos">{(id) => <PhoneInput id={id} name="phone" initial={phoneDigits(initial?.phone ?? '')} />}</Field>
      {/*
        En su propio renglón, a todo lo ancho: apretada en la columna derecha,
        el calendario nativo abría del lado contrario al que se tocaba.
      */}
      <Field label="Fecha del evento" hint="Déjala vacía sólo si de verdad no hay fecha">
        {(id) => (
          <input
            id={id} name="wedding_date" type="date" defaultValue={initial?.wedding_date ?? ''}
            className={initial?.wedding_date ? undefined : 'mask-empty'}
            min={initial ? undefined : today} max={weddingMax(today)}
            onChange={(e) => e.currentTarget.classList.toggle('mask-empty', !e.currentTarget.value)}
          />
        )}
      </Field>
    </>
  )
}

/** Lee y revisa los datos. Si algo está mal, pone el cursor ahí y lo dice. */
export function readCustomer(form: HTMLFormElement, before?: CustomerData): CustomerData {
  const input = (name: string) => form.querySelector<HTMLInputElement>(`[name="${name}"]`) as HTMLInputElement
  const typed = phoneDigitsFromMasked(input('phone').value)
  const data: CustomerData = {
    name: input('name').value.trim(),
    apellido: input('apellido').value.trim(),
    // Si no lo tocaron se manda como estaba guardado.
    phone: before && typed === phoneDigits(before.phone) ? before.phone : typed,
    wedding_date: input('wedding_date').value || null,
  }
  const wedding = input('wedding_date')
  // Una fecha a medias o imposible (31 de febrero) el navegador la entrega
  // vacía: sin esto se guardaba como «no hay fecha».
  const problem = customerProblem(data, todayLocal(), before)
    ?? (!wedding.value && wedding.validity.badInput ? { field: 'wedding_date' as const, message: 'La fecha del evento no es válida o está incompleta.' } : null)
  if (problem) {
    input(problem.field).focus()
    throw new ApiError(problem.message, 400, 'customer')
  }
  return data
}
