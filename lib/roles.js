/**
 * ov-taskflow role-model settings — Host half.
 *
 * ## Why this plugin exists
 *
 * The four role entries (`role-design` … `role-review-b`) live *inside* the
 * `preset-taskflow-lead` row, so `configEditor.entries()` — which only returns
 * rows whose parent tree is the root `include` — cannot see them, and
 * `settings.describe()` therefore never offers a form for them. `tool-subagent`
 * also reads its `agentOptions` from a closure captured at mount time, so even
 * editing that row would not change the next dispatch.
 *
 * This plugin fixes both halves:
 *
 *   1. It is a **top-level** row, so its `Config` is addressable by the settings
 *      service. The four role routes are `.volatile()`, which is what makes them
 *      editable live (see `dsh-settings/src/schema.ts: volatileForm`).
 *   2. It registers the four delegation tools itself and reads the **current**
 *      config inside `execute()`, so a saved change applies to the very next
 *      dispatch in an already-running session.
 *
 * ## Why the tools are scoped, not global
 *
 * A global registration would hand `subagent_design` to the design, implement
 * and review agents too — they would gain delegation authority they must not
 * have. The tools are therefore registered with `when:`, which admits them only
 * for an Agent whose recorded preset is the coordinator. `when` is evaluated per
 * step, so it also covers sessions that switch preset later.
 *
 * ## Why the config is read through `cfgValue`
 *
 * A `.volatile()` field arrives as a **ref** (`{ get() }`), not a plain value.
 * Reading `config.design` directly would compare a ref object against a string
 * and always look "set". Every read goes through `cfgValue`.
 *
 * ## Why the definition goes through `defineTool`
 *
 * `tools.register()` does **not** compile an author-facing spec: it calls
 * `assertSupportedJsonSchema(definition.output.schema)` directly and expects an
 * already-compiled raw JSON Schema. Passing the author spec (`required: true`
 * on a property, a bare property map for `parameters`) throws
 * `JsonSchemaError: ... .required is not supported on type "string"` at mount
 * time, which would take the whole plugin down. `defineTool` is the compiler:
 * it turns the property map into an object-rooted schema with a `required`
 * array and moves each property's `required: true` into that array.
 */
import { defineTool } from '@deepseek-ai/dsh-tools'

/** Role keys, in the order the settings page shows them. */
export const ROLES = ['design', 'implement', 'review-a', 'review-b']

export { Config } from './config.js'

/**
 * Defaults mirror the shipped `cordis.patch.yml` so an unconfigured install
 * behaves exactly as before this plugin existed.
 */
const ROLE_DEFAULTS = {
  design: { provider: 'zai-coding-cn', model: 'glm-5.3', reasoningEffort: 'high' },
  implement: { provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'max' },
  'review-a': { provider: 'zai-coding-cn', model: 'glm-5.3-flash', reasoningEffort: '' },
  'review-b': { provider: 'xc', model: 'gpt-6.1-sol', reasoningEffort: '' },
}

/** Agent preset each role runs under. */
const ROLE_PRESETS = {
  design: 'taskflow-design',
  implement: 'taskflow-implement',
  'review-a': 'taskflow-review',
  'review-b': 'taskflow-review',
}

/** Tool name each role is dispatched through; the skill text refers to these. */
const ROLE_TOOLS = {
  design: 'subagent_design',
  implement: 'subagent_implement',
  'review-a': 'subagent_review_a',
  'review-b': 'subagent_review_b',
}

/** The coordinator preset whose Agents may delegate. */
const COORDINATOR_PRESET = 'taskflow-lead'

/**
 * Read one config field's **current** value.
 *
 * A volatile field is a ref; a plain field is a value. Both answer the same
 * question here, so a field can be flipped to volatile without touching any
 * read site.
 *
 * @param {object | undefined} config plugin Config
 * @param {string} key top-level field name
 * @returns {*} the field value, unwrapped when volatile
 */
function cfgValue(config, key) {
  const value = config?.[key]
  return value && typeof value.get === 'function' ? value.get() : value
}

/**
 * Normalize one role route, falling back to the shipped default per field.
 *
 * An empty `reasoningEffort` means "let the model pick its own default" — that
 * is a meaningful state, not a missing value, so it is preserved rather than
 * replaced by the default.
 *
 * @param {string} role role key
 * @param {object | undefined} raw configured route
 * @returns {{ provider: string, model: string, reasoningEffort: string }}
 */
function roleRoute(role, raw) {
  const fallback = ROLE_DEFAULTS[role]
  const provider = typeof raw?.provider === 'string' && raw.provider !== '' ? raw.provider : fallback.provider
  const model = typeof raw?.model === 'string' && raw.model !== '' ? raw.model : fallback.model
  const reasoningEffort = typeof raw?.reasoningEffort === 'string' ? raw.reasoningEffort : fallback.reasoningEffort
  return { provider, model, reasoningEffort }
}

/**
 * Build the child `AgentOptions` for one role from the live config.
 *
 * `reasoningEffort` is omitted entirely when empty: passing `''` would reach
 * `llm.resolveCallConfig` as an unsupported effort id and fail at dispatch.
 *
 * @param {object | undefined} config plugin Config
 * @param {string} role role key
 * @returns {{ provider: string, model: string, reasoningEffort?: string }}
 */
function childOptions(config, role) {
  const route = roleRoute(role, cfgValue(config, role))
  return {
    provider: route.provider,
    model: route.model,
    ...route.reasoningEffort === '' ? {} : { reasoningEffort: route.reasoningEffort },
  }
}

/**
 * Services this plugin cannot work without.
 *
 * Declaring them makes cordis park the plugin until they exist instead of
 * running `apply` against a half-built context. `agentPresets` and `llm` are
 * deliberately **not** declared: they are read lazily at dispatch time, so a
 * late-arriving registry still takes effect and a missing one degrades to
 * "deny delegation" rather than parking the plugin forever.
 */
export const inject = ['tools', 'subagents']

/**
 * Install the role-model settings Host half.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx owning context
 * @param {object} config validated plugin Config
 */
export async function apply(ctx, config) {
  const tools = ctx.get('tools')
  const subagents = ctx.get('subagents')

  /**
   * Whether this Agent is the coordinator.
   *
   * `when` runs once per step for every visible tool, and the step context's
   * `agent` is optional in the contract (`dsh-tools/lib/index.js:543` destructures
   * it without a check). A context without an agent is not a coordinator, so it
   * is denied rather than dereferenced.
   *
   * The preset registry is read here rather than captured at mount time: it is
   * not in `inject`, so it may appear after this plugin activates. Without it
   * the answer is unknown, and admitting the tools then would leak delegation
   * to every role, so the safe default is to deny.
   *
   * @param {{ agent?: { session: object } }} context step context
   * @returns {boolean}
   */
  const isCoordinator = (context) => {
    const agent = context?.agent
    if (agent === undefined) return false
    const agentPresets = ctx.get('agentPresets')
    if (agentPresets === undefined) return false
    return agentPresets.presetForSession(agent.session) === COORDINATOR_PRESET
  }

  for (const role of ROLES) {
    const toolName = ROLE_TOOLS[role]
    const agentPreset = ROLE_PRESETS[role]

    const definition = defineTool({
      name: toolName,
      description:
        `Delegate a task to the taskflow ${role} role. The child runs under the \`${agentPreset}\` preset `
        + 'with the model route configured in Settings → Taskflow roles. The route is read at dispatch '
        + 'time, so a saved change applies to this very call. The subagent returns its result, not its '
        + 'intermediate steps.',
      parameters: {
        cwd: {
          type: 'string',
          description: 'Initial child working directory. Relative paths use your current directory; omitted inherits it.',
        },
        description: {
          type: 'string',
          required: true,
          description: 'A short (3-5 word) description of the delegated task, for display.',
        },
        name: {
          type: 'string',
          description: 'Optional short name for the subagent, unique among the subagents you create.',
        },
        prompt: {
          type: 'string',
          required: true,
          description: 'The complete, self-contained task for the subagent. It does not share this conversation\'s context, so include everything it needs.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            kind: { type: 'string', required: true, const: 'activation' },
            name: { type: 'string', required: true },
            provider: { type: 'string', required: true },
            model: { type: 'string', required: true },
            reasoningEffort: { type: 'string' },
          },
        },
        render: (_args, value) => [{
          type: 'text',
          text: `started ${role} subagent ${value.name} on ${value.provider}/${value.model}`
            + (value.reasoningEffort === undefined ? '' : ` (${value.reasoningEffort})`),
        }],
      },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const parent = exec.agent
        if (parent === undefined) throw new Error(`${toolName} requires a calling agent`)

        // Read the live route HERE, not at mount time: this is what makes a
        // settings change apply to the next dispatch of a running session.
        const options = childOptions(config, role)

        // Validate the route before creating the child, so an unsupported
        // reasoning effort fails this call instead of leaving a broken child.
        // `llm` is read live: it is not in `inject`, so it may arrive later.
        const llm = ctx.get('llm')
        if (llm !== undefined) {
          await llm.resolveCallConfig(options, exec.signal)
        }

        exec.signal.throwIfAborted()

        const activation = await subagents.startActivation({
          provider: 'spawn',
          label: args.description,
          ...args.name === undefined ? {} : { name: args.name },
          ...args.cwd === undefined ? {} : { cwd: args.cwd },
          prompt: [{ type: 'text', text: args.prompt }],
          parent,
          agentPreset,
          agentOptions: options,
          signal: exec.signal,
          delivery: 'parent',
        })

        return {
          kind: 'activation',
          name: activation.name,
          provider: options.provider,
          model: options.model,
          ...options.reasoningEffort === undefined ? {} : { reasoningEffort: options.reasoningEffort },
        }
      },
    })

    ctx.effect(() => tools.register(definition, { when: isCoordinator }))
  }

  ctx.logger.info('ov-taskflow: role delegation tools registered (%s)', ROLES.map((r) => ROLE_TOOLS[r]).join(', '))
}
