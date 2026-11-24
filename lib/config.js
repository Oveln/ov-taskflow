/**
 * ov-taskflow role-model settings — Config schema.
 *
 * Kept in its own module so the Host half and any future consumer share one
 * definition, and so the schema can be imported without activating the plugin.
 *
 * ## Why every role field is `.volatile()`
 *
 * `settings.describe()` skips a row entirely when `volatileForm(schema)` returns
 * `undefined`, and `volatileForm` only keeps fields whose nearest ancestor is
 * volatile (`dsh-settings/lib/index.js:122-131`). A non-volatile field would
 * therefore make the whole row invisible in Settings. Volatility is also what
 * lets a save apply without remounting the plugin.
 *
 * ## Why the route is one object per role, not three flat fields
 *
 * `validateVolatileSchema` rejects a volatile field nested inside another
 * volatile field, but a volatile **object** with plain children is fine — the
 * children inherit the fixed path `['design', 'provider']`. One object per role
 * also keeps the settings page grouped as four rows instead of twelve.
 */
import z from '@deepseek-ai/schemastery'

/** One role's model route. Empty strings mean "unset"; the Host half falls back. */
const roleRoute = () => z.object({
  provider: z.string().default('').description('LLM provider id, e.g. zai-coding-cn.'),
  model: z.string().default('').description('Model id within that provider, e.g. glm-5.3.'),
  reasoningEffort: z.string().default('').description('Reasoning effort id; empty lets the model use its own default.'),
})

export const Config = z.object({
  design: roleRoute().volatile().description('Designer role route.'),
  implement: roleRoute().volatile().description('Implementer role route.'),
  'review-a': roleRoute().volatile().description('First review line route.'),
  'review-b': roleRoute().volatile().description('Second review line route.'),
})

export default Config
