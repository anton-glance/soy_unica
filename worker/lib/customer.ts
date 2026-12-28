import { customerProblem, phoneDigits, type CustomerData } from '../../shared/customer'
import { badRequest } from './errors'
import { todayISO } from './dates'

/**
 * Los datos de una clienta tal como llegan, ya revisados. Con `before` se está
 * corrigiendo: lo que no viene se queda como estaba y no se vuelve a revisar.
 */
export function readCustomer(body: { [K in keyof CustomerData]?: unknown }, before?: CustomerData): CustomerData {
  const text = (key: 'name' | 'apellido' | 'phone') => String(body[key] ?? before?.[key] ?? '').trim()
  const phone = text('phone')
  const next: CustomerData = {
    name: text('name'),
    apellido: text('apellido'),
    // Se guardan sólo los diez dígitos; uno importado que nadie tocó se queda igual.
    phone: before && phone === before.phone ? phone : phoneDigits(phone),
    wedding_date: body.wedding_date === undefined ? before?.wedding_date ?? null : body.wedding_date ? String(body.wedding_date) : null,
  }
  const problem = customerProblem(next, todayISO(), before)
  if (problem) throw badRequest(problem.message)
  return next
}
